import { describe, expect, it } from "vitest";
import { ConsumerPollProgress, renderConsumerPollProgressMetrics } from "./consumer-poll-progress.js";

const enabled = { inbound: true, outbound: false, outboxIntent: true, originReconciliation: false };
function fixture(timeout = 5_000) {
  let time = 0;
  const monitor = new ConsumerPollProgress(enabled, timeout, () => time);
  return { monitor, advance: (ms: number) => { time += ms; } };
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}

describe("local queue poll progress", () => {
  it("distinguishes empty healthy reads from a blocked broker poll and in-handler time", async () => {
    const { monitor, advance } = fixture();
    monitor.markLaunching("inbound");
    expect(monitor.snapshot().inbound.phase).toBe("starting");
    const gate = deferred<null>();
    const read = monitor.observe("inbound", "read", () => gate.promise);
    advance(29_999);
    expect(monitor.snapshot().inbound.stalledPoll).toBe(false);
    advance(1);
    expect(monitor.snapshot().inbound.stalledPoll).toBe(true);
    gate.resolve(null);
    expect(await read).toBeNull();
    expect(monitor.snapshot().inbound).toMatchObject({ phase: "between-polls", stalledPoll: false, lastSuccessfulPollAgeMs: 0 });
    advance(31_000);
    expect(monitor.snapshot().inbound).toMatchObject({ longBetweenPolls: true, stalledPoll: false, lastSuccessfulPollAgeMs: 31_000 });
    expect(monitor.snapshot().outbound.phase).toBe("disabled");
  });

  it("retains broker failures, recovers with a successful poll and never includes exception text", async () => {
    const { monitor, advance } = fixture();
    const error = new Error("fixture private payload");
    await expect(monitor.observe("outboxIntent", "claim", async () => { throw error; })).rejects.toBe(error);
    expect(monitor.snapshot().outboxIntent).toMatchObject({ phase: "poll-error", failedPolls: 1, lastSuccessfulPollAgeMs: null });
    advance(10);
    await monitor.observe("outboxIntent", "claim", async () => []);
    const snap = monitor.snapshot();
    expect(snap.outboxIntent).toMatchObject({ phase: "between-polls", failedPolls: 1, lastSuccessfulPollAgeMs: 0 });
    expect(JSON.stringify(snap)).not.toContain(error.message);
    const metrics = renderConsumerPollProgressMetrics(snap).join("\n");
    expect(metrics).toContain('fedify_queue_consumer_failed_polls{lane="outboxIntent"} 1');
    expect(metrics).not.toContain(error.message);
    expect(metrics).not.toContain('last_successful_poll_age_seconds{lane="outbound"}');
  });

  it("does not call a long configured blocking read stalled prematurely", async () => {
    const { monitor, advance } = fixture(60_000);
    const gate = deferred<null>();
    const read = monitor.observe("inbound", "read", () => gate.promise);
    advance(179_999);
    expect(monitor.snapshot().inbound.stalledPoll).toBe(false);
    advance(1);
    expect(monitor.snapshot().inbound.stalledPoll).toBe(true);
    gate.resolve(null);
    await read;
  });

  it("does not classify an explicitly indefinite read as a bounded timeout", async () => {
    const { monitor, advance } = fixture(0);
    const gate = deferred<null>();
    const read = monitor.observe("inbound", "read", () => gate.promise);
    advance(600_000);
    expect(monitor.snapshot().inbound.stalledPoll).toBe(false);
    gate.resolve(null);
    await read;
  });

  it("ignores old poll settlements after disconnect/reconnect or worker stop", async () => {
    const { monitor } = fixture();
    const first = deferred<null>();
    const read = monitor.observe("inbound", "read", () => first.promise);
    monitor.reset("stopped");
    monitor.reset("not-started");
    monitor.markLaunching("inbound");
    first.resolve(null);
    await read;
    expect(monitor.snapshot().inbound).toMatchObject({ phase: "starting", lastSuccessfulPollAgeMs: null });
    const second = deferred<null>();
    const claim = monitor.observe("inbound", "claim", () => second.promise);
    monitor.markStopped("inbound");
    second.resolve(null);
    await claim;
    expect(monitor.snapshot().inbound.phase).toBe("stopped");
  });
});
