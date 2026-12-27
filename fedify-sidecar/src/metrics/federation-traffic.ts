/**
 * How much data this server exchanges with the outside, for the provider's Bandwidth card.
 *
 * Every connection to or from a host outside our own deployment is counted: requests to other servers (fetch, undici,
 * node:http), WebSockets we open (relays, Jetstream) or accept (subscribers, live updates), and requests made to this
 * server's public address. Bytes are read from the socket, so protocol overhead below TLS isn't in them.
 *
 * Left out: our own services on the private network, and the Pod server also at its public address, because the Pod
 * server counts that traffic itself.
 *
 * Counts are added up in memory and written to Redis every 30 seconds, one hash per hour kept a little over a day.
 * Each write adds up the hours of the day (UTC) again and keeps that total for 30 days. FEDERATION_TRAFFIC_USAGE=false
 * turns it all off.
 */
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { ClientRequest, IncomingMessage, Server } from "node:http";
import { isIP, type Socket } from "node:net";

const PREFIX = "sidecar:traffic:";
const SINCE_KEY = `${PREFIX}since`;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const HOURS = 24;
const DAYS = 30;
const FLUSH_MS = 30_000;
/** Longer than a day plus the hours kept in memory, so that a late write still finds every hour of its day. */
const KEEP_HOUR_SECONDS = 30 * 3600;
const KEEP_DAY_SECONDS = (DAYS + 1) * 24 * 3600;
/** Hours kept in memory while Redis is down. */
const MAX_PENDING_HOURS = 3;

interface TrafficMulti {
  hincrby(key: string, field: string, by: number): TrafficMulti;
  expire(key: string, seconds: number): TrafficMulti;
  set(key: string, value: string, mode: "NX"): TrafficMulti;
  exec(): Promise<unknown>;
}
export interface TrafficRedis {
  multi(): TrafficMulti;
  get(key: string): Promise<string | null>;
  hmget(key: string, ...fields: string[]): Promise<(string | null)[]>;
  eval(script: string, keyCount: number, ...args: (string | number)[]): Promise<unknown>;
}

export interface TrafficPeriod {
  /** The start of the hour or the day (UTC). */
  at: string;
  sent: number;
  received: number;
}
export interface FederationTraffic {
  /** The last 24 hours, the current one included, oldest first; null before anything was counted. */
  hours: (TrafficPeriod | null)[];
  /** The last 30 days, today included, oldest first. */
  days: (TrafficPeriod | null)[];
}

const hourKey = (at: number) => `${PREFIX}hour:${new Date(at).toISOString().slice(0, 13)}`;
const dayKey = (at: number) => `${PREFIX}day:${new Date(at).toISOString().slice(0, 10)}`;

/**
 * Adds up a day's hours and keeps the sum as its total, as one step: several servers may do so at the same time. A total
 * never goes down, since a very late write can find hours of its day already gone.
 */
const KEEP_DAY = `
local sent, received = 0, 0
for i = 2, #KEYS do
  local hour = redis.call('HMGET', KEYS[i], 'sent', 'received')
  sent = sent + (tonumber(hour[1] or 0) or 0)
  received = received + (tonumber(hour[2] or 0) or 0)
end
local kept = redis.call('HMGET', KEYS[1], 'sent', 'received')
if sent + received < (tonumber(kept[1] or 0) or 0) + (tonumber(kept[2] or 0) or 0) then return 0 end
redis.call('HSET', KEYS[1], 'sent', string.format('%.0f', sent), 'received', string.format('%.0f', received))
redis.call('EXPIRE', KEYS[1], ARGV[1])
return 1`;

/** The hostname in a Host header, a URL or a bare name, in lower case; null when there is none. */
export function hostnameOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value.includes("://") ? value : `http://${value}`).hostname.toLowerCase().replace(/^\[|\]$/g, "") || null;
  } catch {
    return null;
  }
}

/** Whether a host is outside our deployment. Private addresses and names without a dot are services beside us. */
export function isOutside(host: string | null, own: ReadonlySet<string>): boolean {
  if (!host || own.has(host)) return false;
  const version = isIP(host);
  if (version === 4) {
    return !/^(0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host);
  }
  if (version === 6) return !/^(::1?$|f[cd]|fe[89ab])/.test(host);
  return host.includes(".") && !/\.(internal|local|localhost|test)$/.test(host);
}

export class FederationTrafficMeter {
  private readonly open = new Map<Socket, { read: number; written: number }>();
  private pending = new Map<string, { sent: number; received: number }>();
  /** Days whose hours changed since their total was kept. */
  private readonly unkept = new Set<string>();
  private writing: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private servers: Server[] = [];
  private readonly redis: TrafficRedis;
  private readonly podHosts: ReadonlySet<string>;
  private readonly now: () => number;

  constructor(options: { redis: TrafficRedis; podUrls: (string | undefined)[]; now?: () => number }) {
    this.redis = options.redis;
    this.podHosts = new Set(options.podUrls.flatMap((url) => hostnameOf(url) ?? []));
    this.now = options.now ?? (() => Date.now());
  }

  start(): void {
    if (this.timer) return;
    subscribe("undici:client:connected", this.onUndiciConnected);
    subscribe("http.client.request.start", this.onHttpRequest);
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    this.timer.unref();
  }

  /** Counts the connections to one of our own HTTP servers that name its public address. */
  watch(server: Server): void {
    server.on("request", this.onServerRequest);
    server.on("upgrade", this.onServerRequest);
    this.servers.push(server);
  }

  /** The last write gets half a second: Redis may be the reason we stop. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    unsubscribe("undici:client:connected", this.onUndiciConnected);
    unsubscribe("http.client.request.start", this.onHttpRequest);
    for (const server of this.servers) {
      server.off("request", this.onServerRequest);
      server.off("upgrade", this.onServerRequest);
    }
    this.servers = [];
    let limit: NodeJS.Timeout | undefined;
    await Promise.race([
      this.flush(),
      new Promise<void>((resolve) => {
        limit = setTimeout(resolve, 500);
      }),
    ]);
    clearTimeout(limit);
  }

  // Published by the undici package and by Node's own fetch, once per connection.
  private readonly onUndiciConnected = (message: unknown): void => {
    const { connectParams, socket } = message as { connectParams?: { hostname?: string }; socket?: Socket };
    if (socket) this.track(socket, hostnameOf(connectParams?.hostname));
  };

  // node:http and node:https requests: the ws package's connections among them.
  private readonly onHttpRequest = (message: unknown): void => {
    const { request } = message as { request?: ClientRequest };
    if (!request) return;
    const host = hostnameOf(request.host);
    if (request.socket) this.track(request.socket, host);
    else request.once("socket", (socket: Socket) => this.track(socket, host));
  };

  private readonly onServerRequest = (request: IncomingMessage): void => {
    this.track(request.socket, hostnameOf(request.headers.host));
  };

  private track(socket: Socket, host: string | null): void {
    if (this.open.has(socket) || !isOutside(host, this.podHosts)) return;
    this.open.set(socket, { read: 0, written: 0 });
    if (socket.destroyed) this.close(socket);
    else socket.once("close", () => this.close(socket));
  }

  private close(socket: Socket): void {
    this.sample(socket);
    this.open.delete(socket);
  }

  private sample(socket: Socket): void {
    const counted = this.open.get(socket);
    if (!counted) return;
    const read = Math.max(counted.read, socket.bytesRead ?? 0);
    const written = Math.max(counted.written, socket.bytesWritten ?? 0);
    const received = read - counted.read;
    const sent = written - counted.written;
    if (received + sent === 0) return;
    this.open.set(socket, { read, written });
    this.add(hourKey(this.now()), sent, received);
  }

  private add(key: string, sent: number, received: number): void {
    const hour = this.pending.get(key) ?? { sent: 0, received: 0 };
    this.pending.set(key, { sent: hour.sent + sent, received: hour.received + received });
    if (this.pending.size > MAX_PENDING_HOURS) this.pending.delete([...this.pending.keys()].sort()[0]!);
  }

  flush(): Promise<void> {
    this.writing = this.writing.then(() => this.write());
    return this.writing;
  }

  private async write(): Promise<void> {
    for (const socket of [...this.open.keys()]) this.sample(socket);
    const batch = this.pending;
    this.pending = new Map();
    if (batch.size > 0) {
      try {
        const multi = this.redis.multi();
        multi.set(SINCE_KEY, new Date(this.now()).toISOString(), "NX");
        for (const [key, { sent, received }] of batch) {
          multi.hincrby(key, "sent", sent).hincrby(key, "received", received).expire(key, KEEP_HOUR_SECONDS);
        }
        await multi.exec();
      } catch {
        // Kept for the next write.
        for (const [key, { sent, received }] of batch) this.add(key, sent, received);
        return;
      }
      for (const key of batch.keys()) this.unkept.add(key.slice(`${PREFIX}hour:`.length, -3));
    }
    try {
      for (const day of this.unkept) {
        await this.keepDay(day);
        this.unkept.delete(day);
      }
    } catch {
      // The hours are saved, and the next write adds them up again.
    }
  }

  private async keepDay(day: string): Promise<void> {
    const start = Date.parse(`${day}T00:00:00Z`);
    const hours = Array.from({ length: 24 }, (_, hour) => hourKey(start + hour * HOUR_MS));
    await this.redis.eval(KEEP_DAY, 25, dayKey(start), ...hours, KEEP_DAY_SECONDS);
  }

  /** null when nothing was counted yet. Redis errors are thrown. */
  async read(): Promise<FederationTraffic | null> {
    const since = Date.parse((await this.redis.get(SINCE_KEY)) ?? "");
    if (!Number.isFinite(since)) return null;
    const periods = (count: number, length: number, keyOf: (at: number) => string) => {
      const last = Math.floor(this.now() / length) * length;
      return Promise.all(
        Array.from({ length: count }, async (_, index): Promise<TrafficPeriod | null> => {
          const start = last - (count - 1 - index) * length;
          if (start + length <= since) return null;
          const [sent, received] = await this.redis.hmget(keyOf(start), "sent", "received");
          return { at: new Date(start).toISOString(), sent: Number(sent) || 0, received: Number(received) || 0 };
        }),
      );
    };
    const [hours, days] = await Promise.all([periods(HOURS, HOUR_MS, hourKey), periods(DAYS, DAY_MS, dayKey)]);
    return { hours, days };
  }
}
