import { afterEach, describe, expect, it, vi } from "vitest";
import { encode } from "cborg";
import * as dagCbor from "@ipld/dag-cbor";
import { WebSocketServer } from "ws";
import type { EventPublisher } from "../../core-domain/events/CoreIdentityEvents.js";
import { DefaultAtFirehoseConsumer } from "../ingress/AtFirehoseConsumer.js";
import { InMemoryAtFirehoseCursorManager } from "../ingress/AtFirehoseCursorManager.js";
import { DefaultAtFirehoseDecoder } from "../ingress/AtFirehoseDecoder.js";
import { RelevanceAtFirehosePrefilter } from "../ingress/AtFirehosePrefilter.js";
import {
  DefaultAtIngressRelevancePolicy,
  InMemoryAtIngressFollowAllowlist,
  InMemoryAtIngressInteractionStore,
  InMemoryAtIngressStandardSiteBudget,
  type AtIngressRelevancePolicy,
} from "../ingress/AtIngressRelevancePolicy.js";
import type { FirehoseLease, FirehoseSourceFence } from "../ingress/RedisAtFirehoseSourceFence.js";

const LOCAL = "did:plc:localaliceaaaaaaaaaaaaaa";
const FOLLOWED = "did:plc:followedddddddddddddddddd";
const STRANGER = "did:plc:strangercccccccccccccccc";

function policy(extra: { budget?: number } = {}) {
  const allowlist = new InMemoryAtIngressFollowAllowlist();
  void allowlist.observeLocalFollow({ action: "create", followRefId: "f1", subjectDid: FOLLOWED });
  return new DefaultAtIngressRelevancePolicy({
    allowlist,
    localDirectory: { localDidStatus: async (did) => (did === LOCAL ? "hosted" : null) },
    interactions: new InMemoryAtIngressInteractionStore(),
    standardSiteBudget: new InMemoryAtIngressStandardSiteBudget(extra.budget ?? 180),
  });
}
const like = (subject: string) => ({
  ops: [{ action: "create", path: "app.bsky.feed.like/1" }],
  blocks: dagCbor.encode({ $type: "app.bsky.feed.like", subject: { uri: `at://${subject}/app.bsky.feed.post/1` } }),
});
const unlike = { ops: [{ action: "delete", path: "app.bsky.feed.like/1" }], blocks: new Uint8Array() };
const commit = (did: string, body: unknown) => ({ eventType: "#commit" as const, did, body });
async function decide(filter: RelevanceAtFirehosePrefilter, frame: Parameters<typeof filter.classify>[0]) {
  return filter.shouldQueue(frame, await filter.classify(frame));
}

describe("prefilter decisions", () => {
  it("keeps followed repos and records about local accounts, drops the rest", async () => {
    const filter = new RelevanceAtFirehosePrefilter(policy());
    expect(await decide(filter, commit(FOLLOWED, like(STRANGER)))).toBe(true);
    expect(await decide(filter, commit(STRANGER, like("did:plc:nobodyeeeeeeeeeeeeeeeeee")))).toBe(false);
    expect(await decide(filter, commit(STRANGER, like(LOCAL)))).toBe(true);
    expect(await decide(filter, commit(LOCAL, like(STRANGER)))).toBe(false);
  });

  it("keeps an undone like that arrives before the like was verified", async () => {
    let now = 0;
    const filter = new RelevanceAtFirehosePrefilter(policy(), () => now);
    expect(await decide(filter, commit(STRANGER, unlike))).toBe(false);
    // Looked up side by side, decided in order.
    const frames = [commit(STRANGER, like(LOCAL)), commit(STRANGER, unlike)];
    const decisions = await Promise.all(frames.map((frame) => filter.classify(frame)));
    expect(decisions[1]?.relevant).toBe(false);
    expect(frames.map((frame, i) => filter.shouldQueue(frame, decisions[i]!))).toEqual([true, true]);
    now = 61 * 60 * 1000;
    expect(await decide(filter, commit(STRANGER, unlike))).toBe(false);
  });

  it("bounds the repos it remembers", async () => {
    const filter = new RelevanceAtFirehosePrefilter(policy(), () => 0, 1);
    await decide(filter, commit(STRANGER, like(LOCAL)));
    await decide(filter, commit(FOLLOWED, unlike));
    expect(await decide(filter, commit(STRANGER, unlike))).toBe(false);
  });

  it("keeps what it cannot classify", async () => {
    const broken = { classifyFrame: async () => { throw new Error("redis down"); } } as unknown as AtIngressRelevancePolicy;
    expect(await decide(new RelevanceAtFirehosePrefilter(broken), commit(STRANGER, unlike))).toBe(true);
    expect(await decide(new RelevanceAtFirehosePrefilter(policy()), { eventType: "#commit", did: null, body: {} })).toBe(true);
  });

  it("leaves the per-repo budget to the verifier", async () => {
    const p = policy({ budget: 1 });
    const filter = new RelevanceAtFirehosePrefilter(p);
    const frame = commit(STRANGER, { ops: [{ action: "create", path: "site.standard.document/1" }] });
    for (let i = 0; i < 5; i++) expect((await filter.classify(frame))?.relevant).toBe(true);
    expect((await p.classifyFrame(frame)).relevant).toBe(true);
    expect((await p.classifyFrame(frame)).relevant).toBe(false);
  });
});

describe("prefilter on the relay connection", () => {
  const path = "/xrpc/com.atproto.sync.subscribeRepos";
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => { for (const fn of cleanups.splice(0)) await fn(); });
  const until = (check: () => unknown) => vi.waitFor(() => { if (!check()) throw new Error("not yet"); }, { timeout: 5000, interval: 10 });
  const wire = (seq: number, did: string, body: object = {}) =>
    Buffer.concat([encode({ op: 1, t: "#commit" }), encode({ seq, repo: did, ops: [], ...body })]);

  async function run(frames: Buffer[], options: {
    policy?: AtIngressRelevancePolicy; fence?: FirehoseSourceFence;
    publish?: (event: { seq: number }) => Promise<void>;
  } = {}) {
    let connections = 0;
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    wss.on("connection", (socket) => { connections++; for (const frame of frames) socket.send(frame); });
    const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}${path}`;
    const queued: number[] = [];
    const publisher = {
      publish: async (_topic: string, event: { seq: number }) => { await options.publish?.(event); queued.push(event.seq); },
    } as unknown as EventPublisher;
    const cursor = new InMemoryAtFirehoseCursorManager();
    const consumer = new DefaultAtFirehoseConsumer(new DefaultAtFirehoseDecoder(), cursor, publisher, undefined,
      options.fence, undefined, new RelevanceAtFirehosePrefilter(options.policy ?? policy()));
    cleanups.push(async () => {
      await consumer.stop("fixture");
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });
    await consumer.start({ id: "fixture", url, sourceType: "relay" });
    return { queued, cursor, consumer, connections: () => connections };
  }

  it("queues only what is needed, in order, and checkpoints past what it skipped", async () => {
    const frames = Array.from({ length: 1500 }, (_, i) => wire(i + 1, (i + 1) % 100 === 0 ? FOLLOWED : STRANGER));
    frames.push(wire(1501, STRANGER));
    const { queued, cursor, consumer, connections } = await run(frames);
    await until(() => queued.length === 15);
    expect(queued).toEqual(Array.from({ length: 15 }, (_, i) => (i + 1) * 100));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await consumer.stop("fixture");
    expect(await cursor.getCommittedCursor("fixture")).toBe(1501);
    expect(connections()).toBe(1);
  });

  it("looks frames up side by side, and never past the window", async () => {
    const inner = policy();
    let active = 0, peak = 0;
    const slow = {
      mode: "local",
      classifyFrame: async (input: Parameters<AtIngressRelevancePolicy["classifyFrame"]>[0]) => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return inner.classifyFrame(input);
      },
    } as unknown as AtIngressRelevancePolicy;
    const { queued } = await run([
      ...Array.from({ length: 400 }, (_, i) => wire(i + 1, STRANGER, { pad: new Uint8Array(20_000) })),
      wire(401, FOLLOWED),
    ], { policy: slow });
    await until(() => queued.length === 1);
    expect(queued).toEqual([401]);
    expect(peak).toBeGreaterThan(8);
    expect(peak).toBeLessThanOrEqual(80);
  });

  it("does not checkpoint past a needed frame the broker has not taken", async () => {
    const { queued, cursor, consumer } = await run(
      [wire(1, STRANGER), wire(2, FOLLOWED), wire(3, STRANGER)],
      { publish: () => new Promise<void>(() => undefined) },
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    await consumer.stop("fixture");
    expect(queued).toEqual([]);
    expect(await cursor.getCommittedCursor("fixture")).toBe(1);
  });

  it("notes a skipped frame with the source lease before committing it", async () => {
    const calls: string[] = [];
    const lease = { token: "t" } as unknown as FirehoseLease;
    const fence: FirehoseSourceFence = {
      tryAcquire: async () => lease, renew: async () => true, release: async () => undefined,
      getResumeCursor: async () => 0,
      markAcknowledged: async (_id, _lease, seq) => { calls.push(`ack ${seq}`); },
      commit: async (_id, _lease, seq) => { calls.push(`commit ${seq}`); },
    };
    const { queued, consumer } = await run([wire(1, FOLLOWED), wire(2, STRANGER), wire(3, STRANGER)], { fence });
    await until(() => queued.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await consumer.stop("fixture");
    expect(calls).toEqual(["ack 1", "ack 3", "commit 3"]);
  });

  it("ends the session on an undecodable frame, after the frames before it", async () => {
    const { queued, connections } = await run([wire(1, FOLLOWED), Buffer.from("junk"), wire(2, FOLLOWED)]);
    await until(() => connections() >= 2);
    expect(queued).toEqual([1]);
  });
});
