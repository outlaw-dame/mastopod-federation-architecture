/**
 * Copies of one inbound activity on their way to several local inboxes reach ActivityPods in one
 * request, and each delivery still gets its own result.
 */
import { describe, it, expect, vi } from "vitest";
import {
  InboundForwardBatcher,
  forwardResultFromStatus,
  inboundForwardGroupKey,
  type InboundForwardPayload,
  type InboundForwardResult,
} from "../inbound-forward-batcher.js";

const ACTOR = "https://remote.example/users/carol";
const inbox = (name: string) => `http://pods.local/${name}/inbox`;
const payload = (id = "https://remote.example/activities/1", content = "hi"): InboundForwardPayload => ({
  activity: { id, type: "Create", actor: ACTOR, object: { type: "Note", content } },
  verifiedActorUri: ACTOR,
  receivedAt: 1,
  remoteIp: "203.0.113.10",
  benchmark: false,
});

function setup(options: { windowMs?: number; maxBatch?: number; batch?: "ok" | "unsupported" | "throws" } = {}) {
  const single = vi.fn(async (_target: string, _p: InboundForwardPayload): Promise<InboundForwardResult> => ({
    success: true,
  }));
  const batch = vi.fn(async (targets: string[], _p: InboundForwardPayload) => {
    if (options.batch === "unsupported") return null;
    if (options.batch === "throws") throw new Error("ActivityPods returned 503");
    return new Map<string, InboundForwardResult>(
      targets.map((t) => [t, t.includes("gone") ? forwardResultFromStatus(410, "gone") : { success: true }]),
    );
  });
  const onBatchUnsupported = vi.fn();
  const batcher = new InboundForwardBatcher({
    windowMs: options.windowMs ?? 20,
    maxBatch: options.maxBatch ?? 200,
    sendSingle: single,
    sendBatch: batch,
    onBatchUnsupported,
  });
  return { batcher, single, batch, onBatchUnsupported };
}

describe("InboundForwardBatcher", () => {
  it("sends copies of one activity forwarded together as one request and answers each delivery", async () => {
    const { batcher, single, batch } = setup();
    const results = await Promise.all(
      ["bob", "alice", "gone"].map((name) => batcher.forward(inbox(name), payload())),
    );
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0]?.[0]).toEqual([inbox("bob"), inbox("alice"), inbox("gone")]);
    expect(single).not.toHaveBeenCalled();
    expect(results[0]).toEqual({ success: true });
    expect(results[1]).toEqual({ success: true });
    expect(results[2]).toMatchObject({ success: false, permanent: true });
  });

  it("sends a lone copy in the single-inbox form", async () => {
    const { batcher, single, batch } = setup();
    await expect(batcher.forward(inbox("bob"), payload())).resolves.toEqual({ success: true });
    expect(single).toHaveBeenCalledWith(inbox("bob"), expect.objectContaining({ verifiedActorUri: ACTOR }));
    expect(batch).not.toHaveBeenCalled();
  });

  it("never groups different activities or different bodies of one id", async () => {
    const { batcher, single, batch } = setup();
    await Promise.all([
      batcher.forward(inbox("bob"), payload("https://remote.example/activities/1")),
      batcher.forward(inbox("alice"), payload("https://remote.example/activities/2")),
      batcher.forward(inbox("dan"), payload("https://remote.example/activities/1", "edited")),
    ]);
    expect(batch).not.toHaveBeenCalled();
    expect(single).toHaveBeenCalledTimes(3);
  });

  it("sends a full group at once instead of waiting for the window", async () => {
    const { batcher, batch } = setup({ windowMs: 60_000, maxBatch: 2 });
    await Promise.all([batcher.forward(inbox("bob"), payload()), batcher.forward(inbox("alice"), payload())]);
    expect(batch).toHaveBeenCalledTimes(1);
  });

  it("falls back to one request per inbox when ActivityPods does not take batches, and stops trying", async () => {
    const { batcher, single, batch, onBatchUnsupported } = setup({ batch: "unsupported" });
    const results = await Promise.all(["bob", "alice"].map((n) => batcher.forward(inbox(n), payload())));
    expect(results).toEqual([{ success: true }, { success: true }]);
    expect(single).toHaveBeenCalledTimes(2);
    expect(onBatchUnsupported).toHaveBeenCalledTimes(1);
    expect(batcher.enabled).toBe(false);
    await Promise.all(["dan", "erin"].map((n) => batcher.forward(inbox(n), payload())));
    expect(batch).toHaveBeenCalledTimes(1);
    expect(single).toHaveBeenCalledTimes(4);
  });

  it("a transient failure of the whole request is a transient failure of each delivery in it", async () => {
    const { batcher } = setup({ batch: "throws" });
    const results = await Promise.all(["bob", "alice"].map((n) => batcher.forward(inbox(n), payload())));
    for (const result of results) expect(result).toMatchObject({ success: false, permanent: false });
  });

  it("forwards every copy alone when the window is 0", async () => {
    const { batcher, single, batch } = setup({ windowMs: 0 });
    await Promise.all(["bob", "alice"].map((n) => batcher.forward(inbox(n), payload())));
    expect(batch).not.toHaveBeenCalled();
    expect(single).toHaveBeenCalledTimes(2);
  });

  it("a repeated inbox in one group is sent once and both deliveries get its result", async () => {
    const { batcher, batch } = setup();
    const results = await Promise.all([
      batcher.forward(inbox("bob"), payload()),
      batcher.forward(inbox("bob"), payload()),
      batcher.forward(inbox("alice"), payload()),
    ]);
    expect(batch.mock.calls[0]?.[0]).toEqual([inbox("bob"), inbox("alice")]);
    expect(results).toEqual([{ success: true }, { success: true }, { success: true }]);
  });

  it("maps per-inbox statuses like a single forward: 2xx ok, 4xx permanent except 429, 5xx transient", () => {
    expect(forwardResultFromStatus(202)).toEqual({ success: true });
    expect(forwardResultFromStatus(404, "x")).toMatchObject({ success: false, permanent: true });
    expect(forwardResultFromStatus(429)).toMatchObject({ success: false, permanent: false });
    expect(forwardResultFromStatus(500)).toMatchObject({ success: false, permanent: false });
  });

  it("groups only activities with an id", () => {
    expect(inboundForwardGroupKey({ ...payload(), activity: { type: "Create" } })).toBeNull();
    expect(inboundForwardGroupKey(payload())).toBe(inboundForwardGroupKey(payload()));
  });
});
