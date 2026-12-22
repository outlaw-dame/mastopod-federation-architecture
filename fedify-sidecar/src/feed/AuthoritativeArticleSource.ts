import type { RemoteFetchRequest, RemoteFetchResult } from "../remote-fetch/RemoteFetchService.js";
import { verifyOriginPost } from "../federation/conversation-backfill/ConversationBackfillService.js";
import type { AtRecordFetchResult } from "../at-adapter/ingress/AtThreadBackfill.js";
import type { PublicContentDocument } from "../search/models/PublicContentDocument.js";
import { apContentSafety, atContentSafety, type PublicContentSafety } from "../search/models/PublicContentSafety.js";
import { hasAtSelfLabel, AT_NO_UNAUTHENTICATED_LABEL } from "../search/projectors/AtSearchProjector.js";
import { readStandardSiteDocument, readStandardSitePublication } from "../search/projectors/StandardSiteProjection.js";
import { isPublicHashtagDiscoverable, isPublicSearchIndexable, resolvePublicSearchConsent } from "../utils/searchConsent.js";
import { indexedNativeAtDocumentUri, isNativeAtRecordUri } from "./NativeFeedReferences.js";

/**
 * Internal source read boundary. An indexed hit is a candidate, not proof
 * that its body is current or that a particular viewer may read it.
 * Returned native records are untrusted display data, NOT renderable HTML
 * or an API response. A format adapter and media policy must consume them
 * before any client delivery. No new transport, store or federation fetcher.
 */
export type AuthoritativeArticleResult =
  | { status: "found"; protocol: "ap" | "at"; nativeId: string; authorId: string;
      revision: string | null; bodyAvailability: "native" | "plaintext" | "external-only";
      record: Readonly<Record<string, unknown>>; sourceSafety: PublicContentSafety }
  | { status: "not_found" | "not_allowed" | "stale" | "unavailable" | "unsupported" };

export interface AuthoritativeArticleSourceDeps {
  /** Existing policy-screened remote fetcher. A fresh result is required. */
  fetchAp(request: RemoteFetchRequest): Promise<RemoteFetchResult>;
  /** Existing signed commit/MST proof reader; never an unverified AppView response. */
  fetchAt(did: string, collection: string, rkey: string): Promise<AtRecordFetchResult>;
  /** Current provider/hosting/viewer admission. Unknown or denied must be false. */
  authorize(candidate: PublicContentDocument, viewerId: string | undefined): Promise<boolean>;
  maxConcurrentReads?: number;
  maxSourceBytes?: number;
}

const ARTICLE_TYPES = new Set(["Article", "Page"]);
const ACTOR_TYPES = new Set(["Person", "Service", "Application", "Group", "Organization"]);
const PUBLICATION_COLLECTION = "site.standard.publication";
const DOCUMENT_COLLECTION = "site.standard.document";

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function hasType(value: unknown, types: ReadonlySet<string>): boolean {
  return (Array.isArray(value) ? value : [value]).some(type => typeof type === "string" && types.has(type));
}
function secureOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}
function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export class AuthoritativeArticleSource {
  private active = 0;
  private readonly maxConcurrentReads: number;
  private readonly maxSourceBytes: number;
  constructor(private readonly deps: AuthoritativeArticleSourceDeps) {
    this.maxConcurrentReads = Math.max(1, Math.min(16, Math.floor(deps.maxConcurrentReads ?? 4)));
    this.maxSourceBytes = Math.max(1024, Math.min(2 * 1024 * 1024, Math.floor(deps.maxSourceBytes ?? 1024 * 1024)));
  }

  /** Recheck provider admission after any media or presentation work. */
  async confirmAdmission(candidate: PublicContentDocument, viewerId?: string): Promise<boolean> {
    try {
      return await this.deps.authorize(candidate, viewerId) === true;
    } catch { return false; }
  }

  async read(candidate: PublicContentDocument, viewerId?: string): Promise<AuthoritativeArticleResult> {
    // Local resources belong to the provider's authorized local read path.
    // Bridge stand-ins and dual-protocol candidates need explicit origin
    // selection; never fall back across identities after a denied read.
    if (candidate.isDeleted !== false || candidate.contentKind !== "article" ||
        candidate.sourceKind !== "remote" || candidate.bridge?.standIn ||
        candidate.protocolPresence.length !== 1) return { status: "unsupported" };
    if (this.active >= this.maxConcurrentReads) return { status: "unavailable" };
    this.active += 1;
    try {
      if (!(await this.confirmAdmission(candidate, viewerId))) return { status: "not_allowed" };
      const result = candidate.protocolPresence[0] === "ap" ? await this.readAp(candidate)
        : candidate.protocolPresence[0] === "at" ? await this.readAt(candidate) : { status: "unsupported" } as const;
      if (result.status !== "found") return result;
      // Policy can change while the source read is in flight.
      if (!(await this.confirmAdmission(candidate, viewerId))) return { status: "not_allowed" };
      if (Buffer.byteLength(JSON.stringify(result.record), "utf8") > this.maxSourceBytes) return { status: "unavailable" };
      return result;
    } catch {
      return { status: "unavailable" };
    } finally {
      this.active -= 1;
    }
  }

  private async readAp(candidate: PublicContentDocument): Promise<AuthoritativeArticleResult> {
    const id = candidate.ap?.objectUri;
    const authorId = candidate.author.apUri;
    if (!id || !authorId || !secureOrigin(id) || secureOrigin(id) !== secureOrigin(authorId)) {
      return { status: "unsupported" };
    }
    const response = await this.deps.fetchAp({ url: id, bypassCache: true });
    if (!response.ok) {
      if (response.status === 404 || response.status === 410) return { status: "not_found" };
      if (response.status === 401 || response.status === 403) return { status: "not_allowed" };
      return { status: "unavailable" };
    }
    if (response.cached || secureOrigin(response.finalUrl) !== secureOrigin(id)) return { status: "unavailable" };
    const verified = verifyOriginPost(id, response.body);
    if (!verified.ok || verified.post.authorUri !== authorId || verified.post.visibility !== "public") return { status: "not_allowed" };
    const record = verified.post.object;
    if (!hasType(record["type"], ARTICLE_TYPES)) return { status: "unsupported" };
    // The actor is read fresh too: its opt-out tags count even when the object opts in.
    const actorResponse = await this.deps.fetchAp({ url: authorId, bypassCache: true });
    if (!actorResponse.ok || actorResponse.cached || secureOrigin(actorResponse.finalUrl) !== secureOrigin(authorId)) {
      return { status: "unavailable" };
    }
    const actor = object(actorResponse.body);
    if (!actor || actor["id"] !== authorId || !hasType(actor["type"], ACTOR_TYPES) ||
        !(isPublicSearchIndexable(record, { attributedToActor: actor }) || (candidate.hashtagOnly === true &&
          isPublicHashtagDiscoverable(record, resolvePublicSearchConsent(record, { attributedToActor: actor }))))) return { status: "not_allowed" };
    const body = record["content"];
    const source = object(record["source"]);
    return { status: "found", protocol: "ap", nativeId: id, authorId, revision: null,
      bodyAvailability: nonempty(body) || nonempty(source?.["content"]) ? "native" : "external-only",
      record, sourceSafety: apContentSafety(record) };
  }

  private async readAt(candidate: PublicContentDocument): Promise<AuthoritativeArticleResult> {
    const uri = indexedNativeAtDocumentUri(candidate);
    const expectedCid = candidate.at?.cid;
    if (!uri || !expectedCid) return { status: "unsupported" };
    const [did, collection, rkey] = uri.slice(5).split("/") as [string, string, string];
    if (collection !== DOCUMENT_COLLECTION || candidate.author.did !== did) return { status: "not_allowed" };
    const proof = await this.deps.fetchAt(did, collection, rkey);
    if (proof.status === "absent") return { status: "not_found" };
    if (proof.status !== "found" || !nonempty(proof.rev)) return { status: "unavailable" };
    if (proof.cid !== expectedCid) return { status: "stale" };
    const record = proof.record;
    if (record["$type"] !== DOCUMENT_COLLECTION || hasAtSelfLabel(record, AT_NO_UNAUTHENTICATED_LABEL)) {
      return { status: "not_allowed" };
    }
    const fields = readStandardSiteDocument(record);
    if (!fields) return { status: "unsupported" };
    // A signed snapshot, not merely a PDS 404, must establish the current
    // profile consent. Use the same repo revision for all admission reads.
    const profile = await this.deps.fetchAt(did, "app.bsky.actor.profile", "self");
    if (profile.status === "failed" || profile.rev !== proof.rev) return { status: "unavailable" };
    if (profile.status === "found" && hasAtSelfLabel(profile.record, AT_NO_UNAUTHENTICATED_LABEL)) return { status: "not_allowed" };
    if (fields.publicationUri) {
      const publication = fields.publicationUri;
      if (!isNativeAtRecordUri(publication, PUBLICATION_COLLECTION) || !publication.startsWith(`at://${did}/`)) {
        return { status: "not_allowed" };
      }
      const key = publication.slice(5).split("/")[2]!;
      const site = await this.deps.fetchAt(did, PUBLICATION_COLLECTION, key);
      if (site.status === "failed" || site.rev !== proof.rev) return { status: "unavailable" };
      if (site.status !== "found" || site.record["$type"] !== PUBLICATION_COLLECTION ||
          readStandardSitePublication(site.record)?.showInDiscover !== true) return { status: "not_allowed" };
    } else if (!fields.looseSiteUrl) return { status: "unsupported" };
    const content = object(record["content"]);
    const bodyAvailability = content && nonempty(content["$type"]) ? "native"
      : nonempty(record["textContent"]) ? "plaintext" : "external-only";
    return { status: "found", protocol: "at", nativeId: uri, authorId: did, revision: proof.cid,
      bodyAvailability, record, sourceSafety: atContentSafety(record) };
  }
}
