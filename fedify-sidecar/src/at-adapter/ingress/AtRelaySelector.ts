/**
 * Listens to one ATProto relay at a time and keeps the others as backups.
 *
 * Every relay sends the whole network, so listening to several receives each
 * frame once per relay. The other relays are only needed when the one in use
 * goes quiet.
 *
 *  - The relay in use is remembered in Redis, so a restart carries on with it
 *    from its cursor and every replica uses the same one.
 *  - A relay that sent nothing for `idleMs` is replaced by the next one in the
 *    configured order. There is no switch back while the new one works.
 *  - Cursors mean nothing on another relay, and a backup's own cursor may be
 *    days old, so a backup starts at the newest frame. `onSwitched` then
 *    recovers what followed accounts posted in between.
 *  - Without Redis there is no switch: the relay is not what is broken.
 *
 * PDS sources are not relays: each covers only its own accounts, so they
 * always run (AtIngressRuntime).
 */
import type { AtFirehoseConsumer, AtFirehoseSource } from "./AtFirehoseConsumer.js";
import type { AtIngressRuntimeLogger } from "./AtIngressRuntime.js";
import { externalSyncFenceKeys } from "./RedisAtFirehoseSourceFence.js";
import { withRedisFenceDeadline } from "./RedisFenceDeadline.js";

const ACTIVE_RELAY_KEY = "at:firehose:active-relay";
const REDIS_DEADLINE_MS = 4_000;

export interface AtRelayStore {
  getActive(): Promise<string | null>;
  setActive(sourceId: string): Promise<void>;
  /** Makes the relay start at its newest frame; leaves it alone while a replica is reading it. */
  forgetCursor(sourceId: string): Promise<void>;
}

export interface AtRelayStoreRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  eval(script: string, numberOfKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

const FORGET = [
  "if redis.call('EXISTS', KEYS[1]) ~= 0 then return 0 end",
  "redis.call('DEL', KEYS[2], KEYS[3])",
  "return 1",
].join("\n");

export class RedisAtRelayStore implements AtRelayStore {
  constructor(private readonly redis: AtRelayStoreRedis) {}

  async getActive(): Promise<string | null> {
    return withRedisFenceDeadline(this.redis.get(ACTIVE_RELAY_KEY), REDIS_DEADLINE_MS);
  }

  async setActive(sourceId: string): Promise<void> {
    await withRedisFenceDeadline(this.redis.set(ACTIVE_RELAY_KEY, sourceId), REDIS_DEADLINE_MS);
  }

  async forgetCursor(sourceId: string): Promise<void> {
    const keys = externalSyncFenceKeys(sourceId);
    const forgotten = await withRedisFenceDeadline(
      this.redis.eval(FORGET, 3, keys.owner, keys.hot, keys.committed), REDIS_DEADLINE_MS,
    );
    if (forgotten !== 1) return;
    // Cursors from before the source fence, which the consumer falls back to.
    // One key a call: in a Redis Cluster they are in different slots.
    for (const kind of ["hot", "committed"]) {
      await withRedisFenceDeadline(
        this.redis.eval("return redis.call('DEL', KEYS[1])", 1, `at:firehose:consumer:${sourceId}:cursor:${kind}`),
        REDIS_DEADLINE_MS,
      );
    }
  }
}

export interface AtRelaySelectorOptions {
  /** Two or more relays, the preferred one first. */
  relays: AtFirehoseSource[];
  consumer: AtFirehoseConsumer;
  store: AtRelayStore;
  /** Called once a relay other than the one used before is connected. */
  onSwitched?: (relay: AtFirehoseSource) => void;
  logger?: AtIngressRuntimeLogger;
  /** How long the relay in use may send nothing (default 60 s; relays send hundreds of frames a second). */
  idleMs?: number;
  /** How often that is checked (default 15 s). */
  checkIntervalMs?: number;
}

export class AtRelaySelector {
  private current: AtFirehoseSource | null = null;
  private timer: NodeJS.Timeout | null = null;
  private checking: Promise<void> | null = null;
  private stopping = false;

  constructor(private readonly options: AtRelaySelectorOptions) {
    if (options.relays.length === 0) throw new Error("AtRelaySelector needs at least one relay");
  }

  get active(): AtFirehoseSource | null {
    return this.current;
  }

  /**
   * Connects to one relay. Returns false when none could be reached, or Redis
   * could not say which; that is retried in the background until stop().
   */
  async start(): Promise<boolean> {
    this.stopping = false;
    try {
      await this.connectFirst();
    } catch (error) {
      this.options.logger?.warn("No ATProto relay connected at startup; trying again", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!this.stopping) {
      this.timer = setInterval(() => { void this.check(); }, this.options.checkIntervalMs ?? 15_000);
      this.timer.unref?.();
    }
    return this.current !== null;
  }

  private async connectFirst(): Promise<void> {
    const { relays, store } = this.options;
    const remembered = await store.getActive();
    const known = relays.find((relay) => relay.id === remembered);
    const first = known ?? relays[0]!;
    if (remembered !== null && !known) {
      // The relay in use was taken out of the configuration, and this one was
      // last read before that.
      try {
        await this.startFresh(first);
      } catch {
        await this.replace(first);
        // Or the next restart would drop this relay's cursor again.
        const used = this.active;
        if (used) await store.setActive(used.id);
      }
    } else {
      try {
        await this.connect(first);
        if (!known) await store.setActive(first.id);
      } catch {
        await this.replace(first);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // All of them: a switch under way may be connecting to any. Once more
    // after it ended, for one that it started meanwhile.
    const stopAll = () => Promise.allSettled(this.options.relays.map((relay) => this.options.consumer.stop(relay.id)));
    const stopped = await stopAll();
    if (this.checking) {
      await this.checking;
      stopped.push(...await stopAll());
    }
    this.current = null;
    const failed = stopped.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  /** One look at the relay in use; runs on a timer. */
  check(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    this.checking ??= this.look()
      .catch((error: unknown) => {
        this.options.logger?.warn("ATProto relay check failed", { error: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => { this.checking = null; });
    return this.checking;
  }

  private async look(): Promise<void> {
    const { relays, consumer, store } = this.options;
    const remembered = await store.getActive();
    const chosen = relays.find((relay) => relay.id === remembered);
    if (chosen && this.current && chosen.id !== this.current.id) {
      // Another replica switched: follow it, from the cursor it keeps.
      await this.disconnect(this.current);
      try {
        await this.connect(chosen);
      } catch {
        await this.replace(chosen);
      }
      return;
    }
    if (!this.current) {
      // Nothing could be reached before, most likely because our own network
      // was out. The relay used last still has everything since its cursor.
      const last = chosen ?? relays[0]!;
      try {
        await this.connect(last);
      } catch {
        await this.replace(last);
      }
      return;
    }
    if ((consumer.idleMs?.(this.current.id) ?? 0) < (this.options.idleMs ?? 60_000)) return;
    await this.replace(this.current);
  }

  /** Moves on from a relay that is down, or back to it when all are. */
  private async replace(down: AtFirehoseSource): Promise<void> {
    const { relays, logger } = this.options;
    await this.disconnect(down);
    const at = relays.findIndex((relay) => relay.id === down.id);
    for (const relay of [...relays.slice(at + 1), ...relays.slice(0, at)]) {
      if (this.stopping) return;
      try {
        await this.startFresh(relay);
        logger?.warn("ATProto relay stopped sending; switched to a backup", { from: host(down), to: host(relay) });
        return;
      } catch (error) {
        logger?.warn("Backup ATProto relay is not available", {
          relay: host(relay), error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (this.stopping) return;
    try {
      await this.connect(down);
    } catch {
      logger?.warn("No ATProto relay can be reached; trying again", { relays: relays.length });
    }
  }

  private async startFresh(relay: AtFirehoseSource): Promise<void> {
    await this.options.store.forgetCursor(relay.id);
    await this.connect(relay);
    try {
      await this.options.store.setActive(relay.id);
    } catch (error) {
      await this.disconnect(relay);
      throw error;
    }
    this.options.onSwitched?.(relay);
  }

  private async connect(relay: AtFirehoseSource): Promise<void> {
    if (this.stopping) throw new Error("ATProto relay intake is stopping");
    await this.options.consumer.start(relay);
    this.current = relay;
  }

  private async disconnect(relay: AtFirehoseSource): Promise<void> {
    this.current = null;
    await this.options.consumer.stop(relay.id).catch(() => undefined);
  }
}

function host(source: AtFirehoseSource): string {
  try { return new URL(source.url).host; } catch { return "invalid"; }
}
