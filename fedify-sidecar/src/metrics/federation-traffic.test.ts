import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Agent, request } from "undici";
import { WebSocket, WebSocketServer } from "ws";
import { FederationTrafficMeter, hostnameOf, isOutside, type TrafficRedis } from "./federation-traffic.js";

const NOW = Date.parse("2026-12-27T14:30:00Z");
const HOUR = 3_600_000;

function fakeRedis() {
  const hashes = new Map<string, Map<string, string>>();
  const strings = new Map<string, string>();
  const state = { daysFail: false };
  const hash = (key: string) => hashes.get(key) ?? hashes.set(key, new Map()).get(key)!;
  const client = {
    get: async (key: string) => strings.get(key) ?? null,
    hmget: async (key: string, ...fields: string[]) => fields.map((field) => hashes.get(key)?.get(field) ?? null),
    // The one script: a day's total from its hours.
    async eval(_script: string, count: number, ...args: (string | number)[]) {
      if (state.daysFail) throw new Error("Connection is closed.");
      const [day, ...hours] = args.slice(0, count) as [string, ...string[]];
      const sum = (keys: string[], field: string) =>
        keys.reduce((total, key) => total + Number(hashes.get(key)?.get(field) ?? 0), 0);
      const both = (keys: string[]) => sum(keys, "sent") + sum(keys, "received");
      if (both(hours) < both([day])) return 0;
      for (const field of ["sent", "received"]) hash(day).set(field, String(sum(hours, field)));
      return 1;
    },
    multi() {
      const steps: (() => void)[] = [];
      const multi = {
        hincrby(key: string, field: string, by: number) {
          steps.push(() => hash(key).set(field, String(Number(hash(key).get(field) ?? 0) + by)));
          return multi;
        },
        set(key: string, value: string) {
          steps.push(() => strings.has(key) || strings.set(key, value));
          return multi;
        },
        expire: () => multi,
        async exec() {
          steps.forEach((run) => run());
        },
      };
      return multi;
    },
  };
  return { state, hashes, client: client as unknown as TrafficRedis };
}

// Every name in these tests is this machine.
const lookup = (_host: string, options: { all?: boolean }, done: (...args: unknown[]) => void) =>
  options.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4);

describe("FederationTrafficMeter", () => {
  const redis = fakeRedis();
  let now = NOW;
  const meter = new FederationTrafficMeter({
    redis: redis.client,
    podUrls: ["https://pods.example", undefined],
    now: () => now,
  });
  let server: Server;
  let sockets: WebSocketServer;
  let port: number;
  let agent: Agent;

  beforeAll(async () => {
    server = createServer((_req, res) => res.end("x".repeat(20_000)));
    sockets = new WebSocketServer({ server });
    sockets.on("connection", (socket) => socket.send("y".repeat(30_000)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    agent = new Agent({ connect: { lookup: lookup as never } });
    meter.start();
  });
  afterAll(async () => {
    await meter.stop();
    await agent.close();
    sockets.close();
    server.close();
  });

  const read = async () => {
    await meter.flush();
    const traffic = await meter.read();
    const hour = traffic?.hours[23];
    return { sent: hour?.sent ?? 0, received: hour?.received ?? 0 };
  };
  const get = async (host: string) => {
    const answer = await request(`http://${host}:${port}/`, { dispatcher: agent });
    await answer.body.text();
  };

  it("counts nothing before the first outside connection, and not our own services or the Pod server", async () => {
    await get("fedify.railway.internal");
    await get("pods.example");
    await meter.flush();
    expect(await meter.read()).toBeNull();
  });

  it("counts requests to other servers, also over an open connection", async () => {
    await get("mastodon.example");
    const first = await read();
    expect(first.received).toBeGreaterThan(20_000);
    expect(first.received).toBeLessThan(21_000);
    expect(first.sent).toBeGreaterThan(20);
    expect(await read()).toEqual(first);
    await get("mastodon.example");
    expect((await read()).received).toBeGreaterThan(40_000);
  });

  it("counts node:http requests and WebSockets", async () => {
    const before = (await read()).received;
    await new Promise<void>((resolve, reject) => {
      httpRequest({ host: "relay.example", port, lookup: lookup as never, agent: false }, (res) => {
        res.resume();
        res.on("end", resolve);
      })
        .on("error", reject)
        .end();
    });
    const between = (await read()).received;
    expect(between - before).toBeGreaterThan(20_000);
    const socket = new WebSocket(`ws://jetstream.example:${port}/`, { lookup: lookup as never });
    await new Promise((resolve, reject) => socket.once("message", resolve).once("error", reject));
    expect((await read()).received - between).toBeGreaterThan(30_000);
    socket.terminate();
  });

  it("counts connections to this server's public address, once each", async () => {
    const own = createServer((_req, res) => res.end("z".repeat(10_000)));
    meter.watch(own);
    await new Promise<void>((resolve) => own.listen(0, "127.0.0.1", resolve));
    const call = (host: string) =>
      new Promise<void>((resolve, reject) => {
        const ownPort = (own.address() as AddressInfo).port;
        httpRequest({ host: "127.0.0.1", port: ownPort, headers: { host }, agent: false }, (res) => {
          res.resume();
          res.on("end", resolve);
        })
          .on("error", reject)
          .end();
      });
    const before = await read();
    await call("fedify-sidecar.railway.internal:8080");
    expect(await read()).toEqual(before);
    await call("sidecar.example");
    const after = await read();
    expect(after.sent - before.sent).toBeGreaterThan(10_000);
    expect(after.sent - before.sent).toBeLessThan(11_000);
    own.close();
  });

  it("keeps the day's total after its hours are gone, and adds it up again when that failed", async () => {
    const today = async () => (await meter.read())!.days[29]!.received;
    const total = await today();
    expect(total).toBe((await read()).received);
    now = NOW + HOUR;
    redis.state.daysFail = true;
    await get("other.example");
    await meter.flush();
    expect(await today()).toBe(total);
    redis.state.daysFail = false;
    await meter.flush();
    const grown = await today();
    expect(grown).toBeGreaterThan(total + 20_000);
    for (const key of redis.hashes.keys()) if (key.includes(":hour:")) redis.hashes.delete(key);
    await get("third.example");
    await meter.flush();
    expect(await today()).toBe(grown);
    expect((await meter.read())!.days.slice(0, 29).every((day) => day === null)).toBe(true);
  });
});

describe("isOutside", () => {
  it.each([
    ["mastodon.social", true],
    ["8.8.8.8", true],
    ["2606:4700::1", true],
    ["valkey", false],
    ["valkey.railway.internal", false],
    ["localhost", false],
    ["10.0.0.4", false],
    ["172.20.1.1", false],
    ["fd12:84be::1", false],
    ["::1", false],
    ["pods.example", false],
    [null, false],
  ])("%s: %s", (host, outside) => {
    expect(isOutside(host, new Set(["pods.example"]))).toBe(outside);
  });

  it("reads the host from a header or an address", () => {
    expect(hostnameOf("Social.Example:443")).toBe("social.example");
    expect(hostnameOf("https://pods.example/x")).toBe("pods.example");
    expect(hostnameOf("[fd12::1]:3000")).toBe("fd12::1");
    expect(hostnameOf("")).toBeNull();
  });
});
