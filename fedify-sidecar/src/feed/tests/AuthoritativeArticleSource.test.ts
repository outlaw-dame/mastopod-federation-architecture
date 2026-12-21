import { describe, expect, it, vi } from "vitest";
import { AuthoritativeArticleSource } from "../AuthoritativeArticleSource.js";
import type { PublicContentDocument } from "../../search/models/PublicContentDocument.js";
import type { RemoteFetchRequest, RemoteFetchResult } from "../../remote-fetch/RemoteFetchService.js";
import type { AtRecordFetchResult } from "../../at-adapter/ingress/AtThreadBackfill.js";

const ID = "https://writer.example/articles/one";
const AUTHOR = "https://writer.example/actors/one";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const URI = `at://${DID}/site.standard.document/article`;
const SITE = `at://${DID}/site.standard.publication/site`;
const REV = "3mrevtest";
const CID = "bafyreifixedtestcid";
const DATE = "2026-12-14T00:00:00Z";
const BASE: PublicContentDocument = {
  stableDocId: "candidate", protocolPresence: ["ap"], sourceKind: "remote", ap: { objectUri: ID },
  author: { apUri: AUTHOR }, contentKind: "article", text: "search preview", createdAt: DATE,
  indexedAt: DATE, hasMedia: false, mediaCount: 0, isDeleted: false,
};
const AT: PublicContentDocument = {
  ...BASE, ap: undefined, protocolPresence: ["at"], at: { uri: URI, did: DID, cid: CID }, author: { did: DID },
};
const apArticle = {
  id: ID, attributedTo: AUTHOR, type: "Article", to: [PUBLIC], content: "<p>Full article</p>",
  name: "Article", sensitive: true, summary: "Warning", published: DATE, searchableBy: [PUBLIC],
};
const actor = { id: AUTHOR, type: "Person", indexable: true };
const atArticle = {
  $type: "site.standard.document", title: "Full article", site: SITE, publishedAt: DATE,
  textContent: "complete text", content: { $type: "example.blog.body", blocks: [{ plaintext: "complete body" }] },
};
const publication = { $type: "site.standard.publication", url: "https://writer.example", preferences: { showInDiscover: true } };

function apOk(url: string, body: unknown, cached = false): RemoteFetchResult {
  return { ok: true, status: 200, contentType: "application/activity+json", body, finalUrl: url, cached };
}
function found(record: Record<string, unknown>, cid = CID, rev = REV): AtRecordFetchResult {
  return { status: "found", record, cid, rev };
}
function fixture() {
  const fetchAp = vi.fn(async (request: RemoteFetchRequest): Promise<RemoteFetchResult> =>
    apOk(request.url, request.url === ID ? apArticle : actor));
  const fetchAt = vi.fn(async (_did: string, collection: string, _key: string): Promise<AtRecordFetchResult> =>
    collection === "site.standard.document" ? found(atArticle)
      : collection === "site.standard.publication" ? found(publication)
      : found({ $type: "app.bsky.actor.profile" }));
  const authorize = vi.fn(async (_candidate: PublicContentDocument, _viewer: string | undefined) => true);
  const reader = new AuthoritativeArticleSource({ fetchAp, fetchAt, authorize });
  return { reader, fetchAp, fetchAt, authorize };
}

describe("authoritative shared article source", () => {
  it("reads an entire AP article from its current origin rather than the search preview", async () => {
    const { reader, fetchAp, authorize } = fixture();
    const complete = "<p>" + "Long body ".repeat(10_000) + "</p>";
    fetchAp.mockResolvedValueOnce(apOk(ID, { ...apArticle, content: complete }));
    const result = await reader.read(BASE, "viewer");
    expect(result).toMatchObject({ status: "found", protocol: "ap", nativeId: ID, bodyAvailability: "native",
      record: { content: complete }, sourceSafety: { sensitive: true, contentWarning: "Warning" } });
    expect(fetchAp.mock.calls.map(([request]) => request)).toEqual([{ url: ID, bypassCache: true }, { url: AUTHOR, bypassCache: true }]);
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it("never reads arbitrary aliases, bridge stand-ins or local resources through the remote source path", async () => {
    const { reader, fetchAp, fetchAt } = fixture();
    for (const candidate of [{ ...BASE, bridge: { standIn: true } }, { ...BASE, sourceKind: "local" as const },
      { ...BASE, protocolPresence: ["ap", "at"] as Array<"ap" | "at"> },
      { ...BASE, author: { apUri: "https://other.example/users/one" } }]) {
      expect((await reader.read(candidate)).status).toBe("unsupported");
    }
    expect(fetchAp).not.toHaveBeenCalled();
    expect(fetchAt).not.toHaveBeenCalled();
  });

  it("fails closed for stale cached objects, mismatched authors and nonpublic revisions", async () => {
    const { reader, fetchAp } = fixture();
    fetchAp.mockResolvedValueOnce(apOk(ID, apArticle, true));
    expect(await reader.read(BASE)).toEqual({ status: "unavailable" });
    fetchAp.mockResolvedValueOnce(apOk(ID, { ...apArticle, attributedTo: "https://writer.example/actors/two" }));
    expect(await reader.read(BASE)).toEqual({ status: "not_allowed" });
    fetchAp.mockResolvedValueOnce(apOk(ID, { ...apArticle, to: [AUTHOR], cc: [PUBLIC] }));
    expect(await reader.read(BASE)).toEqual({ status: "not_allowed" });
    fetchAp.mockResolvedValueOnce(apOk(ID, { ...apArticle, searchableBy: undefined }))
      .mockResolvedValueOnce(apOk(AUTHOR, { ...actor, indexable: false }));
    expect(await reader.read(BASE)).toEqual({ status: "not_allowed" });
    fetchAp.mockResolvedValueOnce(apOk(ID, apArticle)).mockResolvedValueOnce(apOk(AUTHOR, { ...actor, summary: "#NoIndex" }));
    expect(await reader.read(BASE)).toEqual({ status: "not_allowed" });
    // The article's own searchableBy goes before its author's indexable (FEP-268d).
    fetchAp.mockResolvedValueOnce(apOk(ID, apArticle)).mockResolvedValueOnce(apOk(AUTHOR, { ...actor, indexable: false }));
    expect((await reader.read(BASE)).status).toBe("found");
  });

  it("does not release a source if authorization changes during the read", async () => {
    const { reader, authorize } = fixture();
    authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await reader.read(BASE, "viewer")).toEqual({ status: "not_allowed" });
  });

  it("preserves the native Standard.site body and its matching CID without using a preview", async () => {
    const { reader, fetchAt } = fixture();
    expect(await reader.read(AT)).toMatchObject({ status: "found", protocol: "at", nativeId: URI,
      revision: CID, bodyAvailability: "native", record: atArticle });
    expect(fetchAt.mock.calls).toEqual([[DID, "site.standard.document", "article"],
      [DID, "app.bsky.actor.profile", "self"], [DID, "site.standard.publication", "site"]]);
  });

  it("rejects an index CID that is no longer current and does not mix repository snapshots", async () => {
    const { reader, fetchAt } = fixture();
    fetchAt.mockResolvedValueOnce(found(atArticle, "new-cid"));
    expect(await reader.read(AT)).toEqual({ status: "stale" });
    fetchAt.mockResolvedValueOnce(found(atArticle)).mockResolvedValueOnce(found({}, CID, "other-revision"));
    expect(await reader.read(AT)).toEqual({ status: "unavailable" });
    fetchAt.mockResolvedValueOnce(found(atArticle)).mockResolvedValueOnce({ status: "absent", rev: "" });
    expect(await reader.read(AT)).toEqual({ status: "unavailable" });
  });

  it("refuses current profile opt-out, publication opt-out and foreign publication authority", async () => {
    const { reader, fetchAt } = fixture();
    const labels = { values: [{ val: "!no-unauthenticated" }] };
    fetchAt.mockResolvedValueOnce(found(atArticle)).mockResolvedValueOnce(found({ labels }));
    expect(await reader.read(AT)).toEqual({ status: "not_allowed" });
    fetchAt.mockResolvedValueOnce(found(atArticle)).mockResolvedValueOnce(found({}))
      .mockResolvedValueOnce(found({ ...publication, preferences: { showInDiscover: false } }));
    expect(await reader.read(AT)).toEqual({ status: "not_allowed" });
    fetchAt.mockResolvedValueOnce(found({ ...atArticle, site: "at://did:plc:zzzzzzzzzzzzzzzzzzzzzzzz/site.standard.publication/site" }));
    expect(await reader.read(AT)).toEqual({ status: "not_allowed" });
  });

  it("distinguishes metadata-only and plaintext-only records instead of claiming rich body completeness", async () => {
    const { reader, fetchAt } = fixture();
    fetchAt.mockResolvedValueOnce(found({ ...atArticle, content: undefined }));
    expect(await reader.read(AT)).toMatchObject({ status: "found", bodyAvailability: "plaintext" });
    fetchAt.mockResolvedValueOnce(found({ ...atArticle, content: undefined, textContent: undefined }));
    expect(await reader.read(AT)).toMatchObject({ status: "found", bodyAvailability: "external-only" });
  });

  it("does not start unbounded reads or return a truncated oversized source", async () => {
    const { fetchAp, fetchAt, authorize } = fixture();
    let release!: (result: RemoteFetchResult) => void;
    fetchAp.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const reader = new AuthoritativeArticleSource({ fetchAp, fetchAt, authorize, maxConcurrentReads: 1, maxSourceBytes: 1024 });
    const pending = reader.read(BASE);
    await vi.waitFor(() => expect(fetchAp).toHaveBeenCalledTimes(1));
    expect(await reader.read(BASE)).toEqual({ status: "unavailable" });
    release(apOk(ID, { ...apArticle, content: "x".repeat(2000) }));
    expect(await pending).toEqual({ status: "unavailable" });
    expect(await reader.read(BASE)).toMatchObject({ status: "found" });
  });
});
