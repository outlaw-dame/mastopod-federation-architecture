import { describe, expect, it, vi } from "vitest";
import { AtIngressToMemory, forMemory, ownPostsForMemory, resolveMemoryAtWebhookConfig } from "../ingress/AtIngressToMemory.js";
import { AtIngressWebhookForwarder } from "../ingress/AtIngressWebhookForwarder.js";

const SECRET = "s".repeat(32);
const commit = (n: number, collection = "app.bsky.feed.post", operation = "create") => ({
  seq: n, did: "did:plc:ada", eventType: "#commit", verifiedAt: "2026-12-23T12:00:00Z", source: "wss://relay.example",
  commit: { rev: "1", operation, collection, rkey: `3k${n}`, cid: "c", record: { text: "hi" }, signatureValid: true },
});
const message = (event: unknown, offset: number) => ({ offset: String(offset), value: Buffer.from(typeof event === "string" ? event : JSON.stringify(event)) });

function setup(answers: { success: boolean; statusCode?: number }[] = []) {
  const forwardBatch = vi.fn(async (_events: unknown[]) => [{ endpointId: "memory", retries: 0, ...(answers.shift() ?? { success: true, statusCode: 200 }) }]);
  const onDelivered = vi.fn();
  const memory = new AtIngressToMemory({ brokers: [], clientId: "t", groupId: "g", topic: "at.ingress.v1", url: "", secret: "", forwarder: { forwardBatch }, onDelivered }, { info: () => undefined, warn: () => undefined });
  const resolved: string[] = [];
  const handle = (events: unknown[]) => memory.handle({
    batch: { messages: events.map(message) } as any, resolveOffset: (offset) => { resolved.push(offset); },
    heartbeat: async () => undefined, isRunning: () => true, isStale: () => false, commitOffsetsIfNecessary: async () => undefined,
  });
  return { handle, forwardBatch, resolved, onDelivered };
}

describe("ATProto posts for Memory", () => {
  it("sends posts, deletions and account states, and nothing else", async () => {
    const { handle, forwardBatch, resolved } = setup();
    const account = { ...commit(5), eventType: "#account", commit: undefined, account: { active: false } };
    await handle([commit(1), commit(2, "app.bsky.feed.like"), "not json", commit(3), commit(4, "app.bsky.feed.post", "delete"), account]);
    expect(forwardBatch.mock.calls.map(([events]) => events.map((event: any) => event.seq))).toEqual([[1, 3, 4, 5]]);
    expect(resolved).toEqual(["5"]);
    expect(forMemory(null)).toBeNull();
  });

  it("sends what our own accounts write in ATProto apps, and not the records made for the Pod's posts", () => {
    const op = { action: "create", collection: "app.bsky.feed.post", rkey: "3k1", cid: "c", record: { text: "hi" } };
    const own = { did: "did:plc:ada", rev: "2", emittedAt: "2026-12-25T07:00:00Z", ops: [
      op,
      { ...op, rkey: "3k2", bridge: { canonicalIntentId: "x" } },
      { ...op, collection: "app.bsky.feed.like" },
      { ...op, rkey: "3k3", action: "delete", record: undefined },
      { ...op, rkey: "3k4", record: null },
      { ...op, collection: "social.coves.community.comment", rkey: "3k5", record: { content: "same" } },
      { ...op, collection: "social.coves.feed.vote", rkey: "3k6" },
    ] };
    const events = ownPostsForMemory(Buffer.from(JSON.stringify(own)));
    expect(events.map(({ did, commit }) => [did, commit!.operation, commit!.rkey, commit!.record])).toEqual([
      ["did:plc:ada", "create", "3k1", { text: "hi" }], ["did:plc:ada", "delete", "3k3", null],
      ["did:plc:ada", "create", "3k5", { content: "same" }],
    ]);
    expect(events[0]).toMatchObject({ eventType: "#commit", verifiedAt: own.emittedAt, commit: { rev: "2", cid: "c" } });
    for (const bad of [null, Buffer.from("no"), Buffer.from("null"), Buffer.from("{}")]) expect(ownPostsForMemory(bad)).toEqual([]);
  });

  it("keeps its place while Memory can't be reached, and moves past what Memory can't take", async () => {
    const many = Array.from({ length: 120 }, (_, n) => commit(n));
    const down = setup([{ success: true }, { success: false, statusCode: 503 }]);
    await expect(down.handle(many)).rejects.toThrow("did not take");
    expect(down.resolved).toEqual(["49"]);
    const refused = setup([{ success: false, statusCode: 422 }]);
    await refused.handle(many);
    expect(refused.resolved).toEqual(["49", "99", "119"]);
    expect(refused.onDelivered.mock.calls).toEqual([["refused", 50], ["delivered", 50], ["delivered", 20]]);
  });

  it("goes to the server the fediverse posts go to, unless told otherwise", () => {
    const base = { MEMORY_AP_WEBHOOK_URL: "http://memory-api.railway.internal:8794/ap/webhook/ingress", AP_BRIDGE_SECRET: SECRET };
    const url = "http://memory-api.railway.internal:8794/at/webhook/ingress";
    expect(resolveMemoryAtWebhookConfig(base)).toEqual({ enabled: true, url, secret: SECRET });
    expect(resolveMemoryAtWebhookConfig({ ...base, MEMORY_AT_WEBHOOK_URL: "off" }).enabled).toBe(false);
    expect(resolveMemoryAtWebhookConfig({ ...base, MEMORY_AT_WEBHOOK_URL: "https://m.example/at" })).toMatchObject({ url: "https://m.example/at" });
    expect(resolveMemoryAtWebhookConfig({ ...base, AP_BRIDGE_SECRET: "short" }).enabled).toBe(false);
    expect(resolveMemoryAtWebhookConfig({ AP_BRIDGE_SECRET: SECRET })).toEqual({ enabled: false, reason: null });
    const forwarder = new AtIngressWebhookForwarder();
    expect(() => forwarder.registerEndpoint({ id: "m", url, secret: SECRET })).not.toThrow();
    expect(() => forwarder.registerEndpoint({ id: "m", url: "http://memory.example/at", secret: SECRET })).toThrow();
  });
});
