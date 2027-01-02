import { describe, expect, it, vi } from "vitest";
import { AtprotoWriteGatewayPort } from "../adapters/AtprotoWriteGatewayPort.js";
import { buildAtReplyRef } from "../projectors/atproto/post-shared.js";

const ROOT = { canonicalObjectId: "https://pods.example/alice/notes/1", atUri: "at://did:plc:alice/app.bsky.feed.post/3kroot", cid: "bafyroot" };

describe("writing a reply to a thread's first post", () => {
  it("creates the record, though the one post is both its parent and its root", async () => {
    const reply = buildAtReplyRef({ inReplyTo: ROOT, replyRoot: ROOT }, []);
    if (reply.kind !== "ref") throw new Error("expected a reply reference");
    const createRecord = vi.fn().mockResolvedValue({});
    const port = new AtprotoWriteGatewayPort(
      { createRecord, putRecord: vi.fn(), deleteRecord: vi.fn() } as never,
      {
        resolveByIdentifier: vi.fn().mockResolvedValue({
          canonicalAccountId: "acct:alice",
          did: "did:plc:alice",
          handle: "alice.example.com",
          webId: "https://pods.example/alice",
          status: "active",
          atprotoManaged: true,
          atprotoSource: "local",
          atprotoPdsUrl: "https://pds.example.com",
        }),
      } as never,
    );

    await port.apply([
      {
        kind: "createRecord",
        collection: "app.bsky.feed.post",
        repoDid: "did:plc:alice",
        rkey: "3kreplyaaaaaa",
        record: { $type: "app.bsky.feed.post", text: "a reply", createdAt: "2026-12-25T00:00:00.000Z", reply: reply.ref },
      },
    ]);

    const strongRef = { uri: ROOT.atUri, cid: ROOT.cid };
    expect(createRecord).toHaveBeenCalledTimes(1);
    expect(createRecord.mock.calls[0]![0].record.reply).toEqual({ root: strongRef, parent: strongRef });
  });
});
