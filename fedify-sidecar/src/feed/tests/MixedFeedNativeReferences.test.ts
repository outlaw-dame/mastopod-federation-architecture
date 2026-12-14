import { describe, expect, it, vi } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { FeedRegistry } from "../FeedRegistry.js";
import { DefaultPodFeedService } from "../PodFeedService.js";
import { DefaultPodHydrationService } from "../PodHydrationService.js";
import { SearchFeedProvider } from "../SearchFeedProvider.js";
import { SearchHydrator } from "../SearchHydrator.js";
import { OpenSearchDocumentStore } from "../OpenSearchDocumentStore.js";
import { QdrantDocumentStore } from "../QdrantDocumentStore.js";
import { createNativeAtFeedProjection, type NativePostEvidence } from "../NativeAtFeedProjection.js";
import type { FeedDefinition } from "../contracts.js";
import type { PublicContentDocument } from "../../search/models/PublicContentDocument.js";
import type { SearchDocumentStore } from "../SearchDocumentStore.js";
import { randomBytes } from "node:crypto";

const did = "did:plc:abcdefghijklmnopqrstuvwx";
const otherDid = "did:plc:zyxwvutsrqponmlkjihgfedc";
const native = (key: string) => `at://${did}/app.bsky.feed.post/${key}`;
const ap = (key: string) => `https://remote.example/posts/${key}`;
const def: FeedDefinition = {
  id: "paper-mixed", kind: "custom", visibility: "public", providerId: "existing",
  sourcePolicy: { includeStream1: false, includeStream2: false, includeCanonical: false, includeFirehose: false, includeUnified: true },
  rankingPolicy: { mode: "chronological" }, hydrationShape: "card",
  realtimeCapable: false, supportsSse: false, supportsWebSocket: false, experimental: false,
};

function document(stableDocId: string, fields: Partial<PublicContentDocument>): PublicContentDocument {
  return {
    stableDocId, protocolPresence: [], sourceKind: "remote", author: { did },
    text: stableDocId, createdAt: "2026-12-12T00:00:00Z", indexedAt: "2026-12-12T00:00:00Z",
    hasMedia: false, mediaCount: 0, isDeleted: false, ...fields,
  };
}
const docs = [
  document("ap", { protocolPresence: ["ap"], ap: { objectUri: ap("one") } }),
  document("at", { protocolPresence: ["at"], at: { uri: native("one"), did } }),
  document("paired", { protocolPresence: ["ap", "at"], canonicalContentId: ap("paired"), ap: { objectUri: ap("paired") }, at: { uri: native("paired"), did } }),
  document("mismatch", { protocolPresence: ["at"], at: { uri: native("mismatch"), did: otherDid } }),
  document("alias-only", { protocolPresence: ["ap"], ap: { objectUri: ap("alias") }, at: { uri: native("alias"), did } }),
  document("deleted", { protocolPresence: ["at"], at: { uri: native("deleted"), did }, isDeleted: true }),
];

function fixture(records = docs) {
  const store: SearchDocumentStore = {
    fetchByStableIds: vi.fn(async () => new Map(records.map(doc => [doc.stableDocId, doc]))),
    fetchByIdentifiers: vi.fn(async () => records),
  };
  const candidate = { getCandidates: vi.fn(async () => ({
    candidates: ["ap", "at", "paired", "paired", "mismatch", "alias-only", "deleted", "article"].map(stableDocId => ({ stableDocId, score: 1, bucket: "trending" })),
  })) };
  const registry = new FeedRegistry([def]);
  const provider = new SearchFeedProvider(store, candidate);
  const service = new DefaultPodFeedService(registry, new Map([["existing", provider]]), { maxAttempts: 1 });
  const hydrator = new DefaultPodHydrationService(new Map([["default", new SearchHydrator(store)]]), { maxAttempts: 1 });
  return { store, service, registry, hydrator };
}

describe("mixed Paper feed native identifiers", () => {
  it("retains AP-only, native AT-only and one paired item without manufacturing AT references", async () => {
    const { service, hydrator, store } = fixture();
    const page = await service.getFeed({ feedId: def.id, limit: 10 });
    expect(page.items.map(item => item.stableId)).toEqual(["ap", "at", "paired", "alias-only"]);
    expect(page.items[1]).toMatchObject({ canonicalUri: native("one"), atUri: native("one") });
    expect(page.items[2]).toMatchObject({ canonicalUri: ap("paired"), activityPubObjectId: ap("paired"), atUri: native("paired") });
    expect(page.items[0]?.atUri).toBeUndefined();
    expect(page.items[3]?.atUri).toBeUndefined();
    const hydrated = await hydrator.hydrate({ shape: "card", items: page.items });
    expect(hydrated.items.map(item => item.id)).toEqual([ap("one"), native("one"), ap("paired"), ap("alias")]);
    expect(hydrated.items[1]?.atUri).toBe(native("one"));
    expect(hydrated.items[2]?.atUri).toBe(native("paired"));
    expect(store.fetchByIdentifiers).toHaveBeenCalledWith(expect.objectContaining({ atUris: new Set([native("one"), native("paired")]) }));
  });

  it("supports exact AT-only lookup and refuses conflicting and ambiguous native references", async () => {
    const { hydrator } = fixture();
    const result = await hydrator.hydrate({ shape: "card", items: [
      { atUri: native("one") },
      { stableId: "ap", atUri: native("paired") },
      { atUri: native("deleted") },
    ] });
    expect(result.items.map(item => item.id)).toEqual([native("one")]);
    expect(result.omitted).toEqual([
      { id: "ap", reason: "invalid_request" },
      { id: native("deleted"), reason: "not_found" },
    ]);
    const ambiguous = fixture([...docs, document("duplicate", { protocolPresence: ["at"], at: { uri: native("one"), did } })]);
    expect((await ambiguous.hydrator.hydrate({ shape: "card", items: [{ atUri: native("one") }] })).omitted)
      .toEqual([{ id: native("one"), reason: "invalid_request" }]);
  });

  it("projects explicit native references from the existing ranked page only after independent evidence", async () => {
    const { service, registry } = fixture();
    const serviceDid = "did:web:feeds.example";
    const generator = `at://${did}/app.bsky.feed.generator/paper`;
    const cid = CID.createV1(0x71, await sha256.digest(Buffer.from("fixture"))).toString();
    const readPosts = vi.fn(async (uris: readonly string[]) => uris.map(uri => ({
      uri, cid, current: true, state: "public",
    }) as NativePostEvidence));
    const projection = createNativeAtFeedProjection({
      serviceDid, service, registry, cursorKey: randomBytes(32),
      readRegistration: async () => ({ uri: generator, cid, serviceDid, feedId: def.id, generation: "g1" }),
      readPosts,
    });
    const result = await projection.project({ feed: generator, limit: 10 }, new AbortController().signal);
    expect(result.feed).toEqual([{ post: native("one") }, { post: native("paired") }]);
    expect(readPosts).toHaveBeenCalledWith([native("one"), native("paired")], expect.anything());
  });

  it("uses the actual native indexed field for both document backends", async () => {
    const lookup = { stableIds: new Set<string>(), canonicalUris: new Set<string>(), activityPubObjectIds: new Set<string>(), atUris: new Set([native("one")]) };
    const search = vi.fn(async () => ({ body: { hits: { hits: [] } } }));
    await new OpenSearchDocumentStore({ search }).fetchByIdentifiers(lookup);
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ body: expect.objectContaining({
      query: expect.objectContaining({ bool: expect.objectContaining({ should: [{ terms: { "at.uri": [native("one")] } }] }) }),
    }) }));
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ result: { points: [] } }) }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await new QdrantDocumentStore({ baseUrl: "http://qdrant.test", collectionName: "public-content-v1", requestTimeoutMs: 1000 }).fetchByIdentifiers(lookup);
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/points/scroll"), expect.objectContaining({
        body: JSON.stringify({
          filter: { must: [{ key: "isDeleted", match: { value: false } }], should: [{ key: "at.uri", match: { any: [native("one")] } }] },
          limit: 100, with_payload: true, with_vector: false,
        }),
      }));
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("mixed feed article identity and completeness", () => {
  it("keeps Standard.site documents distinct from native Bluesky posts", async () => {
    const articleUri = `at://${did}/site.standard.document/article`;
    const { service, hydrator } = fixture([...docs, document("article", {
      contentKind: "article", protocolPresence: ["at"], at: { uri: articleUri, did },
      title: "Article title", summary: "Standfirst", url: "https://writer.example/article",
      text: "Indexed body", sourceSafety: { sensitive: null, contentWarning: null, selfLabels: ["sexual"] },
    })]);
    const page = await service.getFeed({ feedId: def.id, limit: 10 });
    const article = page.items.find(item => item.stableId === "article");
    expect(article).toMatchObject({ canonicalUri: articleUri, atDocumentUri: articleUri });
    expect(article?.atUri).toBeUndefined();
    const result = await hydrator.hydrate({ shape: "card", items: [article!] });
    expect(result.items[0]).toMatchObject({ id: articleUri, atDocumentUri: articleUri, type: "Article",
      title: "Article title", contentCompleteness: "preview", content: { text: "Indexed body", summary: "Standfirst" },
      sourceSafety: { sensitive: null, contentWarning: null, selfLabels: ["sexual"] } });
    const full = await hydrator.hydrate({ shape: "full", items: [article!] });
    expect(full).toEqual({ items: [], omitted: [{ id: "article", reason: "full_content_unavailable" }] });
    const conflict = await hydrator.hydrate({ shape: "card", items: [{ stableId: "ap", atDocumentUri: articleUri }] });
    expect(conflict.omitted).toEqual([{ id: "ap", reason: "invalid_request" }]);
  });
});

describe("shared hydration reference consistency", () => {
  it("checks every supplied alias without falling back to another object", async () => {
    const { hydrator } = fixture();
    const results = await hydrator.hydrate({ shape: "card", items: [
      { stableId: "ap", canonicalUri: ap("paired") },
      { stableId: "ap", activityPubObjectId: ap("alias") },
      { stableId: "missing", canonicalUri: ap("one") },
      { canonicalUri: ap("one"), activityPubObjectId: ap("paired") },
      { stableId: "ap", canonicalUri: ap("one") },
    ] });
    expect(results.items.map(item => item.id)).toEqual([ap("one")]);
    expect(results.omitted).toEqual([
      { id: "ap", reason: "invalid_request" },
      { id: "ap", reason: "invalid_request" },
      { id: "missing", reason: "invalid_request" },
      { id: ap("one"), reason: "invalid_request" },
    ]);
  });
  it("does not choose an arbitrary document when an AP reference is ambiguous", async () => {
    const { hydrator } = fixture([...docs, document("ambiguous", {
      protocolPresence: ["ap"], ap: { objectUri: ap("one") },
    })]);
    expect(await hydrator.hydrate({ shape: "card", items: [
      { canonicalUri: ap("one") }, { stableId: "ap", activityPubObjectId: ap("one") },
    ] })).toEqual({ items: [], omitted: [
      { id: ap("one"), reason: "invalid_request" }, { id: "ap", reason: "invalid_request" },
    ] });
  });
  it("reports a missing long native identifier without invalidating the entire batch", async () => {
    const uri = "https://remote.example/" + "a".repeat(600);
    const { hydrator } = fixture();
    expect(await hydrator.hydrate({ shape: "card", items: [{ canonicalUri: uri }] }))
      .toEqual({ items: [], omitted: [{ id: uri, reason: "not_found" }] });
  });
});
