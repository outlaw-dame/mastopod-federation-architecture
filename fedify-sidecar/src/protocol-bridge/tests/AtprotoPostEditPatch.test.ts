import { describe, expect, it, vi } from "vitest";
import { AtprotoWriteGatewayPort } from "../adapters/AtprotoWriteGatewayPort.js";
import { DefaultAtWritePolicyGate, isAtPostEditingEnabled } from "../../at-adapter/writes/DefaultAtWritePolicyGate.js";

const accountResolver = {
  resolveByIdentifier: vi.fn().mockResolvedValue({
    canonicalAccountId: "acct:alice",
    did: "did:plc:alice",
    handle: "alice.example.com",
    webId: "https://example.com/alice/profile/card#me",
    status: "active",
    atprotoManaged: true,
    atprotoSource: "local",
    atprotoPdsUrl: "https://pds.example.com",
  }),
};

const BLOB_A = { $type: "blob", ref: { $link: "bafkreiaaaa" }, mimeType: "image/jpeg", size: 1000 };
const BLOB_B = { $type: "blob", ref: { $link: "bafkreibbbb" }, mimeType: "image/jpeg", size: 2000 };

const STORED = {
  $type: "app.bsky.feed.post",
  text: "Original text",
  createdAt: "2026-12-01T10:00:00.000Z",
  langs: ["en"],
  reply: {
    root: { uri: "at://did:plc:bob/app.bsky.feed.post/root1", cid: "bafyroot" },
    parent: { uri: "at://did:plc:bob/app.bsky.feed.post/parent1", cid: "bafyparent" },
  },
  tags: ["kept"],
  labels: { $type: "com.atproto.label.defs#selfLabels", values: [{ val: "nudity" }] },
  embed: {
    $type: "app.bsky.embed.images",
    images: [
      { alt: "old alt one", image: BLOB_A, aspectRatio: { width: 4, height: 3 } },
      { alt: "old alt two", image: BLOB_B },
    ],
  },
};

function setup(stored: Record<string, unknown> | null, options: { readFails?: boolean } = {}) {
  const writeGateway = { createRecord: vi.fn(), putRecord: vi.fn().mockResolvedValue({}), deleteRecord: vi.fn() };
  const attachmentMediaResolver = { resolveAttachmentBlob: vi.fn().mockResolvedValue(BLOB_B) };
  const recordReader = {
    getRecord: vi.fn(async () => {
      if (options.readFails) throw new Error("shard down");
      return stored
        ? {
            did: "did:plc:alice",
            collection: "app.bsky.feed.post",
            rkey: "post12345",
            uri: "at://did:plc:alice/app.bsky.feed.post/post12345",
            cid: "bafystoredcid",
            value: stored,
            indexedAt: "2026-12-01T10:00:00.000Z",
          }
        : null;
    }),
  };
  const logger = { warn: vi.fn() };
  const port = new AtprotoWriteGatewayPort(writeGateway as never, accountResolver as never, {
    attachmentMediaResolver,
    recordReader,
    logger,
  });
  return { port, writeGateway, attachmentMediaResolver, recordReader, logger };
}

function editCommand(record: Record<string, unknown>, hints: Array<Record<string, unknown>> = []) {
  return {
    kind: "updateRecord" as const,
    collection: "app.bsky.feed.post",
    repoDid: "did:plc:alice",
    rkey: "post12345",
    record,
    attachmentMediaHints: hints as never,
  };
}

const TWO_IMAGE_HINTS = [
  { attachmentId: "a1", mediaType: "image/jpeg", url: "https://cdn.example.com/1.jpg", alt: "new alt one" },
  { attachmentId: "a2", mediaType: "image/jpeg", url: "https://cdn.example.com/2.jpg", alt: "new alt two" },
];

describe("ATProto post edit patch", () => {
  it("changes only the text, languages, facets and alt text, and keeps what ATProto locks", async () => {
    const { port, writeGateway, attachmentMediaResolver } = setup(STORED);
    const facets = [{ index: { byteStart: 0, byteEnd: 6 }, features: [{ $type: "app.bsky.richtext.facet#tag", tag: "edited" }] }];

    await port.apply([
      editCommand(
        {
          $type: "app.bsky.feed.post",
          text: "#edited text",
          createdAt: "2026-12-18T16:00:00.000Z",
          langs: ["fr"],
          facets,
          reply: { root: { uri: "at://x/app.bsky.feed.post/wrong", cid: "c" }, parent: { uri: "at://x/app.bsky.feed.post/wrong", cid: "c" } },
        },
        TWO_IMAGE_HINTS,
      ),
    ]);

    expect(writeGateway.putRecord).toHaveBeenCalledTimes(1);
    const input = writeGateway.putRecord.mock.calls[0]![0];
    expect(input.swapRecord).toBe("bafystoredcid");
    expect(input.record).toMatchObject({
      $type: "app.bsky.feed.post",
      text: "#edited text",
      langs: ["fr"],
      facets,
      createdAt: STORED.createdAt,
      reply: STORED.reply,
      tags: ["kept"],
      labels: STORED.labels,
    });
    expect(input.record.embed).toEqual({
      $type: "app.bsky.embed.images",
      images: [
        { alt: "new alt one", image: BLOB_A, aspectRatio: { width: 4, height: 3 } },
        { alt: "new alt two", image: BLOB_B },
      ],
    });
    // The kept media is not uploaded again.
    expect(attachmentMediaResolver.resolveAttachmentBlob).not.toHaveBeenCalled();
  });

  it("changes the content warning copy together with the text", async () => {
    const { port, writeGateway } = setup({ ...STORED, text: "CW: old\n\nOriginal text", activitypodsContentWarning: "old" });
    await port.apply([editCommand({ $type: "app.bsky.feed.post", text: "CW: new\n\nEdited", activitypodsContentWarning: "new" })]);
    expect(writeGateway.putRecord.mock.calls[0]![0].record).toMatchObject({ text: "CW: new\n\nEdited", activitypodsContentWarning: "new" });
    await port.apply([editCommand({ $type: "app.bsky.feed.post", text: "No warning now" })]);
    expect(writeGateway.putRecord.mock.calls[1]![0].record.activitypodsContentWarning).toBeUndefined();
  });

  it("keeps the stored self-labels and adds new ones, since an edit may not remove a label", async () => {
    const { port, writeGateway } = setup(STORED);
    await port.apply([
      editCommand(
        {
          $type: "app.bsky.feed.post",
          text: "Original text",
          createdAt: STORED.createdAt,
          labels: { $type: "com.atproto.label.defs#selfLabels", values: [{ val: "graphic-media" }] },
        },
        TWO_IMAGE_HINTS,
      ),
    ]);
    const record = writeGateway.putRecord.mock.calls[0]![0].record;
    expect(record.labels.values).toEqual([{ val: "nudity" }, { val: "graphic-media" }]);
  });

  function labelsEdit(vals: string[]) {
    return editCommand(
      {
        $type: "app.bsky.feed.post",
        text: "Original text",
        createdAt: STORED.createdAt,
        labels: { $type: "com.atproto.label.defs#selfLabels", values: vals.map((val) => ({ val })) },
      },
      TWO_IMAGE_HINTS,
    );
  }
  function storedWithLabels(vals: string[]) {
    return { ...STORED, labels: { $type: "com.atproto.label.defs#selfLabels", values: vals.map((val) => ({ val })) } };
  }
  const custom = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}-${i}`);

  it("keeps the merged self-labels within the lexicon's 10, the edit's own labels before stored custom ones", async () => {
    const { port, writeGateway } = setup(storedWithLabels(custom("stored", 8)));
    await port.apply([labelsEdit(custom("new", 5))]);
    const values = writeGateway.putRecord.mock.calls[0]![0].record.labels.values.map((v: { val: string }) => v.val);
    expect(values).toEqual([...custom("new", 5), ...custom("stored", 5)]);
  });

  it("keeps a new safety label when the stored post already has 10 custom labels", async () => {
    const { port, writeGateway } = setup(storedWithLabels(custom("stored", 10)));
    await port.apply([labelsEdit(["porn"])]);
    const values = writeGateway.putRecord.mock.calls[0]![0].record.labels.values.map((v: { val: string }) => v.val);
    expect(values).toHaveLength(10);
    expect(values[0]).toBe("porn");
    expect(values.slice(1)).toEqual(custom("stored", 9));
  });

  it("keeps stored safety labels ahead of stored and requested custom labels", async () => {
    const { port, writeGateway } = setup(storedWithLabels(["nudity", ...custom("stored", 9)]));
    await port.apply([labelsEdit(["graphic-media", ...custom("new", 3)])]);
    const values = writeGateway.putRecord.mock.calls[0]![0].record.labels.values.map((v: { val: string }) => v.val);
    expect(values).toEqual(["nudity", "graphic-media", ...custom("new", 3), ...custom("stored", 5)]);
  });

  it("refuses an edit whose own labels cannot fit beside the safety labels, writing nothing", async () => {
    const { port, writeGateway } = setup(storedWithLabels(["porn", "sexual"]));
    await expect(port.apply([labelsEdit(custom("new", 9))])).rejects.toMatchObject({
      name: "ProtocolBridgeAdapterError",
      code: "AT_BRIDGE_SELF_LABELS_TOO_MANY",
    });
    expect(writeGateway.putRecord).not.toHaveBeenCalled();
  });

  it("accepts exactly 10 when the safety labels and the edit's own labels fill every slot", async () => {
    const { port, writeGateway } = setup(storedWithLabels(["porn", ...custom("stored", 4)]));
    await port.apply([labelsEdit(["sexual", ...custom("new", 8)])]);
    const values = writeGateway.putRecord.mock.calls[0]![0].record.labels.values.map((v: { val: string }) => v.val);
    expect(values).toEqual(["porn", "sexual", ...custom("new", 8)]);
  });

  it("keeps a stored !no-unauthenticated restriction when an edit adds a safety label to a full post", async () => {
    // Stored last, where a cut of stored custom labels would have dropped it.
    const { port, writeGateway } = setup(storedWithLabels([...custom("stored", 9), "!no-unauthenticated"]));
    await port.apply([labelsEdit(["porn"])]);
    const values = writeGateway.putRecord.mock.calls[0]![0].record.labels.values.map((v: { val: string }) => v.val);
    expect(values).toHaveLength(10);
    expect(values.slice(0, 2)).toEqual(["!no-unauthenticated", "porn"]);
    expect(values.slice(2)).toEqual(custom("stored", 8));
  });

  it("keeps a requested !no-unauthenticated restriction ahead of stored custom labels", async () => {
    const { port, writeGateway } = setup(storedWithLabels(custom("stored", 10)));
    await port.apply([labelsEdit(["!no-unauthenticated", "new-0"])]);
    const values = writeGateway.putRecord.mock.calls[0]![0].record.labels.values.map((v: { val: string }) => v.val);
    expect(values).toEqual(["!no-unauthenticated", "new-0", ...custom("stored", 8)]);
  });

  it("refuses an edit that cannot fit its labels beside the safety labels and the stored restriction", async () => {
    const { port, writeGateway } = setup(storedWithLabels(["!no-unauthenticated", "porn"]));
    await expect(port.apply([labelsEdit(["sexual", ...custom("new", 8)])])).rejects.toMatchObject({
      name: "ProtocolBridgeAdapterError",
      code: "AT_BRIDGE_SELF_LABELS_TOO_MANY",
    });
    expect(writeGateway.putRecord).not.toHaveBeenCalled();
  });

  it("keeps a stored link card, thumbnail included, when the edit keeps the same link", async () => {
    const stored = {
      $type: "app.bsky.feed.post",
      text: "Read this",
      createdAt: "2026-12-01T10:00:00.000Z",
      embed: {
        $type: "app.bsky.embed.external",
        external: { uri: "https://example.com/a", title: "A", description: "", thumb: BLOB_A },
      },
    };
    const { port, writeGateway } = setup(stored);
    await port.apply([
      editCommand({
        $type: "app.bsky.feed.post",
        text: "Read this, fixed",
        createdAt: "2026-12-18T16:00:00.000Z",
        embed: { $type: "app.bsky.embed.external", external: { uri: "https://example.com/a", title: "A2", description: "" } },
      }),
    ]);
    const record = writeGateway.putRecord.mock.calls[0]![0].record;
    expect(record.text).toBe("Read this, fixed");
    expect(record.createdAt).toBe(stored.createdAt);
    expect(record.embed).toEqual(stored.embed);
  });

  it("rebuilds the embed when the edit really changes the media, and still keeps createdAt and reply", async () => {
    const { port, writeGateway, attachmentMediaResolver, logger } = setup(STORED);
    await port.apply([
      editCommand(
        { $type: "app.bsky.feed.post", text: "One photo now", createdAt: "2026-12-18T16:00:00.000Z" },
        [TWO_IMAGE_HINTS[0]!],
      ),
    ]);
    const record = writeGateway.putRecord.mock.calls[0]![0].record;
    expect(attachmentMediaResolver.resolveAttachmentBlob).toHaveBeenCalledTimes(1);
    expect(record.embed.images).toHaveLength(1);
    expect(record.createdAt).toBe(STORED.createdAt);
    expect(record.reply).toEqual(STORED.reply);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Bluesky's app keeps the earlier version"), expect.anything());
  });

  it("drops the stored embed when the edit removes all media", async () => {
    const { port, writeGateway } = setup(STORED);
    await port.apply([
      editCommand({ $type: "app.bsky.feed.post", text: "No photos", createdAt: "2026-12-18T16:00:00.000Z" }),
    ]);
    const record = writeGateway.putRecord.mock.calls[0]![0].record;
    expect(record.embed).toBeUndefined();
    expect(record.createdAt).toBe(STORED.createdAt);
  });

  it("rebuilds the whole record when there is no stored record or it cannot be read", async () => {
    for (const variant of [setup(null), setup(STORED, { readFails: true })]) {
      await variant.port.apply([
        editCommand({ $type: "app.bsky.feed.post", text: "Rebuilt", createdAt: "2026-12-01T10:00:00.000Z" }),
      ]);
      const input = variant.writeGateway.putRecord.mock.calls[0]![0];
      expect(input.record).toMatchObject({ text: "Rebuilt", createdAt: "2026-12-01T10:00:00.000Z" });
      expect(input.swapRecord).toBeUndefined();
    }
  });

  it("does not read or patch records outside app.bsky.feed.post", async () => {
    const { port, writeGateway, recordReader } = setup(STORED);
    await port.apply([
      {
        kind: "updateRecord",
        collection: "site.standard.document",
        repoDid: "did:plc:alice",
        rkey: "article1",
        record: { $type: "site.standard.document", title: "T", text: "Body", publishedAt: "2026-12-01T10:00:00.000Z" },
      },
    ]);
    expect(recordReader.getRecord).not.toHaveBeenCalled();
    expect(writeGateway.putRecord.mock.calls[0]![0].record).toMatchObject({ title: "T", text: "Body" });
  });
});

describe("post editing on the canonical write path", () => {
  it("is on by default and can be turned off with AT_POST_EDITING=false", () => {
    expect(isAtPostEditingEnabled({})).toBe(true);
    expect(isAtPostEditingEnabled({ AT_POST_EDITING: "true" })).toBe(true);
    expect(isAtPostEditingEnabled({ AT_POST_EDITING: "false" })).toBe(false);
    expect(isAtPostEditingEnabled({ AT_POST_EDITING: " FALSE " })).toBe(false);
  });

  it("accepts a putRecord on a post by default", async () => {
    const identityRepo = {
      getByCanonicalAccountId: vi.fn().mockResolvedValue({
        canonicalAccountId: "acct:alice",
        atprotoDid: "did:plc:alice",
        atprotoHandle: "alice.example.com",
        status: "active",
      }),
    };
    const gate = new DefaultAtWritePolicyGate(identityRepo as never, {} as never, { blockEnforcementEnabled: () => false });
    const decision = await gate.evaluate(
      {
        canonicalAccountId: "acct:alice",
        mutationType: "post_create",
        payload: { _atRepo: "did:plc:alice", _collection: "app.bsky.feed.post", _rkey: "post12345", _operation: "update" },
      } as never,
      { canonicalAccountId: "acct:alice", did: "did:plc:alice", handle: "alice.example.com", scope: "full" } as never,
    );
    expect(decision).toEqual({ decision: "ACCEPT" });
  });
});
