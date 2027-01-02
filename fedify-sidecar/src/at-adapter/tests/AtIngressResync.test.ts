import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encode } from "cborg";
import { Redis } from "ioredis";
import { DefaultAtFirehoseDecoder } from "../ingress/AtFirehoseDecoder.js";
import { InMemoryAtCrossSourceCommitDedupe } from "../ingress/AtCrossSourceCommitDedupe.js";
import { InMemoryAtIngressAuditPublisher } from "../ingress/AtIngressAuditPublisher.js";
import { InMemoryAtIngressEventClassifier } from "../ingress/AtIngressEventClassifier.js";
import type { AtFirehoseRawEnvelope } from "../ingress/AtIngressEvents.js";
import {
  RedisAtIngressResyncQueue,
  type AtResyncQueueLimits,
  type AtResyncRedis,
} from "../ingress/AtIngressResyncQueue.js";
import { AtIngressResyncWorker, type AtIngressResyncWorkerOptions } from "../ingress/AtIngressResyncWorker.js";
import { AtIngressRuntime } from "../ingress/AtIngressRuntime.js";
import {
  DefaultAtIngressVerifier,
  type AtCommitVerifier,
  type AtSyncRebuildOptions,
  type AtSyncRebuilder,
} from "../ingress/AtIngressVerifier.js";

const RELAY = "wss://relay.example/xrpc/com.atproto.sync.subscribeRepos";
const SLOW = "did:plc:slowaaaaaaaaaaaaaaaaaaaa";
const OTHER = "did:plc:otherbbbbbbbbbbbbbbbbbbb";
const PREFIX = "at:ingress:resync:v1:{resync}";
const POST = "app.bsky.feed.post";

interface Op { action: "create" | "update" | "delete"; rkey: string; cid?: string }
let seq = 0;
/** A real revision (TID), which the cross-source duplicate check needs. */
const tid = (n: number) => `3jzfcijpj2z${String.fromCharCode(97 + n)}a`;

function frame(eventType: string, did: string, body: Record<string, unknown>): AtFirehoseRawEnvelope {
  seq += 1;
  const bytes = Buffer.concat([
    encode({ op: 1, t: eventType }),
    encode({ seq, ...(eventType === "#commit" ? { repo: did } : { did }), ...body }),
  ]);
  return {
    seq, did, source: RELAY, sourceType: "relay", eventType,
    receivedAt: new Date().toISOString(), rawCborBase64: bytes.toString("base64"),
  } as unknown as AtFirehoseRawEnvelope;
}
const commit = (did: string, rev: string, since: string | null, ops: Op[]) => frame("#commit", did, { rev, since, ops });
const account = (did: string, active: boolean) => frame("#account", did, { active, ...(active ? {} : { status: "deleted" }) });

let redis: Redis;
const workers: AtIngressResyncWorker[] = [];

beforeAll(async () => {
  redis = new Redis(process.env["REDIS_URL"] ?? "redis://127.0.0.1:6379", {
    lazyConnect: true, maxRetriesPerRequest: 1, db: 12,
  });
  await redis.connect();
});
beforeEach(async () => {
  for (const worker of workers.splice(0)) await worker.stop();
  await redis.flushdb();
});
afterAll(async () => {
  for (const worker of workers.splice(0)) await worker.stop();
  await redis.flushdb();
  await redis.quit();
});

/** Intake of one process. Heads are shared like the registry; the PDS side is `rebuild`. */
function setup(options: {
  heads?: Map<string, string>;
  rebuild: (did: string, options: AtSyncRebuildOptions, heads: Map<string, string>) => Promise<{ success: boolean; rev?: string; reason?: string }>;
  limits?: Partial<AtResyncQueueLimits>;
  worker?: Partial<AtIngressResyncWorkerOptions>;
  policy?: any;
  dedupe?: InMemoryAtCrossSourceCommitDedupe;
  onPublish?: (event: any) => void;
}) {
  const heads = options.heads ?? new Map<string, string>();
  const published: any[] = [];
  const audit = new InMemoryAtIngressAuditPublisher();
  const commitVerifier: AtCommitVerifier = {
    async verifyCommit(body) {
      const head = heads.get(body.repo);
      if (body.tooBig) return { isValid: true, requiresSync: true, reason: "too big", ops: [] };
      if (head && head < body.rev && head !== body.since) return { isValid: true, requiresSync: true, reason: "gap", ops: [] };
      if (!head || head < body.rev) heads.set(body.repo, body.rev);
      return {
        isValid: true,
        ops: body.ops.map((op: Op) => ({
          action: op.action, collection: POST, rkey: op.rkey, cid: op.cid ?? null,
          record: op.action === "delete" ? null : { text: op.rkey },
        })),
      };
    },
  };
  const rebuilder: AtSyncRebuilder = { rebuildRepo: (did, o = {}) => options.rebuild(did, o, heads) };
  const verifier = new DefaultAtIngressVerifier(
    new DefaultAtFirehoseDecoder(), new InMemoryAtIngressEventClassifier(), audit,
    { publish: async (_topic: string, event: any) => { options.onPublish?.(event); published.push(event); } } as any,
    commitVerifier,
    { resolveIdentity: async () => ({ success: true, didDocument: {} }) },
    rebuilder, undefined, undefined, options.policy, options.dedupe ?? new InMemoryAtCrossSourceCommitDedupe(),
  );
  const queue = new RedisAtIngressResyncQueue(redis as unknown as AtResyncRedis, options.limits);
  verifier.setResyncQueue(queue);
  const worker = new AtIngressResyncWorker({ queue, processor: verifier, pollMs: 20, stopTimeoutMs: 100, ...options.worker });
  workers.push(worker);
  const summary = (did = SLOW) => published.filter((e) => e.did === did).map((e) =>
    e.eventType === "#commit" ? `${e.recovered ? "recovered " : ""}${e.commit.operation} ${e.commit.rkey}` : e.eventType);
  return { heads, published, audit, verifier, queue, worker, summary };
}

/** Moves the head like HttpAtSyncRebuilder does: records out first, then the head. */
async function reanchor(
  did: string, o: AtSyncRebuildOptions, heads: Map<string, string>, rev: string, records: Array<{ rkey: string; cid: string }>,
) {
  if (o.mayContinue && !o.mayContinue()) return { success: false, reason: "stopped" };
  if (records.length > 0) {
    await o.publishRecovered?.({
      rev, truncated: false,
      records: records.map((r) => ({ collection: POST, ...r, record: { text: r.rkey } })),
    });
  }
  const since = heads.get(did);
  heads.set(did, rev);
  return {
    success: true, rev,
    recovered: records.map((r) => ({ collection: POST, ...r, record: { text: r.rkey } })),
    ...(since !== undefined && since < rev ? { recoveredSince: since } : {}),
  };
}

async function eventually(check: () => void | Promise<void>, timeoutMs = 4_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try { await check(); return; } catch (error) {
      if (Date.now() > end) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
const nothingLeft = async () => {
  const keys = await redis.keys(`${PREFIX}*`);
  expect(keys.filter((key) => !key.endsWith(":bytes"))).toEqual([]);
  expect(Number(await redis.get(`${PREFIX}:bytes`))).toBe(0);
};
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

describe("background ATProto repo re-syncs", () => {
  it("lets a batch finish while one account's PDS is still answering", async () => {
    const pds = gate();
    const t = setup({
      heads: new Map([[SLOW, "a1"], [OTHER, "a1"]]),
      rebuild: async (did, o, heads) => { await pds.opened; return reanchor(did, o, heads, "a3", [{ rkey: "p3", cid: "c3" }]); },
    });
    t.worker.start();
    let batch: ((payload: any) => Promise<void>) | undefined;
    const runtime = new AtIngressRuntime({
      config: { brokers: [], clientId: "t", consumerGroupId: "t", rawTopic: "at.firehose.raw.v1", sources: [{ id: "r", url: RELAY, sourceType: "relay" }] },
      firehoseConsumer: { start: async () => undefined, stop: async () => undefined } as any,
      verifier: t.verifier,
      consumerFactory: () => ({
        connect: async () => undefined, subscribe: async () => undefined, stop: async () => undefined, disconnect: async () => undefined,
        run: async (config: any) => { batch = config.eachBatch; },
      }),
    });
    await runtime.start();
    const frames = [
      commit(SLOW, "a3", "a2", [{ action: "create", rkey: "p3", cid: "c3" }]),
      commit(SLOW, "a4", "a3", [{ action: "create", rkey: "p4", cid: "c4" }]),
      commit(OTHER, "a2", "a1", [{ action: "create", rkey: "o2", cid: "c2" }]),
    ];
    const resolved: string[] = [];
    await batch!({
      batch: { topic: "at.firehose.raw.v1", partition: 0, messages: frames.map((f, i) => ({ offset: String(i), value: Buffer.from(JSON.stringify(f)) })) },
      resolveOffset: (offset: string) => resolved.push(offset), heartbeat: async () => undefined,
      commitOffsetsIfNecessary: async () => undefined, isRunning: () => true, isStale: () => false,
    });

    // The whole batch is committed and the other account's post is out.
    expect(resolved.at(-1)).toBe("2");
    expect(t.summary(OTHER)).toEqual(["create o2"]);
    expect(t.summary()).toEqual([]);

    pds.open();
    await eventually(() => expect(t.summary()).toEqual(["recovered create p3", "create p4"]));
    await eventually(nothingLeft);
    expect(t.audit.published).toEqual([]);
    await runtime.stop();
  });

  it("keeps the repo's frames in order, deletions included, and publishes nothing twice", async () => {
    const pds = gate();
    const t = setup({
      heads: new Map([[SLOW, tid(1)]]),
      rebuild: async (did, o, heads) => { await pds.opened; return reanchor(did, o, heads, tid(5), [{ rkey: "p2", cid: "c2" }, { rkey: "p5", cid: "c5" }]); },
    });
    t.worker.start();
    const again = commit(SLOW, tid(4), tid(3), [{ action: "delete", rkey: "old" }]);
    for (const f of [
      commit(SLOW, tid(3), tid(2), [{ action: "create", rkey: "gone", cid: "cg" }]),
      again,
      { ...again, seq: 900_001 }, // the same commit from another relay
      commit(SLOW, tid(5), tid(4), [{ action: "delete", rkey: "gone" }, { action: "create", rkey: "p5", cid: "c5" }]),
      commit(SLOW, tid(6), tid(5), [{ action: "update", rkey: "p5", cid: "c6" }]),
      account(SLOW, false),
    ]) expect(await t.verifier.handleRawEvent(f)).toBe(true);
    pds.open();
    await eventually(() => expect(t.summary()).toEqual([
      "recovered create p2", "recovered create p5", "delete old", "delete gone", "update p5", "#account",
    ]));
    await eventually(nothingLeft);
    expect(t.heads.get(SLOW)).toBe(tid(6));
  });

  it("re-syncs once for many frames the new head already covers", async () => {
    let rebuilds = 0;
    const pds = gate();
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      rebuild: async (did, o, heads) => { rebuilds += 1; await pds.opened; return reanchor(did, o, heads, "a4", []); },
    });
    t.worker.start();
    await t.verifier.handleRawEvent(frame("#commit", SLOW, { rev: "a2", since: "a1", ops: [], tooBig: true }));
    await t.verifier.handleRawEvent(frame("#commit", SLOW, { rev: "a3", since: "a2", ops: [], tooBig: true }));
    await t.verifier.handleRawEvent(frame("#sync", SLOW, { rev: "a4" }));
    pds.open();
    await eventually(nothingLeft);
    expect(rebuilds).toBe(1);
  });

  it("re-syncs again when a parked frame is past the head the PDS gave", async () => {
    const revs = ["a3", "a6"];
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      rebuild: async (did, o, heads) => reanchor(did, o, heads, revs.shift()!, []),
    });
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", []));
    await t.verifier.handleRawEvent(commit(SLOW, "a6", "a5", [{ action: "delete", rkey: "x" }]));
    t.worker.start();
    await eventually(nothingLeft);
    expect(t.summary()).toEqual(["delete x"]);
    expect(t.heads.get(SLOW)).toBe("a6");
  });

  it("finds parked frames again after a crash in the middle of a replay", async () => {
    const heads = new Map([[SLOW, "a1"]]);
    const dedupe = new InMemoryAtCrossSourceCommitDedupe();
    const first = setup({ heads, dedupe, limits: { leaseMs: 300 }, rebuild: async (did, o, h) => reanchor(did, o, h, "a3", []) });
    await first.verifier.handleRawEvent(commit(SLOW, "a3", "a2", [{ action: "delete", rkey: "one" }]));
    await first.verifier.handleRawEvent(commit(SLOW, "a4", "a3", [{ action: "delete", rkey: "two" }]));
    // This process took the repo and handled one frame, then died without giving it back.
    const claim = (await first.queue.claim())!;
    await first.queue.begin(claim);
    await first.verifier.resyncRepo(SLOW, RELAY, { timeoutMs: 1_000, requireDiff: true, mayContinue: () => true });
    const parked = (await first.queue.peek(claim))!;
    expect(await first.verifier.replayFrame(parked.envelope, { coveredRev: "a3", published: new Set(), completeSince: null, giveUp: false })).toBe("handled");
    await first.queue.pop(claim, parked);

    const second = setup({ heads, dedupe, limits: { leaseMs: 300 }, rebuild: async (did, o, h) => reanchor(did, o, h, "a3", []) });
    expect(await second.queue.claim()).toBeNull(); // still leased
    second.worker.start();
    await eventually(() => expect(second.summary()).toEqual(["delete two"]));
    await eventually(nothingLeft);
    // The dead worker's token no longer works.
    await expect(first.queue.pop(claim, parked)).rejects.toThrow("lease was lost");
  });

  it("neither publishes nor moves the head once it no longer holds the repo", async () => {
    const pds = gate();
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      limits: { leaseMs: 200 },
      rebuild: async (did, o, heads) => { await pds.opened; return reanchor(did, o, heads, "a3", [{ rkey: "p3", cid: "c3" }]); },
    });
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", []));
    t.worker.start();
    await eventually(async () => expect(await redis.hget(`${PREFIX}:job:${SLOW}`, "attempts")).toBe("1"));
    await redis.hset(`${PREFIX}:owners`, SLOW, "another-worker");
    await new Promise((resolve) => setTimeout(resolve, 120));
    pds.open();
    await t.worker.idle();
    expect(t.heads.get(SLOW)).toBe("a1");
    expect(t.published).toEqual([]);
  });

  it("gives its repos back on shutdown, with their frames", async () => {
    const pds = gate();
    const heads = new Map([[SLOW, "a1"]]);
    const t = setup({ heads, rebuild: async (did, o, h) => { await pds.opened; return reanchor(did, o, h, "a3", []); } });
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", [{ action: "delete", rkey: "one" }]));
    t.worker.start();
    await eventually(async () => expect(await redis.hget(`${PREFIX}:job:${SLOW}`, "attempts")).toBe("1"));
    const stopping = t.worker.stop();
    pds.open();
    await stopping;
    expect(heads.get(SLOW)).toBe("a1");
    expect(await redis.hget(`${PREFIX}:job:${SLOW}`, "attempts")).toBe("0"); // an interrupted try doesn't count
    const next = setup({ heads, rebuild: async (did, o, h) => reanchor(did, o, h, "a3", []) });
    next.worker.start();
    await eventually(nothingLeft);
    expect(next.summary()).toEqual(["delete one"]);
  });

  it("retries with the frames parked, then handles them without the re-sync and goes on in the background", async () => {
    let up = false;
    let rebuilds = 0;
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      limits: { minRetryMs: 50 },
      worker: { retryMs: 60, maxParkMs: 100 },
      rebuild: async (did, o, heads) => {
        rebuilds += 1;
        return up ? reanchor(did, o, heads, "a4", [{ rkey: "p3", cid: "c3" }, { rkey: "p4", cid: "c4" }]) : { success: false, reason: "PDS is down" };
      },
    });
    t.worker.start();
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", [{ action: "create", rkey: "p3", cid: "c3" }]));
    await eventually(async () => expect(await redis.hget(`${PREFIX}:job:${SLOW}`, "state")).toBe("backoff"));
    expect(rebuilds).toBeGreaterThanOrEqual(2);
    expect(t.audit.published.map((e: any) => e.reason)).toEqual(["sync_rebuild_failed"]);
    expect(t.published).toEqual([]);
    up = true;
    await eventually(() => expect(t.summary()).toEqual(["recovered create p3", "recovered create p4"]));
    await eventually(nothingLeft);
  });

  it("does not hold back an account deletion while the PDS is down", async () => {
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      worker: { retryMs: 30_000, maxParkMs: 300_000 },
      rebuild: async () => ({ success: false, reason: "PDS is down" }),
    });
    t.worker.start();
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", []));
    await eventually(async () => expect(await redis.hexists(`${PREFIX}:owners`, SLOW)).toBe(0));
    expect(await redis.hget(`${PREFIX}:job:${SLOW}`, "state")).toBe("parking");
    await t.verifier.handleRawEvent(account(SLOW, false));
    await eventually(() => expect(t.summary()).toEqual(["#account"]));
  });

  it("drops a job that never succeeds, so nothing is retried forever", async () => {
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      worker: { retryMs: 10, maxParkMs: 0, maxAgeMs: 0 },
      rebuild: async () => ({ success: false, reason: "RepoNotFound" }),
    });
    t.worker.start();
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", []));
    await eventually(nothingLeft);
    expect(t.audit.published).toHaveLength(1);
  });

  it("limits what one repo may park, records what found no room, and re-syncs past it", async () => {
    const pds = gate();
    const revs = ["a3", "a5"];
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      limits: { maxFramesPerRepo: 2 },
      rebuild: async (did, o, heads) => { await pds.opened; return reanchor(did, o, heads, revs.shift() ?? "a5", []); },
    });
    t.worker.start();
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", []));
    await eventually(async () => expect(await redis.hget(`${PREFIX}:job:${SLOW}`, "attempts")).toBe("1"));
    await t.verifier.handleRawEvent(commit(SLOW, "a4", "a3", []));
    await t.verifier.handleRawEvent(commit(SLOW, "a5", "a4", []));
    await t.verifier.handleRawEvent(account(SLOW, true)); // still finds room
    expect(await redis.llen(`${PREFIX}:frames:${SLOW}`)).toBe(3);
    expect(t.audit.published).toHaveLength(1);
    pds.open();
    await eventually(nothingLeft);
    expect(t.heads.get(SLOW)).toBe("a5");
    expect(t.summary()).toEqual(["#account"]);
  });

  it("re-syncs in place when the queue has no room for another repo", async () => {
    const t = setup({
      heads: new Map([[SLOW, "a1"]]), limits: { maxRepos: 0 },
      rebuild: async (did, o, heads) => reanchor(did, o, heads, "a3", [{ rkey: "p3", cid: "c3" }]),
    });
    expect(await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", []))).toBe(true);
    expect(t.summary()).toEqual(["recovered create p3"]);
  });

  it("keeps the frames when publishing fails, and repeats them after the outage", async () => {
    let down = true;
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      onPublish: () => { if (down) throw new Error("broker is down"); },
      rebuild: async (did, o, heads) => reanchor(did, o, heads, "a3", []),
    });
    t.worker.start();
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", [{ action: "delete", rkey: "one" }]));
    await eventually(async () => {
      expect(t.heads.get(SLOW)).toBe("a3");
      expect(await redis.hexists(`${PREFIX}:owners`, SLOW)).toBe(0);
    });
    expect(await redis.llen(`${PREFIX}:frames:${SLOW}`)).toBe(1);
    down = false;
    await redis.zadd(`${PREFIX}:due`, 0, SLOW); // skip the pause
    await eventually(nothingLeft);
    expect(t.summary()).toEqual(["delete one"]);
  });

  it("asks for a retry of the frame when Redis can't take it", async () => {
    const t = setup({ heads: new Map([[SLOW, "a1"]]), rebuild: async () => ({ success: false }) });
    t.verifier.setResyncQueue({ park: async () => "not_pending", open: async () => { throw new Error("redis is down"); } });
    expect(await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", []))).toBe(false);
  });

  it("skips a recovered record that can never be published, instead of failing the re-sync for good", async () => {
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      onPublish: (event) => { if (event.commit?.rkey === "bad") throw Object.assign(new Error("not serialisable"), { transient: false }); },
      rebuild: async (did, o, heads) => reanchor(did, o, heads, "a3", [{ rkey: "bad", cid: "cb" }, { rkey: "good", cid: "cg" }]),
    });
    t.worker.start();
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", []));
    await eventually(nothingLeft);
    expect(t.summary()).toEqual(["recovered create good"]);
    expect(t.audit.published.map((e: any) => e.reason)).toEqual(["processing_failed"]);
  });

  it("does not bring back a post whose deletion never reached us", async () => {
    const pds = gate();
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      rebuild: async (did, o, heads) => { await pds.opened; return reanchor(did, o, heads, "a5", [{ rkey: "kept", cid: "c2" }]); },
    });
    t.worker.start();
    // a4 deleted "gone" and a5 edited "kept", but the relay never sent either.
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", [
      { action: "create", rkey: "gone", cid: "cg" }, { action: "create", rkey: "kept", cid: "c1" },
    ]));
    pds.open();
    await eventually(nothingLeft);
    expect(t.summary()).toEqual(["recovered create kept"]);
  });

  it("keeps a post that was deleted and written again under the same key", async () => {
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      rebuild: async (did, o, heads) => reanchor(did, o, heads, "a4", [{ rkey: "k", cid: "new" }]),
    });
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", [{ action: "delete", rkey: "k" }]));
    await t.verifier.handleRawEvent(commit(SLOW, "a4", "a3", [{ action: "create", rkey: "k", cid: "new" }]));
    t.worker.start();
    await eventually(nothingLeft);
    expect(t.summary()).toEqual(["recovered create k"]);
  });

  it("removes one frame per pop, even when Redis receives the command twice", async () => {
    const t = setup({ heads: new Map([[SLOW, "a1"]]), rebuild: async () => ({ success: false }) });
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", []));
    await t.verifier.handleRawEvent(account(SLOW, false));
    const claim = (await t.queue.claim())!;
    await t.queue.begin(claim);
    const frame = (await t.queue.peek(claim))!;
    await t.queue.pop(claim, frame);
    await t.queue.pop(claim, frame);
    expect((await t.queue.peek(claim))?.envelope.eventType).toBe("#account");
  });

  it("finishes what is queued when it is switched off, and re-syncs new repos in place", async () => {
    const heads = new Map([[SLOW, "a1"], [OTHER, "a1"]]);
    const t = setup({ heads, rebuild: async (did, o, h) => reanchor(did, o, h, "a3", []) });
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", []));
    t.verifier.setResyncQueue(t.queue, { acceptNew: false });
    await t.verifier.handleRawEvent(account(SLOW, false));
    expect(t.summary()).toEqual([]); // still behind its commit
    await t.verifier.handleRawEvent(commit(OTHER, "a3", "a2", []));
    expect(heads.get(OTHER)).toBe("a3");
    t.worker.start();
    await eventually(nothingLeft);
    expect(t.summary()).toEqual(["#account"]);
  });

  it("stops publishing recovered records as soon as intake is stopped", async () => {
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      onPublish: () => { void t.worker.stop(); },
      rebuild: async (did, o, heads) => {
        try {
          return await reanchor(did, o, heads, "a3", [{ rkey: "1", cid: "1" }, { rkey: "2", cid: "2" }, { rkey: "3", cid: "3" }]);
        } catch (error) { return { success: false, reason: String(error) }; }
      },
    });
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", []));
    t.worker.start();
    await eventually(() => expect(t.published).toHaveLength(1));
    await t.worker.idle();
    expect(t.published).toHaveLength(1);
    expect(t.heads.get(SLOW)).toBe("a1");
    expect(await redis.llen(`${PREFIX}:frames:${SLOW}`)).toBe(1);
  });

  it("brings in nothing from an account that nobody follows any more", async () => {
    let followed = true;
    let rebuilds = 0;
    const t = setup({
      heads: new Map([[SLOW, "a1"]]),
      policy: {
        mode: "local",
        classifyFrame: async () => followed
          ? { relevant: true, scope: "author", reason: "followed_or_local_external" }
          : { relevant: false, scope: "interaction", reason: "unrelated_repo" },
        filterVerifiedOps: async (_did: string, _decision: unknown, ops: unknown[]) => ops,
        noteInteractionPublished: async () => undefined,
      },
      rebuild: async (did, o, heads) => { rebuilds += 1; return reanchor(did, o, heads, "a3", [{ rkey: "p", cid: "c" }]); },
    });
    await t.verifier.handleRawEvent(commit(SLOW, "a3", "a2", []));
    followed = false;
    t.worker.start();
    await eventually(nothingLeft);
    expect(rebuilds).toBe(0);
    expect(t.published).toEqual([]);
  });

  it("handles every frame exactly once, in order, with two processes and random timing", async () => {
    const heads = new Map<string, string>();
    const dedupe = new InMemoryAtCrossSourceCommitDedupe();
    const latest = new Map<string, string>();
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.random() * ms));
    const rebuild = async (did: string, o: AtSyncRebuildOptions, h: Map<string, string>) => {
      await pause(8);
      if (Math.random() < 0.2) return { success: false, reason: "flaky PDS" };
      return reanchor(did, o, h, latest.get(did)!, []);
    };
    const worker = { retryMs: 5, maxParkMs: 60_000, concurrency: 4 };
    const a = setup({ heads, dedupe, rebuild, worker });
    const b = setup({ heads, dedupe, rebuild, worker });
    a.worker.start();
    b.worker.start();
    const dids = Array.from({ length: 12 }, (_, i) => `did:plc:${String.fromCharCode(97 + i).repeat(24)}`);
    const expected = new Map<string, string[]>();
    await Promise.all(dids.map(async (did, index) => {
      const intake = index % 2 ? a : b;
      let since = "r000";
      heads.set(did, since);
      expected.set(did, []);
      for (let n = 1; n <= 40; n += 1) {
        const rev = `r${String(n).padStart(3, "0")}`;
        latest.set(did, rev);
        const lostOnTheWay = Math.random() < 0.15;
        if (!lostOnTheWay) {
          expect(await intake.verifier.handleRawEvent(commit(did, rev, since, [{ action: "delete", rkey: rev }]))).toBe(true);
          expected.get(did)!.push(`delete ${rev}`);
        }
        since = rev;
        await pause(3);
      }
    }));
    await eventually(nothingLeft, 15_000);
    const all = [...a.published, ...b.published];
    for (const did of dids) {
      const got = all.filter((e) => e.did === did);
      expect(got.map((e) => `delete ${e.commit.rkey}`).sort()).toEqual(expected.get(did));
      expect([...a.summary(did)]).toEqual([...a.summary(did)].sort());
      expect([...b.summary(did)]).toEqual([...b.summary(did)].sort());
    }
    expect([...a.audit.published, ...b.audit.published]).toEqual([]);
  }, 30_000);
});
