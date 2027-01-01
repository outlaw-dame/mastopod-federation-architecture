import { describe, expect, it, vi } from "vitest";
import { parseApInteractionPolicy } from "../activitypub/translators/shared.js";
import { AtprotoWriteGatewayPort } from "../adapters/AtprotoWriteGatewayPort.js";
import { BskyThreadgateTranslator } from "../atproto/translators/BskyThreadgateTranslator.js";
import { buildApInteractionPolicy } from "../projectors/activitypub/post-shared.js";
import { buildThreadgateRecord } from "../projectors/atproto/post-shared.js";
import { ProtocolBridgeRuntime } from "../runtime/ProtocolBridgeRuntime.js";

const ALICE = "https://example.com/users/alice";
const BOB = "https://remote.example/users/bob";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const rules = (...names: string[]) => names.map((name) => ({ $type: `app.bsky.feed.threadgate#${name}` }));
const reading = (canReply: unknown) =>
  parseApInteractionPolicy({ interactionPolicy: { canReply, canQuote: { automaticApproval: PUBLIC } } }, ALICE)?.canReply ??
  "everyone";

describe("who may reply, read from ActivityPub", () => {
  it.each([
    [undefined, "everyone"],
    [{}, "everyone"],
    [{ automaticApproval: [] }, "everyone"],
    [{ automaticApproval: [ALICE, "as:Public"] }, "everyone"],
    [{ automaticApproval: [ALICE] }, "nobody"],
    [{ manualApproval: [PUBLIC] }, "nobody"],
    [{ automaticApproval: [ALICE, BOB] }, "mentioned"],
    [{ automaticApproval: [ALICE, BOB, `${ALICE}/followers`] }, "followers"],
    [{ automaticApproval: [ALICE, `${ALICE}/following`] }, "following"],
  ])("%j is %s", (canReply, expected) => {
    expect(reading(canReply)).toBe(expected);
  });

  it("survives a round trip, with the mentioned people named", () => {
    for (const canReply of ["followers", "following", "mentioned", "nobody"] as const) {
      const sent = buildApInteractionPolicy({ canReply, canQuote: "nobody" }, ALICE, canReply === "nobody" ? [] : [BOB]);
      expect(parseApInteractionPolicy({ interactionPolicy: sent }, ALICE)).toEqual({ canReply, canQuote: "nobody" });
    }
  });
});

describe("who may reply, on Bluesky", () => {
  it.each([
    ["followers", rules("followerRule", "mentionRule")],
    ["following", rules("followingRule", "mentionRule")],
    ["mentioned", rules("mentionRule")],
    ["nobody", []],
  ] as const)("%s", (canReply, allow) => {
    expect(buildThreadgateRecord({ canReply, canQuote: "everyone" }, "at://did:plc:a/app.bsky.feed.post/1", "2027-01-01T00:00:00Z")?.["allow"]).toEqual(allow);
  });

  it.each([
    [undefined, "everyone"],
    [rules("followerRule"), "followers"],
    [rules("followingRule", "mentionRule"), "following"],
    [[{ $type: "app.bsky.feed.threadgate#listRule", list: "at://did:plc:a/app.bsky.graph.list/1" }], "mentioned"],
    [[], "nobody"],
  ])("reads %j as %s", async (allow, expected) => {
    const intent = await new BskyThreadgateTranslator().translate(
      {
        repoDid: "did:plc:a",
        rkey: "1",
        operation: "create",
        record: { $type: "app.bsky.feed.threadgate", post: "at://did:plc:a/app.bsky.feed.post/1", ...(allow ? { allow } : {}) },
      },
      { resolveActorRef: async (ref: unknown) => ref, resolveObjectRef: async (ref: unknown) => ref } as never,
    );
    expect((intent as { canReply?: string } | null)?.canReply).toBe(expected);
  });
});

describe("writing and hearing back the limits", () => {
  it("writes the post, then its gates as they are, under the post's key", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const record = (name: string) => vi.fn(async (input: Record<string, unknown>) => void calls.push([name, input]));
    const port = new AtprotoWriteGatewayPort(
      { createRecord: record("create"), putRecord: record("put"), deleteRecord: record("delete") } as never,
      {
        resolveByIdentifier: async () => ({
          canonicalAccountId: "acct:alice",
          did: "did:plc:alice",
          handle: "alice.example.com",
          atprotoManaged: true,
          atprotoSource: "local",
        }),
      } as never,
    );
    const rkey = "3kreplyaaaaaa";
    const gate = { $type: "app.bsky.feed.threadgate", post: `at://did:plc:alice/app.bsky.feed.post/${rkey}`, allow: [], createdAt: "2027-01-01T00:00:00Z" };
    const metadata = { canonicalIntentId: "intent" } as never;
    await port.apply([
      { kind: "createRecord", collection: "app.bsky.feed.post", repoDid: "did:plc:alice", rkey, record: { $type: "app.bsky.feed.post", text: "hi" }, metadata },
      { kind: "createRecord", collection: "app.bsky.feed.threadgate", repoDid: "did:plc:alice", rkey, record: gate, metadata },
      { kind: "deleteRecord", collection: "app.bsky.feed.postgate", repoDid: "did:plc:alice", rkey, metadata },
    ]);
    expect(calls.map(([name, input]) => [name, input["collection"], input["rkey"]])).toEqual([
      ["create", "app.bsky.feed.post", rkey],
      ["put", "app.bsky.feed.threadgate", rkey],
      ["delete", "app.bsky.feed.postgate", rkey],
    ]);
    expect(calls[1]![1]["record"]).toEqual(gate);
  });

  it("does not send our own gates back to the fediverse as an edit without words", async () => {
    const process = vi.fn();
    const op = (collection: string) => ({ action: "create", collection, rkey: "3kreplyaaaaaa", canonicalRefId: "x", did: "did:plc:alice" });
    const event = (collection: string) => ({ did: "did:plc:alice", rev: "1", emittedAt: "2027-01-01T00:00:00Z", canonicalAccountId: "a", ops: [op(collection)] });
    const runtime = new ProtocolBridgeRuntime({
      config: { brokers: ["localhost:9092"], clientId: "t", consumerGroupId: "t", enableAtToAp: true, enableApToAt: false },
      translationContext: {},
      atToApWorker: { process },
    } as never);
    await runtime.handleAtCommitEvent(event("app.bsky.feed.threadgate"));
    expect(process).not.toHaveBeenCalled();
    await runtime.handleAtCommitEvent(event("app.bsky.feed.post"));
    expect(process).toHaveBeenCalledTimes(1);
  });
});
