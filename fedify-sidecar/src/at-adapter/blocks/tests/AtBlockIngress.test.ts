/**
 * Blocks arriving from the network: verified firehose commits that create or
 * delete an app.bsky.graph.block naming one of our accounts.
 */
import { describe, expect, it, vi } from "vitest";
import { encode } from "cborg";
import { DefaultAtIngressVerifier } from "../../ingress/AtIngressVerifier.js";
import { DefaultAtFirehoseDecoder } from "../../ingress/AtFirehoseDecoder.js";
import { InMemoryAtIngressEventClassifier } from "../../ingress/AtIngressEventClassifier.js";
import { InMemoryAtIngressAuditPublisher } from "../../ingress/AtIngressAuditPublisher.js";
import { AtBlockRelationService } from "../AtBlockRelationService.js";
import { InMemoryAtBlockRelationStore } from "../AtBlockRelationStore.js";

const MALLORY = "did:plc:mallory";
const ALICE = "did:plc:alice";

function frame(seq: number, action: "create" | "delete", rkey: string): string {
  const header = encode({ t: "#commit", op: 1 });
  const body = encode({
    seq,
    did: MALLORY,
    repo: MALLORY,
    rev: `3k${seq}`,
    ops: [{ action, path: `app.bsky.graph.block/${rkey}`, cid: action === "create" ? "bafyblock" : null }],
  });
  const bytes = new Uint8Array(header.length + body.length);
  bytes.set(header, 0);
  bytes.set(body, header.length);
  return Buffer.from(bytes).toString("base64");
}

function verifierWith(observer: { observeVerifiedCommit: (commit: any) => Promise<void> }, ops: any[]) {
  const eventPublisher = { publish: vi.fn().mockResolvedValue(undefined), publishBatch: vi.fn() };
  const verifier = new DefaultAtIngressVerifier(
    new DefaultAtFirehoseDecoder(),
    new InMemoryAtIngressEventClassifier({ acceptAll: true }),
    new InMemoryAtIngressAuditPublisher(),
    eventPublisher as any,
    { verifyCommit: vi.fn().mockResolvedValue({ isValid: true, ops }) },
    { resolveIdentity: vi.fn() },
    { rebuildRepo: vi.fn() },
    undefined,
    observer,
  );
  return { verifier, eventPublisher };
}

const envelope = (seq: number, action: "create" | "delete", rkey: string) => ({
  seq,
  source: "wss://relay.example",
  receivedAt: "2026-12-04T10:00:00.000Z",
  eventType: "#commit" as const,
  did: MALLORY,
  rawCborBase64: frame(seq, action, rkey),
});

describe("blocks from verified network commits", () => {
  it("records a block of one of our accounts, and forgets it on delete", async () => {
    const notifier = { notify: vi.fn().mockResolvedValue(undefined) };
    const relations = new AtBlockRelationService({
      store: new InMemoryAtBlockRelationStore(),
      identityRepo: {
        getByAtprotoDid: vi.fn(async (did: string) =>
          did === ALICE ? ({ canonicalAccountId: "https://pod.example/alice", atprotoDid: ALICE } as any) : null),
      },
      notifier,
    });
    const observer = {
      observeVerifiedCommit: vi.fn((commit: any) => relations.observe({ ...commit, repoDid: commit.did, source: "network" })),
    };

    const created = verifierWith(observer, [
      {
        action: "create",
        collection: "app.bsky.graph.block",
        rkey: "3kblock",
        cid: "bafyblock",
        record: { $type: "app.bsky.graph.block", subject: ALICE, createdAt: "2026-12-04T09:00:00.000Z" },
      },
    ]);
    expect(await created.verifier.handleRawEvent(envelope(1, "create", "3kblock"))).toBe(true);
    expect(created.eventPublisher.publish).toHaveBeenCalledWith("at.ingress.v1", expect.objectContaining({ did: MALLORY }));
    expect(observer.observeVerifiedCommit).toHaveBeenCalledWith({
      did: MALLORY,
      operation: "create",
      collection: "app.bsky.graph.block",
      rkey: "3kblock",
      record: { $type: "app.bsky.graph.block", subject: ALICE, createdAt: "2026-12-04T09:00:00.000Z" },
    });
    expect(await relations.relationship(ALICE, MALLORY)).toEqual({ blocking: false, blockedBy: true });
    expect(notifier.notify).toHaveBeenCalledWith(expect.objectContaining({ event: "block.created", subjectDid: ALICE }));

    const deleted = verifierWith(observer, [
      { action: "delete", collection: "app.bsky.graph.block", rkey: "3kblock", cid: null, record: null },
    ]);
    expect(await deleted.verifier.handleRawEvent(envelope(2, "delete", "3kblock"))).toBe(true);
    expect(await relations.relationship(ALICE, MALLORY)).toEqual({ blocking: false, blockedBy: false });
    expect(notifier.notify).toHaveBeenLastCalledWith(expect.objectContaining({ event: "block.deleted", subjectDid: ALICE }));
  });

  it("never lets an observer failure stop ingestion", async () => {
    const observer = { observeVerifiedCommit: vi.fn().mockRejectedValue(new Error("boom")) };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { verifier, eventPublisher } = verifierWith(observer, [
      { action: "create", collection: "app.bsky.graph.block", rkey: "3kx", cid: "bafy", record: { subject: ALICE } },
    ]);
    expect(await verifier.handleRawEvent(envelope(3, "create", "3kx"))).toBe(true);
    expect(eventPublisher.publish).toHaveBeenCalledWith("at.ingress.v1", expect.anything());
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
