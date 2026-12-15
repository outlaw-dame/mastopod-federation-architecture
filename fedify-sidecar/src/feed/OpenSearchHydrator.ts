import type { PublicContentDocument } from "../search/models/PublicContentDocument.js";
import type { PodHydrator, HydrationSourceRequest } from "./PodHydrationService.js";
import type { FeedSource, HydratedObject, HydrationOmittedReason, HydrationResult } from "./contracts.js";
import { hydrateFullArticle, type FullArticleReader, type FullArticleHydrationResult } from "./FullArticleHydration.js";
import { OpenSearchDocumentStore, type OpenSearchSearchClient } from "./OpenSearchDocumentStore.js";
import type { SearchDocumentStore } from "./SearchDocumentStore.js";
import type { SearchReadRetryPolicy } from "./OpenSearchRetry.js";
import type { FeedMediaLinker } from "./FeedMediaLinker.js";
import { indexedNativeAtPostUri, isNativeAtPostUri, indexedNativeAtDocumentUri, isNativeAtDocumentUri } from "./NativeFeedReferences.js";

export class SearchHydrator implements PodHydrator {
  constructor(
    private readonly documentStore: SearchDocumentStore,
    private readonly mediaLinker?: FeedMediaLinker,
    private readonly articleReader?: FullArticleReader,
  ) {}

  async hydrate(input: HydrationSourceRequest): Promise<HydrationResult> {
    const stableIds = new Set<string>();
    const canonicalUris = new Set<string>();
    const atUris = new Set<string>();
    const activityPubObjectIds = new Set<string>();

    for (const item of input.items) {
      if (item.stableId) stableIds.add(item.stableId);
      if (isSafeUrl(item.canonicalUri)) canonicalUris.add(item.canonicalUri);
      if (isNativeAtPostUri(item.canonicalUri) || isNativeAtDocumentUri(item.canonicalUri)) atUris.add(item.canonicalUri);
      if (isNativeAtDocumentUri(item.atDocumentUri)) atUris.add(item.atDocumentUri);
      if (isNativeAtPostUri(item.atUri)) atUris.add(item.atUri);
      if (item.activityPubObjectId && isSafeUrl(item.activityPubObjectId)) activityPubObjectIds.add(item.activityPubObjectId);
    }

    const docs = await this.documentStore.fetchByIdentifiers({ stableIds, canonicalUris, activityPubObjectIds, atUris });
    const docsByStableId = new Map<string, PublicContentDocument>();
    const docsByCanonicalUri = new Map<string, PublicContentDocument | null>();
    const docsByApObjectId = new Map<string, PublicContentDocument | null>();
    const docsByAtUri = new Map<string, PublicContentDocument | null>();

    for (const doc of docs) {
      if (doc.isDeleted !== false) continue;
      docsByStableId.set(doc.stableDocId, doc);
      const atUri = indexedNativeAtPostUri(doc) ?? indexedNativeAtDocumentUri(doc);
      if (atUri) {
        addUniqueReference(docsByAtUri, atUri, doc);
      }
      if (isSafeUrl(doc.canonicalContentId)) addUniqueReference(docsByCanonicalUri, doc.canonicalContentId, doc);
      if (isSafeUrl(doc.ap?.objectUri)) {
        addUniqueReference(docsByCanonicalUri, doc.ap.objectUri, doc);
        addUniqueReference(docsByApObjectId, doc.ap.objectUri, doc);
      }
    }

    const hydrated: HydratedObject[] = [];
    const hydratedMedia: Array<{ items: NonNullable<PublicContentDocument["mediaItems"]>; account?: string; expected: number; fullArticle?: boolean }> = [];
    const omitted: Array<{ id: string; reason: HydrationOmittedReason }> = [];
    const fullJobs: Array<{ index: number; id: string; result: Promise<FullArticleHydrationResult> }> = [];
    const maxFullArticles = 4;
    const maxFullResponseBytes = 4 * 1024 * 1024;

    for (const item of input.items) {
      const lookupId = item.stableId ?? item.canonicalUri ?? item.atUri ?? item.atDocumentUri ?? item.activityPubObjectId ?? "unknown";
      const canonicalAt = isNativeAtPostUri(item.canonicalUri) || isNativeAtDocumentUri(item.canonicalUri) ? item.canonicalUri : undefined;
      const requestedAt = item.atUri ?? item.atDocumentUri ?? canonicalAt;
      // All supplied identifiers must refer to the same indexed object.
      // Do not fall back from a missing or ambiguous identifier to another.
      if ((item.atUri !== undefined && !isNativeAtPostUri(item.atUri)) ||
          (item.atDocumentUri !== undefined && !isNativeAtDocumentUri(item.atDocumentUri)) ||
          (item.atUri !== undefined && item.atDocumentUri !== undefined) ||
          (item.canonicalUri !== undefined && !canonicalAt && !isSafeUrl(item.canonicalUri)) ||
          (canonicalAt !== undefined && canonicalAt !== requestedAt)) {
        omitted.push({ id: lookupId, reason: "invalid_request" });
        continue;
      }
      const matches: Array<PublicContentDocument | null | undefined> = [];
      if (item.stableId !== undefined) matches.push(docsByStableId.get(item.stableId));
      if (requestedAt !== undefined) matches.push(docsByAtUri.get(requestedAt));
      if (isSafeUrl(item.canonicalUri)) matches.push(docsByCanonicalUri.get(item.canonicalUri));
      if (item.activityPubObjectId !== undefined) matches.push(docsByApObjectId.get(item.activityPubObjectId));
      const doc = matches.find((match): match is PublicContentDocument => Boolean(match));
      if (matches.includes(null) || (doc && matches.some(match => !match || match.stableDocId !== doc.stableDocId))) {
        omitted.push({ id: lookupId, reason: "invalid_request" });
        continue;
      }
      if (!doc) {
        omitted.push({ id: lookupId, reason: "not_found" });
        continue;
      }

      const hydratedItem = toHydratedObject(doc, item.source ?? guessSource(doc));
      if (!hydratedItem) {
        omitted.push({ id: lookupId, reason: "invalid_request" });
        continue;
      }

      if (doc.contentKind === "article" && input.request.shape === "full") {
        // An unbound runtime must continue failing closed. Only an admitted
        // native source can supply a full article, never the search index.
        if (!this.articleReader) {
          omitted.push({ id: lookupId, reason: "full_content_unavailable" });
          continue;
        }
        if (fullJobs.length >= maxFullArticles) {
          omitted.push({ id: lookupId, reason: "temporarily_unavailable" });
          continue;
        }
        fullJobs.push({
          index: hydrated.length, id: lookupId,
          result: hydrateFullArticle(doc, hydratedItem, input.request.viewerId, this.articleReader, this.mediaLinker),
        });
        hydrated.push(hydratedItem);
        hydratedMedia.push({ items: [], expected: 0, fullArticle: true });
        continue;
      }
      hydrated.push(hydratedItem);
      const account = isSafeUrl(doc.author.apUri) ? doc.author.apUri : isSafeDid(doc.author.did) ? doc.author.did : undefined;
      hydratedMedia.push({ items: doc.mediaItems ?? [], expected: Math.max(doc.mediaCount ?? 0, doc.mediaItems?.length ?? 0, doc.hasMedia ? 1 : 0), ...(account ? { account } : {}) });
    }

    const fullResults = await Promise.all(fullJobs.map(job => job.result));
    const rejected = new Set<number>();
    let articleBytes = 0;
    fullResults.forEach((result, offset) => {
      const job = fullJobs[offset]!;
      if (result.status === "omitted") {
        rejected.add(job.index);
        omitted.push({ id: job.id, reason: result.reason });
        return;
      }
      const bytes = Buffer.byteLength(JSON.stringify(result.item), "utf8");
      if (articleBytes + bytes > maxFullResponseBytes) {
        rejected.add(job.index);
        omitted.push({ id: job.id, reason: "temporarily_unavailable" });
        return;
      }
      articleBytes += bytes;
      hydrated[job.index] = result.item;
    });
    const links = this.mediaLinker && hydratedMedia.some((post) => post.items.length > 0)
      ? await this.mediaLinker.link(hydratedMedia) : [];
    hydratedMedia.forEach((entry, index) => {
      if (entry.fullArticle) return;
      const media = links[index] ?? [];
      const mediaAvailability = entry.expected === 0 ? "none" : media.length === 0 ? "unavailable"
        : media.length < entry.expected ? "partial" : "available";
      hydrated[index] = { ...hydrated[index]!, mediaAvailability, ...(media.length ? { media } : {}) };
    });

    const items = hydrated.filter((_item, index) => !rejected.has(index));
    return omitted.length > 0 ? { items, omitted } : { items };
  }
}

export class OpenSearchHydrator extends SearchHydrator {

  constructor(
    osClient: OpenSearchSearchClient,
    options: { indexName?: string; retryPolicy?: Partial<SearchReadRetryPolicy>; requestTimeoutMs?: number } = {},
    mediaLinker?: FeedMediaLinker,
    articleReader?: FullArticleReader,
  ) {
    super(new OpenSearchDocumentStore(osClient, options), mediaLinker, articleReader);
  }
}

function addUniqueReference(map: Map<string, PublicContentDocument | null>, key: string, doc: PublicContentDocument): void {
  const prior = map.get(key);
  if (!map.has(key)) map.set(key, doc);
  else if (!prior || prior.stableDocId !== doc.stableDocId) map.set(key, null);
}

function toHydratedObject(doc: PublicContentDocument, source: FeedSource): HydratedObject | null {
  const atUri = indexedNativeAtPostUri(doc);
  const atDocumentUri = indexedNativeAtDocumentUri(doc);
  const id = isSafeUrl(doc.ap?.objectUri)
    ? doc.ap.objectUri
    : atUri ?? atDocumentUri ?? (isSafeUrl(doc.canonicalContentId) ? doc.canonicalContentId : null);
  if (!id) return null;

  const authorId = isSafeUrl(doc.author.apUri)
    ? doc.author.apUri
    : isSafeDid(doc.author.did)
      ? doc.author.did
      : null;

  const text = sanitizeText(doc.text);
  const summary = doc.summary ? sanitizeText(doc.summary).slice(0, 2048) : text.length > 280 ? `${text.slice(0, 279)}…` : text;
  const title = doc.title ? sanitizeText(doc.title).slice(0, 500) : undefined;

  return {
    id,
    ...(atUri ? { atUri } : {}),
    ...(atDocumentUri ? { atDocumentUri } : {}),
    type: doc.contentKind === "article" ? "Article" : "Note",
    ...(title ? { title } : {}),
    ...(doc.sourceSafety ? { sourceSafety: doc.sourceSafety } : {}),
    ...(doc.contentKind === "article" ? { contentCompleteness: "preview" as const } : {}),
    ...(isSafeUrl(doc.url) ? { url: doc.url } : {}),
    publishedAt: normalizeIso(doc.createdAt) ?? undefined,
    content: { text, summary },
    author: authorId
      ? {
          id: authorId,
          displayName: sanitizeOptionalText(doc.author.displayName),
          handle: sanitizeOptionalText(doc.author.handle),
        }
      : undefined,
    engagement: {
      likeCount: clampCount(doc.engagement?.likeCount),
      shareCount: clampCount(doc.engagement?.repostCount),
      replyCount: clampCount(doc.engagement?.replyCount),
    },
    provenance: { source, discoveredVia: doc.sourceKind },
  };
}

function sanitizeText(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 32768);
}

function sanitizeOptionalText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = sanitizeText(value).slice(0, 200);
  return cleaned.length > 0 ? cleaned : undefined;
}

function normalizeIso(value: string | undefined): string | null {
  if (!value) return null;
  return Number.isNaN(Date.parse(value)) ? null : new Date(value).toISOString();
}

function clampCount(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(1000000000, Math.trunc(value)));
}

function isSafeUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function isSafeDid(value: string | undefined): value is string {
  return Boolean(value && value.startsWith("did:") && !/[\u0000-\u001F\u007F]/.test(value));
}

function guessSource(doc: PublicContentDocument): FeedSource {
  return doc.sourceKind === "local" ? "stream1" : "stream2";
}
