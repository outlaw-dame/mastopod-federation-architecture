/**
 * Disposable CI proof using independent Node processes, not hosted federation.
 * No federation requests, shared production keys, or live broker configuration.
 */
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createClient } from "redis";
import { retireConfirmedStoppedConsumer } from "../src/queue/redis-stream-retention.js";
import {
  RedisStreamsQueue,
  type InboundEnvelope,
  type OutboundJob,
} from "../src/queue/sidecar-redis-queue-core.js";

const redisUrl = "redis://127.0.0.1:6379";
if (process.env["CI"] !== "true" || process.env["REDIS_URL"] !== redisUrl) {
  throw new Error("Independent-process proof requires the disposable CI loopback broker");
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error("PROOF FAILED: " + message);
}
function config(stem: string, count: number, claimIdleTimeMs: number) {
  assert(/^proof:process:[a-f0-9-]+:[a-z0-9-]+$/.test(stem), "invalid fixture namespace");
  return {
    redisUrl,
    inboundStreamKey: stem + ":inbound", outboundStreamKey: stem + ":outbound",
    outboxIntentStreamKey: stem + ":intent", originReconcileStreamKey: stem + ":origin",
    inboundDlqStreamKey: stem + ":dlq-in", outboundDlqStreamKey: stem + ":dlq-out",
    outboxIntentDlqStreamKey: stem + ":dlq-intent", originReconcileDlqStreamKey: stem + ":dlq-origin",
    consumerGroup: stem + ":group", maxStreamLength: count, maxDlqLength: 2,
    blockTimeoutMs: 100, readBatchCount: 1, claimBatchCount: 1, claimIdleTimeMs,
  };
}

type Fixture = { messageId: string; payload: InboundEnvelope | OutboundJob; elapsedMs: number };
type Report = { type: "read" | "done"; pid: number; inbound: Fixture[]; outbound: Fixture[]; cpuMicros: number };
type Message = Report | { type: "ready"; pid: number };

async function deadline<T>(work: Promise<T>, label: string, ms = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " deadline exceeded")), ms);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

function waitForCommand(command: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.once("message", value => value === command ? resolve() : reject(new Error("unexpected parent command")));
  });
}
function send(message: Message): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send) return reject(new Error("missing child IPC"));
    process.send(message, error => error ? reject(error) : resolve());
  });
}

async function childMain(stem: string, count: number, hold: boolean) {
  assert(process.connected && count > 0 && count <= 180 && (!hold || count === 1), "invalid child arguments");
  // Exit if the parent disappears, including during blocked broker operations.
  const orphaned = () => process.exit(2);
  process.once("disconnect", orphaned);
  const queue = new RedisStreamsQueue({
    ...config(stem, 180, hold ? 250 : 60_000),
    consumerLanes: { inbound: true, outbound: true, outboxIntent: false, originReconciliation: false },
  });
  await queue.connect();
  const start = waitForCommand("start");
  await send({ type: "ready", pid: process.pid });
  await deadline(start, "child start");
  const cpu = process.cpuUsage();
  const inbound: Fixture[] = [], outbound: Fixture[] = [];
  async function readInbound() {
    const iterator = queue.consumeInbound()[Symbol.asyncIterator]();
    try {
      for (let i = 0; i < count; i++) {
        const begin = performance.now();
        const item = await iterator.next();
        assert(!item.done, "inbound stopped early");
        if (!hold) await queue.ack("inbound", item.value.messageId);
        inbound.push({ messageId: item.value.messageId, payload: item.value.envelope, elapsedMs: performance.now() - begin });
      }
    } finally { await iterator.return?.(); }
  }
  async function readOutbound() {
    const iterator = queue.consumeOutbound()[Symbol.asyncIterator]();
    try {
      for (let i = 0; i < count; i++) {
        const begin = performance.now();
        const item = await iterator.next();
        assert(!item.done, "outbound stopped early");
        if (!hold) await queue.ack("outbound", item.value.messageId);
        outbound.push({ messageId: item.value.messageId, payload: item.value.job, elapsedMs: performance.now() - begin });
      }
    } finally { await iterator.return?.(); }
  }
  await deadline(Promise.all([readInbound(), readOutbound()]), "child drain");
  const usage = process.cpuUsage(cpu);
  const report = { pid: process.pid, inbound, outbound, cpuMicros: usage.user + usage.system };
  if (hold) {
    // Parent inspects the pending owner before allowing ACK. In the crash case
    // the child is killed instead, so no graceful queue disconnect runs.
    const ack = waitForCommand("ack");
    await send({ type: "read", ...report });
    await deadline(ack, "held entry acknowledgement", 20_000);
    await queue.ack("inbound", inbound[0]!.messageId);
    await queue.ack("outbound", outbound[0]!.messageId);
  }
  await deadline(queue.disconnect(), "child disconnect", 5_000);
  await send({ type: "done", ...report });
  process.removeListener("disconnect", orphaned);
  process.disconnect?.();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  // The parent may intentionally kill a child before its final report.
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
const children = new Set<ChildProcess>();
function worker(stem: string, count: number, hold = false) {
  const child = fork(fileURLToPath(import.meta.url), ["--child", stem, String(count), hold ? "hold" : "drain"], {
    execArgv: process.execArgv,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    serialization: "advanced",
  });
  children.add(child);
  const ready = deferred<number>(), read = deferred<Report>(), done = deferred<Report>();
  const closed = deferred<{ code: number | null; signal: NodeJS.Signals | null }>();
  function fail(error: Error) { ready.reject(error); read.reject(error); done.reject(error); }
  child.on("message", (message: Message) => {
    if (message.pid !== child.pid) return fail(new Error("unexpected worker PID"));
    if (message.type === "ready") ready.resolve(message.pid);
    else if (message.type === "read") read.resolve(message);
    else if (message.type === "done") done.resolve(message);
    else fail(new Error("unexpected worker message"));
  });
  child.once("error", fail);
  child.once("close", (code, signal) => {
    children.delete(child);
    fail(new Error("worker closed: " + code + "/" + signal));
    closed.resolve({ code, signal });
  });
  function command(message: string): Promise<void> {
    return new Promise((resolve, reject) => child.send(message, error => error ? reject(error) : resolve()));
  }
  return { child, ready: ready.promise, read: read.promise, done: done.promise, closed: closed.promise, command };
}

function makeFixtures(count: number) {
  const inbound = Array.from({ length: count }, (_, index): InboundEnvelope => ({
    envelopeId: "env-" + index, method: "POST", path: "/inbox",
    headers: { "content-type": "application/activity+json" },
    body: JSON.stringify({ id: "https://example.invalid/activities/" + index, type: "Create" }),
    remoteIp: "127.0.0.1", receivedAt: 1_000 + index, attempt: 0, notBeforeMs: 0,
    verification: undefined,
  }));
  const outbound = Array.from({ length: count }, (_, index): OutboundJob => ({
    jobId: "job-" + index, activityId: "https://example.invalid/activity/" + index,
    actorUri: "https://example.invalid/alice",
    activity: JSON.stringify({ id: "https://example.invalid/activity/" + index, type: "Create" }),
    targetInbox: "https://remote.invalid/inbox", targetDomain: "remote.invalid",
    attempt: 0, maxAttempts: 3, notBeforeMs: 0, deferCount: 0, lastError: undefined, meta: undefined,
  }));
  return { inbound, outbound };
}
type Expected = { inbound: Map<string, InboundEnvelope>; outbound: Map<string, OutboundJob> };
function verify(reports: Report[], expected: Expected) {
  for (const lane of ["inbound", "outbound"] as const) {
    const seen = new Set<string>();
    for (const report of reports) for (const item of report[lane]) {
      assert(!seen.has(item.messageId), lane + " duplicate Stream ID");
      assert(expected[lane].has(item.messageId) && isDeepStrictEqual(expected[lane].get(item.messageId), item.payload),
        lane + " payload or Stream ID mismatch");
      seen.add(item.messageId);
    }
    assert(seen.size === expected[lane].size, lane + " incomplete result");
  }
}
function p95(values: number[]) {
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1] ?? 0;
}

async function parentMain() {
  const admin = createClient({ url: redisUrl });
  admin.on("error", error => console.error("proof broker error", error));
  const keys: string[] = [];
  const prefix = "proof:process:" + randomUUID();
  const watchdog = setTimeout(() => {
    console.error("PROOF FAILED: overall process proof deadline");
    for (const child of children) child.kill("SIGKILL");
    process.exit(1);
  }, 120_000);
  async function admit(stem: string, count: number) {
    const cfg = config(stem, count, 60_000);
    keys.push(...Object.entries(cfg).filter(([k]) => k.endsWith("StreamKey")).map(([,v]) => String(v)));
    const queue = new RedisStreamsQueue({
      ...cfg,
      consumerLanes: { inbound: false, outbound: false, outboxIntent: false, originReconciliation: false },
    });
    try {
      await queue.connect();
      const payload = makeFixtures(count);
      for (const envelope of payload.inbound) await queue.enqueueInbound(envelope);
      const outIds = await queue.enqueueOutboundBatch(payload.outbound);
      const inIds = (await admin.xRange(cfg.inboundStreamKey, "-", "+")).map(entry => entry.id);
      assert(inIds.length === count && outIds.length === count, "fixture admission incomplete");
      return { cfg, expected: {
        inbound: new Map(inIds.map((id,i) => [id, payload.inbound[i]!])),
        outbound: new Map(outIds.map((id,i) => [id, payload.outbound[i]!])),
      } };
    } finally { await queue.disconnect(); }
  }
  async function empty(cfg: ReturnType<typeof config>) {
    for (const stream of [cfg.inboundStreamKey, cfg.outboundStreamKey]) {
      assert(await admin.xLen(stream) === 0, "remaining Stream entry");
      assert(Number((await admin.xPending(stream, cfg.consumerGroup)).pending) === 0, "remaining pending entry");
      assert((await admin.xInfoGroups(stream)).length === 1, "competing groups");
    }
  }
  async function pendingOwners(cfg: ReturnType<typeof config>, expected: Expected) {
    const owners: string[] = [];
    for (const [lane, stream] of [["inbound", cfg.inboundStreamKey], ["outbound", cfg.outboundStreamKey]] as const) {
      const pending = await admin.xPendingRange(stream, cfg.consumerGroup, "-", "+", 2);
      assert(await admin.xLen(stream) === 1 && pending.length === 1, "missing held entry");
      assert(expected[lane].has(pending[0]!.id), "wrong pending Stream ID");
      owners.push(pending[0]!.consumer);
    }
    assert(owners[0] === owners[1] && !!owners[0], "unexpected pending consumer ownership");
    return owners[0]!;
  }
  let evidence: unknown;
  try {
    await admin.connect();
    const samples = [];
    for (const [sample, replicas] of [1, 3, 3, 1].entries()) {
      const stem = prefix + ":drain-" + sample;
      const count = 180;
      const { cfg, expected } = await admit(stem, count);
      const startup = performance.now();
      const workers = Array.from({ length: replicas }, () => worker(stem, count / replicas));
      const pids = await deadline(Promise.all(workers.map(w => w.ready)), "worker readiness");
      assert(new Set(pids).size === replicas && !pids.includes(process.pid), "workers not independent processes");
      const startupMs = performance.now() - startup;
      const start = performance.now();
      await Promise.all(workers.map(w => w.command("start")));
      const reports = await deadline(Promise.all(workers.map(w => w.done)), "worker results");
      const elapsedMs = performance.now() - start;
      const exits = await deadline(Promise.all(workers.map(w => w.closed)), "worker exits", 5_000);
      assert(exits.every(e => e.code === 0 && e.signal === null), "worker failed to exit cleanly");
      verify(reports, expected);
      await empty(cfg);
      samples.push({ sample, replicas, completed: count * 2, startupMs, elapsedMs,
        jobsPerSecond: count * 2 * 1000 / elapsedMs,
        workerCpuMicros: reports.reduce((sum, r) => sum + r.cpuMicros, 0),
        inboundReadAckP95Ms: p95(reports.flatMap(r => r.inbound.map(x => x.elapsedMs))),
        outboundReadAckP95Ms: p95(reports.flatMap(r => r.outbound.map(x => x.elapsedMs))),
      });
    }
    const stem = prefix + ":crash";
    const { cfg, expected } = await admit(stem, 1);
    const former = worker(stem, 1, true);
    const formerPid = await deadline(former.ready, "departed worker ready");
    await former.command("start");
    const first = await deadline(former.read, "departed worker reads");
    verify([first], expected);
    const owner = await pendingOwners(cfg, expected);
    assert(former.child.kill("SIGKILL"), "failed to terminate fixture worker");
    const stopped = await deadline(former.closed, "crashed worker exited", 5_000);
    assert(stopped.signal === "SIGKILL" && stopped.code === null, "worker was not abruptly terminated");
    assert(await pendingOwners(cfg, expected) === owner, "crash changed pending ownership");
    // The former PID is confirmed dead. Even so, retirement must refuse
    // while its original pending entries remain recoverable.
    for (const stream of [cfg.inboundStreamKey, cfg.outboundStreamKey]) {
      assert(await retireConfirmedStoppedConsumer(admin, stream, cfg.consumerGroup, owner) === "pending-preserved",
        "retirement failed to protect a pending entry");
    }
    assert(await pendingOwners(cfg, expected) === owner, "retirement changed pending ownership");
    const replacement = worker(stem, 1, true);
    const newPid = await deadline(replacement.ready, "replacement ready");
    assert(newPid !== formerPid && newPid !== process.pid, "replacement is not independent");
    const begin = performance.now();
    await replacement.command("start");
    verify([await deadline(replacement.read, "replacement recovery")], expected);
    const recoveredMs = performance.now() - begin;
    const replacementOwner = await pendingOwners(cfg, expected);
    assert(replacementOwner !== owner, "pending work was not reclaimed by replacement");
    for (const stream of [cfg.inboundStreamKey, cfg.outboundStreamKey]) {
      assert(await retireConfirmedStoppedConsumer(admin, stream, cfg.consumerGroup, owner) === "empty-or-absent",
        "empty retired consumer was not eligible for removal");
      const consumers = await admin.xInfoConsumers(stream, cfg.consumerGroup);
      assert(!consumers.some(c => c.name === owner), "retired consumer metadata remains");
      assert(consumers.some(c => c.name === replacementOwner), "replacement consumer disappeared");
    }
    assert(await pendingOwners(cfg, expected) === replacementOwner, "retirement affected replacement pending work");
    await replacement.command("ack");
    verify([await deadline(replacement.done, "replacement acknowledgement")], expected);
    const closed = await deadline(replacement.closed, "replacement exited", 5_000);
    assert(closed.code === 0 && closed.signal === null, "replacement did not exit cleanly");
    await empty(cfg);
    for (const stream of [cfg.inboundStreamKey, cfg.outboundStreamKey]) {
      assert(await retireConfirmedStoppedConsumer(admin, stream, cfg.consumerGroup, owner) === "empty-or-absent",
        "repeated retirement was not idempotent");
      assert(await retireConfirmedStoppedConsumer(admin, stream, cfg.consumerGroup, replacementOwner) === "empty-or-absent",
        "stopped replacement consumer was not eligible for retirement");
      assert((await admin.xInfoConsumers(stream, cfg.consumerGroup)).length === 0,
        "retired fixture consumer registrations remain");
    }
    await empty(cfg);
    evidence = { ok: true, samples, crashRecovery: {
      abruptExit: true, inboundAndOutbound: true, fullPayloadAndStreamIdVerified: true,
      distinctConsumerOwner: true, pendingPreserved: true, acknowledgedAndDeleted: true, recoveredMs,
      retirementRefusedWhilePending: true, retiredMetadataRemovedAfterReclaim: true,
      replacementPendingPreserved: true, repeatedRetirementIdempotent: true,
    }, scope: "independent Node processes; admission-only producer and inbound/outbound-only consumers; pre-admitted synthetic queue fixtures; drain elapsed includes IPC and disconnect; excludes process startup and real federation handlers" };
  } finally {
    for (const child of children) child.kill("SIGKILL");
    // Wait for killed children before deleting their fixture data.
    const remaining = [...children];
    if (remaining.length) await deadline(Promise.all(remaining.map(child => new Promise<void>(resolve => child.once("close", () => resolve())))), "child cleanup", 5_000);
    if (admin.isOpen) {
      try { if (keys.length) await admin.del(keys); } finally { await admin.quit(); }
    }
    clearTimeout(watchdog);
  }
  const output = process.env["PROCESS_RECOVERY_PROOF_OUTPUT"];
  if (output) await writeFile(output, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
}

try {
  if (process.argv[2] === "--child") {
    await childMain(process.argv[3]!, Number(process.argv[4]), process.argv[5] === "hold");
  } else {
    await parentMain();
  }
} catch (error) {
  console.error(error);
  // Disposable CI only. Fail promptly if an operation or cleanup could hang.
  for (const child of children) child.kill("SIGKILL");
  process.exit(1);
}
