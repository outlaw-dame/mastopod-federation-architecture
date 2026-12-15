import { describe, expect, it, vi } from "vitest";
import { AuthoritativeArticleSource } from "../AuthoritativeArticleSource.js";
import { SearchHydrator } from "../SearchHydrator.js";
import { DefaultPodHydrationService } from "../PodHydrationService.js";
import { FeedMediaLinker } from "../FeedMediaLinker.js";
import { HydrationResultSchema, HydratedArticleBodySchema } from "../contracts.js";
import { buildStructuredArticleBody } from "../StructuredArticleBody.js";
import type { AuthoritativeArticleResult } from "../AuthoritativeArticleSource.js";
import type { PublicContentDocument } from "../../search/models/PublicContentDocument.js";
import type { SearchDocumentStore } from "../SearchDocumentStore.js";
import type { RemoteFetchRequest, RemoteFetchResult } from "../../remote-fetch/RemoteFetchService.js";
import type { AtRecordFetchResult } from "../../at-adapter/ingress/AtThreadBackfill.js";

const ID = "https://writer.example/articles/one";
const AUTHOR = "https://writer.example/actors/one";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const URI = `at://${DID}/site.standard.document/article`;
const SITE = `at://${DID}/site.standard.publication/site`;
const CID = "bafyreifixedtestcid";
const REV = "3mrevtest";
const COVER = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const INLINE = "bafkreidivzimqfqtoqxkrpge6bjyhlvxqs3rhe73owtmdulaxr5do5in7u";
const DATE = "2026-12-14T00:00:00Z";
const AP: PublicContentDocument = {
  stableDocId: "ap-article", protocolPresence: ["ap"], sourceKind: "remote",
  ap: { objectUri: ID }, author: { apUri: AUTHOR }, contentKind: "article", title: "Old title",
  text: "INDEXED PREVIEW", summary: "Old summary", createdAt: DATE, indexedAt: DATE,
  hasMedia: true, mediaCount: 1, mediaItems: [{ url: "https://old.example/stale.png" }],
  sourceSafety: { sensitive: false, contentWarning: null, selfLabels: null }, isDeleted: false,
};
const AT: PublicContentDocument = {
  ...AP, stableDocId: "at-article", protocolPresence: ["at"], ap: undefined,
  at: { uri: URI, did: DID, cid: CID }, author: { did: DID },
};
const apArticle = {
  id: ID, attributedTo: AUTHOR, type: "Article", to: [PUBLIC], name: "Current title",
  content: "<p>Full article</p>", summary: "Current warning", sensitive: true,
  searchableBy: [PUBLIC], published: DATE,
};
const actor = { id: AUTHOR, type: "Person", indexable: true };
const atArticle = {
  $type: "site.standard.document", title: "Native title", site: SITE, publishedAt: DATE,
  description: "Standfirst", labels: { $type: "com.atproto.label.defs#selfLabels", values: [{ val: "sexual" }] },
  textContent: "complete text",
};
const publication = { $type: "site.standard.publication", url: "https://writer.example", preferences: { showInDiscover: true } };
const blob = (cid: string) => ({ $type: "blob", ref: { $link: cid }, mimeType: "image/jpeg", size: 10 });
const leaflet = (...blocks: Array<Record<string, unknown>>) => ({
  $type: "pub.leaflet.content",
  pages: [{ $type: "pub.leaflet.pages.linearDocument", blocks: blocks.map(block => ({ block })) }],
});
const apOk = (url: string, body: unknown): RemoteFetchResult => ({
  ok: true, status: 200, contentType: "application/activity+json", body, finalUrl: url, cached: false,
});
const found = (record: Record<string, unknown>, cid = CID): AtRecordFetchResult => ({ status: "found", record, cid, rev: REV });

function fixture(options: { ap?: Record<string, unknown>; at?: Record<string, unknown>; missingInline?: boolean } = {}) {
  const authorize = vi.fn(async (_candidate: PublicContentDocument, _viewer: string | undefined) => true);
  const fetchAp = vi.fn(async (request: RemoteFetchRequest): Promise<RemoteFetchResult> =>
    apOk(request.url, request.url === ID ? options.ap ?? apArticle : actor));
  const fetchAt = vi.fn(async (_did: string, collection: string, _key: string): Promise<AtRecordFetchResult> =>
    collection === "site.standard.document" ? found(options.at ?? atArticle)
      : collection === "site.standard.publication" ? found(publication)
      : found({ $type: "app.bsky.actor.profile" }));
  const reader = new AuthoritativeArticleSource({ fetchAp, fetchAt, authorize });
  const requested: string[] = [];
  const fetchMedia = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const batch = JSON.parse(String(init?.body)) as { items: Array<{ url: string; account?: string }> };
    requested.push(...batch.items.map(item => item.url));
    const items = batch.items.filter(item => !options.missingInline || !item.url.includes(INLINE))
      .map((item, i) => ({ ...item, link: `https://media.example/media/proxy/signed-${i}` }));
    return new Response(JSON.stringify({ items }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const mediaLinker = new FeedMediaLinker({
    localOrigins: ["https://cdn.example"], pipelineBaseUrl: "http://pipeline:8090", pipelineToken: "fixture",
    resolvePdsEndpoint: async () => "https://pds.writer.example", fetchImpl: fetchMedia as unknown as typeof fetch,
  });
  const store: SearchDocumentStore = {
    fetchByStableIds: vi.fn(async () => new Map([[AP.stableDocId, AP], [AT.stableDocId, AT]])),
    fetchByIdentifiers: vi.fn(async () => [AP, AT]),
  };
  const hydrator = new DefaultPodHydrationService(new Map([["default", new SearchHydrator(store, mediaLinker, reader)]]));
  const full = (stableId = AP.stableDocId) => hydrator.hydrate({ viewerId: "viewer", shape: "full", items: [{ stableId }] });
  return { full, reader, fetchAp, fetchAt, authorize, fetchMedia, requested, hydrator, store };
}

describe("shared full article hydration", () => {
  it("returns a complete long AP body, semantic nodes, links, warnings and mediated inline/attached media", async () => {
    const longText = "Long paragraph with Unicode 世界. ".repeat(2000);
    const { full, requested, authorize } = fixture({ ap: {
      ...apArticle, content: `<h2>Heading</h2><p>${longText}<strong>Strong</strong> <a href="/related">Read more</a></p><figure><img src="/inline.jpg" alt="Image"><figcaption>Caption</figcaption></figure>`,
      attachment: [{ type: "Video", mediaType: "video/mp4", url: "https://writer.example/attached.mp4" }],
    } });
    const result = HydrationResultSchema.parse(await full());
    expect(result.omitted).toBeUndefined();
    const item = result.items[0]!;
    expect(item).toMatchObject({ id: ID, title: "Current title", contentCompleteness: "full",
      sourceSafety: { sensitive: true, contentWarning: "Current warning" }, mediaAvailability: "available" });
    expect(item.content).toBeUndefined();
    expect(item.media).toBeUndefined();
    expect(item.articleBody).toMatchObject({ format: "activitypub-html", attachmentMediaIndices: [1],
      nodes: [
        { kind: "element", tag: "h2", children: [{ kind: "text", text: "Heading" }] },
        { kind: "element", tag: "p", children: [
          { kind: "text", text: longText },
          { kind: "element", tag: "strong", children: [{ kind: "text", text: "Strong" }] },
          { kind: "text", text: " " },
          { kind: "link", href: "https://writer.example/related", children: [{ kind: "text", text: "Read more" }] },
        ] },
        { kind: "element", tag: "figure", children: [
          { kind: "media", index: 0 },
          { kind: "element", tag: "figcaption", children: [{ kind: "text", text: "Caption" }] },
        ] },
      ],
      mediaSlots: [{ url: "https://media.example/media/proxy/signed-0", alt: "Image" },
        { url: "https://media.example/media/proxy/signed-1", mimeType: "video/mp4" }],
    });
    expect(longText.length).toBeGreaterThan(32_768);
    expect(requested).toEqual(["https://writer.example/inline.jpg", "https://writer.example/attached.mp4"]);
    expect(JSON.stringify(item)).not.toContain("INDEXED PREVIEW");
    expect(JSON.stringify(item)).not.toContain("https://writer.example/inline.jpg");
    expect(authorize).toHaveBeenCalledTimes(3);
  });

  it("retains native AT article identity, full text and unavailable media slots without shifting the cover", async () => {
    const { full, requested } = fixture({ missingInline: true, at: {
      ...atArticle,
      content: leaflet(
        { $type: "pub.leaflet.blocks.header", level: 3, plaintext: "Section" },
        { $type: "pub.leaflet.blocks.text", plaintext: "First paragraph" },
        { $type: "pub.leaflet.blocks.image", image: blob(INLINE), aspectRatio: { width: 4, height: 3 }, alt: "Inline" },
        { $type: "pub.leaflet.blocks.text", plaintext: "Last paragraph" },
      ),
      coverImage: blob(COVER),
    } });
    const result = await full(AT.stableDocId);
    expect(result.omitted).toBeUndefined();
    expect(result.items[0]).toMatchObject({ id: URI, atDocumentUri: URI, title: "Native title",
      contentCompleteness: "full", mediaAvailability: "partial",
      sourceSafety: { selfLabels: ["sexual"] }, articleBody: {
        format: "leaflet-linear", revision: CID, coverMediaIndex: 1, attachmentMediaIndices: [],
        nodes: [
          { kind: "element", tag: "h3", children: [{ kind: "text", text: "Section" }] },
          { kind: "element", tag: "p", children: [{ kind: "text", text: "First paragraph" }] },
          { kind: "media", index: 0 },
          { kind: "element", tag: "p", children: [{ kind: "text", text: "Last paragraph" }] },
        ], mediaSlots: [null, { url: "https://media.example/media/proxy/signed-0" }],
      } });
    expect(result.items[0]?.atUri).toBeUndefined();
    expect(requested[0]).toContain(INLINE);
    expect(requested[1]).toContain(COVER);
  });

  it("retains complete Standard.site plaintext, including line breaks and literal markup", async () => {
    const text = "Line 1\n\nLiteral <example> text 世界\n".repeat(3000);
    const { full } = fixture({ at: { ...atArticle, textContent: text } });
    expect((await full(AT.stableDocId)).items[0]?.articleBody).toMatchObject({
      format: "standard-site-text", nodes: [{ kind: "text", text }],
    });
  });

  it("does not claim a full article for unknown native formats even if plaintext is present", async () => {
    const { full } = fixture({ at: { ...atArticle, content: { $type: "unknown.example.body" } } });
    expect(await full(AT.stableDocId)).toEqual({
      items: [], omitted: [{ id: AT.stableDocId, reason: "full_content_unavailable" }],
    });
  });

  it("rejects unsupported active elements and unsupported native blocks", async () => {
    const ap = fixture({ ap: { ...apArticle, content: "<p>Text</p><iframe src='https://example.org'></iframe>" } });
    expect((await ap.full()).omitted).toEqual([{ id: AP.stableDocId, reason: "full_content_unavailable" }]);
    const at = fixture({ at: { ...atArticle, content: leaflet({ $type: "pub.leaflet.blocks.membersOnlyDelimiter" }) } });
    expect((await at.full(AT.stableDocId)).omitted).toEqual([{ id: AT.stableDocId, reason: "full_content_unavailable" }]);
  });

  it("rechecks admission after media processing and never falls back to an index preview", async () => {
    const { full, authorize } = fixture();
    authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await full()).toEqual({ items: [], omitted: [{ id: AP.stableDocId, reason: "viewer_not_allowed" }] });
  });

  it("refuses stale revisions and invalid aliases before source hydration", async () => {
    const { full, fetchAt, hydrator, fetchAp } = fixture();
    fetchAt.mockResolvedValueOnce(found(atArticle, "different-cid"));
    expect((await full(AT.stableDocId)).omitted).toEqual([{ id: AT.stableDocId, reason: "temporarily_unavailable" }]);
    expect((await hydrator.hydrate({ shape: "full", items: [{ stableId: AP.stableDocId, atDocumentUri: URI }] })).omitted)
      .toEqual([{ id: AP.stableDocId, reason: "invalid_request" }]);
    expect(fetchAp).not.toHaveBeenCalled();
  });

  it("still requires a configured source authority before returning a full body", async () => {
    const { store } = fixture();
    const hydrator = new SearchHydrator(store);
    const request = { shape: "full" as const, items: [{ stableId: AP.stableDocId }] };
    expect(await hydrator.hydrate({ request, items: request.items })).toEqual({
      items: [], omitted: [{ id: AP.stableDocId, reason: "full_content_unavailable" }],
    });
  });

  it("does not return a truncated source or accept out-of-range media references", () => {
    const source: Extract<AuthoritativeArticleResult, { status: "found" }> = {
      status: "found", protocol: "ap", nativeId: ID, authorId: AUTHOR, revision: null,
      bodyAvailability: "native", record: { ...apArticle, content: "<p>" + "a".repeat(1024 * 1024) + "</p>" },
      sourceSafety: { sensitive: false, contentWarning: null, selfLabels: null },
    };
    expect(buildStructuredArticleBody(source)).toBeNull();
    expect(HydratedArticleBodySchema.safeParse({
      representation: "structured-v1", format: "activitypub-html", revision: null,
      nodes: [{ kind: "media", index: 1 }], mediaSlots: [null], attachmentMediaIndices: [],
    }).success).toBe(false);
  });
});
