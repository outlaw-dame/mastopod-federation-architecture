import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PublicStreamBuffer } from "../PublicStreamBuffer.js";
import { PublicStreamGrantStore } from "../PublicStreamGrantStore.js";
import { PublicStreamHub, type SubscriberSink } from "../PublicStreamHub.js";
import { registerPublicStreamRoutes } from "../routes.js";
import { decodeCursor } from "../cursor.js";

// Real Redis: opt-in locally, run in the protected Fast Checks workflow.
const run = process.env["PUBLIC_STREAMS_REDIS_INTEGRATION"] === "1";
const redisUrl = process.env["REDIS_URL"] || "redis://127.0.0.1:6379";

function record(n: number) {
  return { eventId: `e${n}`, occurredAtMs: Date.now(), schema: "ap.activity.v1", payload: { n } };
}

class FakeSink implements SubscriberSink {
  events: Array<{ event: string; data: string; id?: string }> = [];
  closed = false;
  send(event: string, data: string, id?: string) { if (this.closed) return false; if (event) this.events.push({ event, data, id }); return true; }
  pressured() { return false; }
  drained() { return Promise.resolve(!this.closed); }
  close() { this.closed = true; }
  ns(stream = "ap.firehose") { return this.events.filter((e) => e.event === stream).map((e) => JSON.parse(e.data).payload.n as number); }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 5_000) {
  const start = Date.now();
  while (!check()) { if (Date.now() - start > ms) throw new Error("timed out"); await wait(20); }
}

describe.skipIf(!run)("public streams on real Redis", () => {
  const prefix = `pubstream-test:${randomUUID()}`;
  let redis: Redis;
  let blocking: Redis;
  let buffer: PublicStreamBuffer;
  let grants: PublicStreamGrantStore;
  let hub: PublicStreamHub;

  beforeAll(() => {
    redis = new Redis(redisUrl);
    blocking = new Redis(redisUrl, { maxRetriesPerRequest: null });
    buffer = new PublicStreamBuffer(redis, { prefix, windowMs: 3_600_000, maxEntries: 1_000 });
    grants = new PublicStreamGrantStore(redis, prefix);
    hub = new PublicStreamHub(buffer, blocking, { maxConnections: 10, isGrantLive: (id) => grants.isLive(id), grantRecheckMs: 200 });
    hub.start();
  });

  afterAll(async () => {
    hub.stop();
    const keys = await redis.keys(`${prefix}:*`);
    if (keys.length) await redis.del(...keys);
    redis.disconnect();
  });

  it("keeps only a token's hash and finds the grant by its token", async () => {
    const { grant, token } = await grants.create({ kind: "server", label: "Test server", streams: ["ap.firehose"] });
    const raw = JSON.stringify(await redis.hgetall(`${prefix}:grants`)) + JSON.stringify(await redis.keys(`${prefix}:token:*`));
    expect(raw).not.toContain(token.slice(4));
    expect((await grants.lookup(token))?.id).toBe(grant.id);
    expect(await grants.lookup(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"))).toBeNull();
    await grants.revoke(grant.id);
    expect(await grants.lookup(token)).toBeNull();
  });

  it("refuses an expiry it cannot honour rather than never expiring", async () => {
    await expect(grants.create({ kind: "server", label: "Bad", streams: ["canonical"], expiresInDays: "soon" as unknown as number })).rejects.toThrow(/expiresInDays/);
  });

  it("lets a Pod revoke only its own app grant", async () => {
    const { grant } = await grants.create({ kind: "app", label: "App", streams: ["canonical"], approvedBy: "https://pod.example/alice", appId: "https://app.example" });
    expect(await grants.revoke(grant.id, { approvedBy: "https://pod.example/mallory" })).toBe(false);
    expect(await grants.revoke(grant.id, { approvedBy: "https://pod.example/alice", appId: "https://app.example" })).toBe(true);
  });

  it("replays, then goes live, with no gap and no repeat", async () => {
    for (let i = 1; i <= 5; i++) await buffer.append("ap.firehose", record(i));
    const sink = new FakeSink();
    const since = Date.now() - 60_000;
    // Writes that land while the replay runs must still arrive exactly once.
    const writing = (async () => { for (let i = 6; i <= 30; i++) { await buffer.append("ap.firehose", record(i)); } })();
    await hub.subscribe({ grantId: "g1", maxConnectionsForGrant: 2, streams: ["ap.firehose"], sinceMs: since }, sink);
    await writing;
    await until(() => sink.ns().length >= 30);
    expect(sink.ns()).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));

    // Resume from the cursor of the 12th event: 13..30, then new ones.
    const cursor = decodeCursor(sink.events.find((e) => JSON.parse(e.data).payload.n === 12)!.id)!;
    sink.close();
    const again = new FakeSink();
    await hub.subscribe({ grantId: "g1", maxConnectionsForGrant: 2, streams: ["ap.firehose"], positions: cursor }, again);
    await buffer.append("ap.firehose", record(31));
    await until(() => again.ns().includes(31));
    expect(again.ns()).toEqual(Array.from({ length: 19 }, (_, i) => i + 13));
    again.close();
  });

  it("gives every stream's position once replay is done", async () => {
    const sink = new FakeSink();
    await hub.subscribe({ grantId: "g4", maxConnectionsForGrant: 2, streams: ["ap.firehose", "ap.tombstones"] }, sink);
    const ready = sink.events.find((e) => e.event === "ready")!;
    expect(Object.keys(decodeCursor(ready.id)!).sort()).toEqual(["ap.firehose", "ap.tombstones"]);
    sink.close();
  });

  it("resumes a since-start cleanly from its ready cursor", async () => {
    const sink = new FakeSink();
    await hub.subscribe({ grantId: "g5", maxConnectionsForGrant: 2, streams: ["at.commit"], sinceMs: Date.now() }, sink);
    const ready = sink.events.find((e) => e.event === "ready")!;
    sink.close();
    await buffer.append("at.commit", record(100));
    const again = new FakeSink();
    await hub.subscribe({ grantId: "g5", maxConnectionsForGrant: 2, streams: ["at.commit"], positions: decodeCursor(ready.id)! }, again);
    await until(() => again.ns("at.commit").length === 1);
    expect(again.events.some((e) => e.event === "replay_gap")).toBe(false);
    expect(again.ns("at.commit")).toEqual([100]);
    again.close();
  });

  it("says so when entries after the cursor were trimmed", async () => {
    const small = new PublicStreamBuffer(redis, { prefix: `${prefix}:small`, windowMs: 3_600_000, maxEntries: 100 });
    const smallHub = new PublicStreamHub(small, new Redis(redisUrl, { maxRetriesPerRequest: null }), { maxConnections: 5, isGrantLive: async () => true });
    const first = await small.append("ap.tombstones", record(1));
    for (let i = 2; i <= 400; i++) await small.append("ap.tombstones", record(i));
    expect(await small.trim("ap.tombstones")).toBeGreaterThan(200);
    expect(await redis.xlen(small.key("ap.tombstones"))).toBeLessThanOrEqual(150);
    const sink = new FakeSink();
    await smallHub.subscribe({ grantId: "g2", maxConnectionsForGrant: 2, streams: ["ap.tombstones"], positions: { "ap.tombstones": first! } }, sink);
    expect(sink.events[0]?.event).toBe("replay_gap");
    expect(sink.ns("ap.tombstones")[0]).toBeGreaterThan(200);
    // A cursor past everything trimmed missed nothing.
    const later = sink.events.find((e) => e.event === "ap.tombstones" && JSON.parse(e.data).payload.n === 350)!;
    sink.close();
    const resumed = new FakeSink();
    await smallHub.subscribe({ grantId: "g2", maxConnectionsForGrant: 2, streams: ["ap.tombstones"], positions: decodeCursor(later.id)! }, resumed);
    expect(resumed.events.some((e) => e.event === "replay_gap")).toBe(false);
    expect(resumed.ns("ap.tombstones")[0]).toBe(351);
    resumed.close();
    smallHub.stop();
  });

  it("ends live connections when their grant is revoked", async () => {
    const { grant } = await grants.create({ kind: "server", label: "Revoked", streams: ["ap.tombstones"] });
    const sink = new FakeSink();
    await hub.subscribe({ grantId: grant.id, maxConnectionsForGrant: 2, streams: ["ap.tombstones"] }, sink);
    expect(sink.closed).toBe(false);
    await grants.revoke(grant.id);
    await until(() => sink.closed, 3_000);
  });

  it("caps connections per token", async () => {
    const a = new FakeSink();
    const b = new FakeSink();
    await hub.subscribe({ grantId: "g3", maxConnectionsForGrant: 1, streams: ["canonical"] }, a);
    await expect(hub.subscribe({ grantId: "g3", maxConnectionsForGrant: 1, streams: ["canonical"] }, b)).rejects.toThrow(/most connections/);
    a.close();
  });

  it("refuses requests without a valid token, outside its streams, or with the token in the address", async () => {
    const app = Fastify();
    registerPublicStreamRoutes(app, { hub, grants, windowMs: buffer.windowMs, adminToken: "admin-secret" });
    const { token } = await grants.create({ kind: "server", label: "AP only", streams: ["ap.firehose", "ap.tombstones"] });
    expect((await app.inject({ url: "/streams/v1" })).json().streams.length).toBe(5);
    expect((await app.inject({ url: "/streams/v1/subscribe" })).statusCode).toBe(401);
    expect((await app.inject({ url: `/streams/v1/subscribe?access_token=${token}` })).statusCode).toBe(400);
    const forbidden = await app.inject({ url: "/streams/v1/subscribe?profile=atproto", headers: { authorization: `Bearer ${token}` } });
    expect(forbidden.statusCode).toBe(403);
    expect((await app.inject({ url: "/streams/v1/subscribe?cursor=xyz", headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/internal/admin/public-streams/grants", payload: { label: "x", profile: "activitypub" } })).statusCode).toBe(401);
    const made = await app.inject({ method: "POST", url: "/internal/admin/public-streams/grants", headers: { authorization: "Bearer admin-secret" }, payload: { label: "Partner", profile: "activitypub" } });
    expect(made.statusCode).toBe(201);
    expect(made.json().token).toMatch(/^pst_/);
    const listed = await app.inject({ url: "/internal/admin/public-streams/grants", headers: { authorization: "Bearer admin-secret" } });
    expect(JSON.stringify(listed.json())).not.toContain(made.json().token);
    await app.close();
  });
});
