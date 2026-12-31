/**
 * Inbound Worker
 * 
 * Processes inbound envelopes from the Redis Streams queue.
 * Verifies inbound deliveries when needed, validates activities, and forwards
 * them to ActivityPods.
 * Also publishes public activities to Stream2 (RedPanda).
 * 
 * Key principles:
 * - Trust only explicitly marked, runtime-verified envelopes
 * - HTTP signature verification before processing for raw fallback ingress
 * - Actor document fetching with caching
 * - Forward verified activities to ActivityPods
 * - Publish public activities to Stream2
 */

import { isFederationLimited } from "../federation-blocks/active.js";
import { HandlerProgress } from "./handler-progress.js";
import { request } from "undici";
import { createHash, randomUUID } from "node:crypto";
import { verifyInboundHttpSignature } from "./inbound-http-signature-verifier.js";
import { MIN_AP_BRIDGE_SECRET_LENGTH } from "./memory-ap-webhook-config.js";
import { releaseUndiciBody } from "../utils/releaseUndiciBody.js";
import { InboundKeyDocumentLoader, type KeyDocumentFetchOutcome, type KeyFetchSigner } from "./inbound-key-document-loader.js";
import {
  RedisStreamsQueue,
  InboundEnvelope,
  InboundEnvelopeVerification,
  TRUSTED_INBOUND_VERIFICATION_SOURCES,
  backoffMs,
} from "../queue/sidecar-redis-queue.js";
import { RedPandaProducer, type ActivityEventMeta } from "../streams/redpanda-producer.js";
import type { RelayAnnounceHydrator, RelayObjectScreenInput } from "./RelayAnnounceHydrator.js";
import type { RemoteFetchRequest, RemoteFetchResult } from "../remote-fetch/RemoteFetchService.js";
import {
  FederationRuntimeAdapter,
  NoopFederationRuntimeAdapter,
} from "../core-domain/contracts/SigningContracts.js";
import { metrics } from "../metrics/index.js";
import { logger } from "../utils/logger.js";
import { CapabilityGateResult } from "../capabilities/gates.js";
import type { SigningClient } from "../signing/signing-client.js";
import type { FollowersSyncService } from "../federation/fep8fcf/FollowersSyncService.js";
import { COLLECTION_SYNC_HEADER } from "../federation/fep8fcf/CollectionSyncHeader.js";
import type {
  BackfillRoute,
  ConversationBackfillService,
  ConversationBackfillSink,
  VerifiedOriginPost,
} from "../federation/conversation-backfill/ConversationBackfillService.js";
import { DEFAULT_CONVERSATION_BACKFILL_LIMITS, verifyOriginPost } from "../federation/conversation-backfill/ConversationBackfillService.js";
import type { PodCounts } from "../discovery/CountsRefresh.js";
import { extractQuoteUri, readOriginEngagementCounts } from "../federation/conversation-backfill/apRefs.js";
import { apBackfillRecheckOutcome, type ConversationRecheck } from "../federation/conversation-backfill/ConversationRecheck.js";
import type { OriginEngagementCounts } from "../federation/conversation-backfill/apRefs.js";
import type { OriginReconciliationService } from "../federation/origin-reconciliation/OriginReconciliationService.js";
import type { MRFAdminStore } from "../admin/mrf/store.js";
import type { ModerationBridgeStore } from "../admin/moderation/types.js";
import { createCanonicalReportCreateIntent } from "../admin/moderation/reporting.js";
import type { ActivityPodsProviderInboxEventClient } from "../admin/moderation/ActivityPodsProviderInboxEventClient.js";
import { evaluateActivityPubSubjectPolicy } from "../mrf/ActivityPubSubjectPolicy.js";
import type { SpamEvaluator } from "../mrf/SpamEvaluator.js";
import { isRedisStreamCapacityError } from "../queue/redis-stream-retention.js";
import {
  audienceIncludesPublic,
  postMadePrivate,
  resolvePublicSearchConsent,
  isPublicSearchIndexable,
  type PublicSearchConsentSignal,
} from "../utils/searchConsent.js";

// ============================================================================
// Types
// ============================================================================

export interface InboundWorkerConfig {
  concurrency: number;
  activityPodsUrl: string;
  activityPodsToken: string;
  requestTimeoutMs: number;
  userAgent: string;
  /** TTL for remote actor document cache entries in Redis. Defaults to 3600000 (1h). */
  actorCacheTtlMs?: number;
  /**
   * Allowed distance, either direction, between a legacy HTTP Signature's
   * signed time (Date / created) and the ingress receipt time.
   * Defaults to 3600000 (1h), Fedify's default window.
   */
  signatureTimeWindowMs?: number;
  capabilityGate?: (capabilityId: string) => CapabilityGateResult;
  fedifyRuntimeIntegrationEnabled: boolean;
  /** Injected adapter — defaults to NoopFederationRuntimeAdapter when flag is off. */
  adapter?: FederationRuntimeAdapter;
  /**
   * Set of inbox path prefixes (e.g. "/users/relay") that correspond to
   * sidecar-managed service actors.  Inbound activities targeting these paths
   * are acknowledged and published to Stream2 without being forwarded to
   * ActivityPods (which has no record of these actors).
   */
  sidecarActorPaths?: Set<string>;
  /**
   * Records a relay's Accept/Reject of our relay Follow. Invoked for
   * activities delivered to a sidecar service-actor inbox. Returns true when
   * the activity was recognised as such an answer.
   */
  relayResponseHandler?: (actorUri: string, activity: Record<string, unknown>) => Promise<boolean>;
  /**
   * FEP-8fcf followers sync service.  When present, inbound activities with a
   * Collection-Synchronization header will trigger async digest comparison and
   * reconciliation.  Failures are swallowed — sync is optional per spec.
   */
  followersSyncService?: FollowersSyncService;
  /**
   * Signing client needed to sign the authenticated GET to the remote partial
   * followers collection URL when a digest mismatch is detected.
   */
  followersSyncSigningClient?: SigningClient;
  /**
   * Signs the GETs that fetch a sender's actor/key document while verifying
   * its HTTP Signature (the Pod's internal signing API, same as
   * RemoteFetchService). Secure-mode servers refuse unsigned key fetches.
   * Without it key documents are fetched unsigned.
   */
  keyFetchSigner?: KeyFetchSigner;
  /**
   * Actor that signs a key fetch when the delivery's inbox names no local
   * recipient (shared inbox): the sidecar's instance/relay actor.
   */
  keyFetchInstanceActorUri?: string;
  /**
   * Public hostname of this sidecar (e.g. "social.example.com").
   * Used to construct canonical local actor URIs for FEP-8fcf request signing.
   * Also used to detect locally-authored activities (actor domain matches) and
   * route them to Stream1 instead of Stream2.
   */
  domain?: string;
  /**
   * Public origins of this provider's Pod actors (REMOTE_FETCH_LOCAL_ACTOR_ORIGINS), used to pick a local
   * Pod actor to sign key fetches as for a shared-inbox delivery.
   */
  localActorOrigins?: readonly string[];
  /**
   * Optional injectable bridge for forwarding inbound activities to ActivityPods.
   * When provided, replaces the default HTTP-based forwardToActivityPods path.
   * Primarily used for in-process testing.
   */
  activityPodsBridge?: {
    forwardInboundActivity(
      envelope: { path: string; headers: Record<string, string> },
      activity: unknown,
      actorUri: string,
    ): Promise<{ status: number }>;
  };
  /**
   * Optional injectable AT projection service.
   * When provided, called (fault-isolated) after successful ActivityPods forwarding
   * for public activities to project AP events into the AT protocol space.
   */
  atProjection?: {
    projectToCanonical(activity: unknown, actorUri: string): Promise<unknown>;
  };
  /** Told once of every activity a remote account sent here, relays left out (discovery/ReactedPosts). Never throws. */
  onReceived?: (activity: Record<string, unknown>, actorUri: string) => void;
  /**
   * Optional injectable canonical event publisher.
   * When provided, called (fault-isolated) after AT projection attempt.
   */
  canonicalPublisher?: {
    publish(event: unknown): Promise<void>;
  };
  /**
   * Optional set for in-process idempotency tracking (primarily for tests).
   * When provided, activity IDs are checked/recorded here to gate duplicate
   * stream writes and bridge forwarding.
   */
  seenActivityIds?: Set<string>;
  /**
   * Conversation backfill. When present, a public post that arrives (or an
   * Announce of one) brings in the rest of its thread: the posts it answers,
   * then the conversation's context collection or its replies, each post
   * fetched from its own server, verified and screened, and published to
   * Stream2. Fire-and-forget; failures never affect the inbound path.
   */
  conversationBackfillService?: ConversationBackfillService;
  /** Told of verified activities that aren't public, to find collections announced without an audience (UnaddressedPacks). */
  unaddressedPacks?: { observe(activity: Record<string, unknown>, actor: string): Promise<void> };
  /** Takes a story another server announces, or takes down; null for every other activity (stories/StoriesToPod). */
  stories?: { receive(activity: Record<string, unknown>, actorUri: string): Promise<{ success: boolean; permanent?: boolean; error?: string } | null> };
  /** A later look at first posts that came in from a hashtag relay (ConversationRecheck). */
  conversationRecheck?: ConversationRecheck;
  /**
   * Reads a post from its own server (RemoteFetchService#fetch). Used to
   * confirm what origin reconciliation found: its Update/Delete carries no
   * HTTP signature, so it is accepted only once the post, as its origin
   * serves it now, says the same. Without it those envelopes are refused.
   */
  originConfirmFetch?: (request: RemoteFetchRequest) => Promise<RemoteFetchResult>;
  /**
   * Optional bounded origin reconciliation scheduler.
   * When present, public conversation-shaped remote notes open a short-lived
   * reconciliation window so the origin can correct later mutations.
   */
  originReconciliationService?: OriginReconciliationService;
  /**
   * Optional getter for the live MRF admin store. A getter is used instead of a
   * captured store reference because the worker is created before admin
   * integration finishes bootstrapping.
   */
  getMrfAdminStore?: () => MRFAdminStore | null;
  /**
   * Unified spam evaluator — runs actor reputation, content fingerprint, and
   * domain reputation checks in order. Replaces the previous per-module calls.
   */
  spamEvaluator?: SpamEvaluator;
  /**
   * Optional getter for the moderation bridge store so verified inbound Flag
   * activities can be captured as moderation cases without depending on the
   * ActivityPods bridge path.
   */
  getModerationBridgeStore?: () => ModerationBridgeStore | null;
  /** Whether a post from another server was taken down by this provider's moderators (never accepted again). */
  isRemovedObject?: (apObjectId: string) => Promise<boolean>;
  /**
   * Optional resolver that maps a verified AP actor URI to a bound WebID.
   * Local ActivityPods identities can use this for exact WebID subject rules.
   */
  resolveWebIdForActorUri?(actorUri: string): Promise<string | null>;
  /**
   * URL of the memory API AP ingress webhook for relay-delivered content.
   * When set, sidecar-actor relay activities are forwarded here after Stream2 publish.
   */
  apRemoteWebhookUrl?: string;
  /** Shared secret sent as X-Bridge-Secret header on AP webhook calls. */
  apRemoteWebhookSecret?: string;
  /**
   * Relay Announce hydration. LitePub-style relays deliver
   * Announce{object: "<URL>"}; when this is set, such an Announce arriving at a
   * sidecar service-actor inbox (or from a subscribed relay actor) has its
   * object fetched from origin, verified and policy-screened, and the hydrated
   * Announce (object inlined, meta.relayHydration set) is what reaches Stream2.
   * Wired by default; AP_RELAY_HYDRATION=false leaves it unset.
   */
  relayAnnounceHydrator?: Pick<RelayAnnounceHydrator, "hydrate">;
  /**
   * Remote relay actor URIs this sidecar subscribes to (AP_RELAY_ACTOR_URLS).
   * Their Announces are hydrated whichever local inbox they reach.
   */
  relayActorUris?: ReadonlySet<string>;
  /**
   * Relay actors followed now and changing at run time (the fedi.buzz tag relay
   * for each followed hashtag). Read on every Announce, so a newly followed tag's
   * relay is hydrated like a configured one.
   */
  dynamicRelayActorUris?: ReadonlySet<string>;
  /**
   * Durable Redis-based idempotency guard.
   * When present, each inbound activity ID is claimed atomically in Redis
   * (SETNX + TTL) so duplicates are suppressed globally across restarts.
   * Supersedes the in-process seenActivityIds for production deployments.
   */
  inboundIdempotencyGuard?: {
    /** Provider-wide first sighting of an activity id (gates Stream/AT/canonical publication). */
    claimIfNew(activityId: string): Promise<boolean>;
    /**
     * First delivery of an activity id to one target inbox path. Local actors advertise no
     * sharedInbox, so remote servers deliver the same activity once per local recipient inbox;
     * each of those deliveries must be forwarded. Guards without it fall back to claimIfNew.
     */
    claimDeliveryIfNew?(activityId: string, targetPath: string, envelopeId?: string): Promise<boolean>;
  };
  /**
   * Optional provider-level Announce (boost) aggregator.
   *
   * When present, Announce activities are deduplicated by (actorUri, objectId)
   * within a 24-hour window.  This is a semantic-level guard on top of the
   * activity-ID idempotency guard: it suppresses re-deliveries with new IDs
   * that represent the same logical boost, collapsing N inbound paths to one
   * provider-level forward to ActivityPods.
   *
   * Absent: Announce activities pass through normally (idempotency guard still
   * deduplicates by activity ID).
   */
  announceAggregator?: {
    /** `scope` (the target inbox path) keeps one local recipient's boost from suppressing another's. */
    claimIfNew(actorUri: string, objectId: string, scope?: string): Promise<boolean>;
  };
  /**
   * Full set of provider actor URIs (canonical + aliases, e.g.
   * "https://example.com/users/provider", "https://example.com/actor",
   * "https://example.com/users/moderation").
   *
   * Used alongside providerActorInboxPaths to classify whether an inbound
   * activity is provider-directed before forwarding to the provider inbox
   * event client.  When absent, provider inbox routing is disabled.
   */
  providerActorUris?: ReadonlySet<string>;
  /**
   * Set of inbox path suffixes that belong to provider actors (e.g.
   * "/users/provider/inbox", "/actor/inbox", "/users/moderation/inbox").
   *
   * When an envelope path is in this set the activity bypasses the normal
   * ActivityPods forwarding path and is routed to providerInboxEventClient
   * instead (unless it is a Flag, which is already handled by Step 3.75).
   */
  providerActorInboxPaths?: ReadonlySet<string>;
  /**
   * HTTP client for notifying ActivityPods of non-Flag provider inbox events
   * (Undo{Flag}, Accept, Reject, or generic activities addressed to the
   * provider actor).
   *
   * When absent, provider inbox routing falls through to the normal
   * ActivityPods forwarding path.
   */
  providerInboxEventClient?: ActivityPodsProviderInboxEventClient;
}

/** Upper bound for a fetched remote actor/key document (1 MiB). */
const REMOTE_DOCUMENT_MAX_BYTES = 1024 * 1024;

export interface VerificationResult {
  valid: boolean;
  actorUri?: string;
  error?: string;
  /** The key document was temporarily unreachable; the signature was not judged. */
  temporary?: true;
}

const MAX_INBOUND_ATTEMPTS = 8;
const CONSENT_LOOKUP_RETRY_MS = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function looksLikeActorType(value: unknown): boolean {
  const actorTypes = new Set([
    "Application",
    "Group",
    "Organization",
    "Person",
    "Service",
  ]);

  if (typeof value === "string") {
    return actorTypes.has(value);
  }

  if (Array.isArray(value)) {
    return value.some((entry) => typeof entry === "string" && actorTypes.has(entry));
  }

  return false;
}

// ============================================================================
// Inbound Worker
// ============================================================================

/** Extract hostname from a URI, or null if unparseable. */
function extractDomain(uri: string): string | null {
  try {
    return new URL(uri).hostname || null;
  } catch {
    return null;
  }
}

/**
 * Extract the embedded Note object from an activity, if any.
 *
 * Handles:
 *   - `Create` / `Update` / `Announce` with an inline Note object
 *   - A raw Note passed directly (e.g. from backfill synthetic envelopes)
 *
 * Returns `null` when the activity doesn't wrap a Note with a `replies` URI.
 */
function httpsHost(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

function refOfValue(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (value && typeof value === "object" && typeof (value as Record<string, unknown>)["id"] === "string") {
    return (value as Record<string, unknown>)["id"] as string;
  }
  return null;
}

/**
 * The Stream2 form of a post read from its origin: a Create by its verified
 * author, with the post's own addressing. Its id is ours (a urn), never an
 * address on the author's server, so it can't be mistaken for one of theirs.
 */
function originFetchedCreate(post: VerifiedOriginPost): Record<string, unknown> {
  return {
    id: `urn:fedify-sidecar:origin-fetch:${createHash("sha256").update(post.objectId).digest("hex")}`,
    type: "Create",
    actor: post.authorUri,
    object: post.object,
    ...(post.object["to"] !== undefined ? { to: post.object["to"] } : {}),
    ...(post.object["cc"] !== undefined ? { cc: post.object["cc"] } : {}),
    ...(typeof post.object["published"] === "string" ? { published: post.object["published"] } : {}),
  };
}

function extractNoteObject(activity: unknown): Record<string, unknown> | null {
  if (typeof activity !== "object" || activity === null) return null;
  const act = activity as Record<string, unknown>;

  // Bare Note / Article / etc. with a replies property.
  const type = act["type"];
  const noteTypes = new Set(["Note", "Article", "Page", "Question", "Video", "Audio"]);
  if (typeof type === "string" && noteTypes.has(type)) {
    return act;
  }

  // Activity wrapping an object.
  const wrappingTypes = new Set(["Create", "Update", "Announce"]);
  if (typeof type === "string" && wrappingTypes.has(type)) {
    const obj = act["object"];
    if (typeof obj === "object" && obj !== null) {
      const inner = obj as Record<string, unknown>;
      const innerType = inner["type"];
      if (typeof innerType === "string" && noteTypes.has(innerType)) {
        return inner;
      }
    }
  }

  return null;
}

function looksLikeActorUriString(value: string): boolean {
  try {
    const parsed = new URL(value);
    const pathname = parsed.pathname.toLowerCase();
    if (/\/(users|profile|u|channel)\/[^/?#]+$/.test(pathname)) {
      return true;
    }
    if (/\/@[^/?#]+$/.test(pathname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Extract the boosted object's URI from an Announce activity.
 *
 * Handles both the compact form (object is a string URI) and the expanded form
 * (object is an embedded document with an `id` field).  Returns null when the
 * object field is absent or malformed — callers should skip aggregation in that
 * case and let the activity pass through normally.
 */
function extractAnnounceObjectId(activity: Record<string, unknown>): string | null {
  const obj = activity["object"];
  if (typeof obj === "string" && obj.trim().length > 0) return obj.trim();
  if (isRecord(obj)) {
    const id = obj["id"];
    if (typeof id === "string" && id.trim().length > 0) return id.trim();
  }
  return null;
}

function activityHasType(value: unknown, type: string): boolean {
  return (Array.isArray(value) ? value : [value]).includes(type);
}

/**
 * Whether an inbound activity removes content, and so needs a tombstone on
 * ap.tombstones.v1, and which object the tombstone names.
 *
 * - Delete: always, whatever its addressing. A Delete sent only to followers
 *   may still remove a post we indexed while it was public, and the tombstone
 *   carries ids only, never content.
 * - Undo of an inline Announce: the boost itself (the Announce's id) goes,
 *   never the boosted post.
 * - Undo of an inline Create: the created post (its object's id, else the
 *   Create's id) goes.
 * - Any other Undo (Like, Follow, Block, ...) removes no content and gets
 *   none. An Undo that names its object by id alone does not say what it
 *   withdraws, so it gets none either.
 *
 * Returns null when no tombstone is due; otherwise the object id (which may be
 * undefined for a Delete with no usable object, as before).
 */
export function contentRemovalTombstone(activity: unknown): { objectId: string | undefined } | null {
  if (!isRecord(activity)) return null;
  const type = activity["type"];
  if (activityHasType(type, "Delete")) {
    return { objectId: refOfValue(activity["object"]) ?? undefined };
  }
  if (!activityHasType(type, "Undo")) return null;
  const inner = activity["object"];
  if (!isRecord(inner)) return null;
  if (activityHasType(inner["type"], "Announce")) {
    return { objectId: refOfValue(inner) ?? undefined };
  }
  if (activityHasType(inner["type"], "Create")) {
    return { objectId: refOfValue(inner["object"]) ?? refOfValue(inner) ?? undefined };
  }
  return null;
}

function coerceStringArray(value: unknown): string[] {
  const values = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return values
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim());
}

/**
 * Extract the full set of addressee URIs from an AP activity, inspecting
 * to/cc/bto/bcc/audience on the top-level activity AND on the nested object
 * (needed to classify Undo{Flag} where the inner object carries the original
 * Flag's recipients).
 *
 * Public-collection sentinel URIs are excluded — they are visibility signals,
 * not deliverable inboxes.
 */
function extractActivityRecipients(activity: unknown): Set<string> {
  const uris = new Set<string>();
  const publicSentinels = new Set([
    "https://www.w3.org/ns/activitystreams#Public",
    "as:Public",
    "Public",
  ]);

  function collectFrom(node: unknown): void {
    if (!isRecord(node)) return;
    for (const field of ["to", "cc", "bto", "bcc", "audience"]) {
      const val = node[field];
      const items = Array.isArray(val) ? val : val !== undefined && val !== null ? [val] : [];
      for (const item of items) {
        if (typeof item === "string" && item.length > 0 && !publicSentinels.has(item)) {
          uris.add(item);
        }
      }
    }
  }

  collectFrom(activity);
  // Also inspect the nested object for Undo correlation.
  if (isRecord(activity) && activity["object"] !== undefined) {
    collectFrom(activity["object"]);
  }

  return uris;
}

/**
 * Count unique addressees in an ActivityPub activity's addressing fields.
 *
 * Well-known public-collection URIs are excluded because they are not real
 * recipients — they signal public visibility, not a deliverable inbox.
 *
 * Returns:
 *   total — all unique, non-public addressee URIs across to/cc/bto/bcc.
 *   local — subset whose hostname exactly matches localDomain.
 */
function countActivityRecipients(
  activity: unknown,
  localDomain: string,
): { total: number; local: number } {
  if (!isRecord(activity)) return { total: 0, local: 0 };

  const uris = new Set<string>();
  for (const field of ["to", "cc", "bto", "bcc"]) {
    const val = activity[field];
    if (typeof val === "string") {
      uris.add(val);
    } else if (Array.isArray(val)) {
      for (const v of val) {
        if (typeof v === "string") uris.add(v);
      }
    }
  }

  // Public collection URI and its short-form alias are not real recipients.
  uris.delete("https://www.w3.org/ns/activitystreams#Public");
  uris.delete("Public");

  let local = 0;
  for (const uri of uris) {
    try {
      if (new URL(uri).hostname === localDomain) local++;
    } catch {
      // skip non-URI strings (e.g. relative paths, malformed values)
    }
  }
  return { total: uris.size, local };
}

function normaliseTextSnippet(value: unknown, maxLen = 1_000): string | undefined {
  if (typeof value !== "string") return undefined;
  const stripped = value
    .replace(/<!--(?:.|\n|\r)*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return undefined;
  return stripped.slice(0, maxLen);
}

function extractReasonFromFlagActivity(activity: Record<string, unknown>): string | undefined {
  for (const candidate of [activity["summary"], activity["content"], activity["name"]]) {
    const normalized = normaliseTextSnippet(candidate);
    if (normalized) return normalized;
  }
  return undefined;
}

function inferReportReasonType(reason: string | undefined): "spam" | "harassment" | "other" {
  const normalized = String(reason || "").toLowerCase();
  if (!normalized) return "other";
  if (/\b(spam|scam|bot|phishing)\b/.test(normalized)) {
    return "spam";
  }
  if (/\b(harass|abuse|threat|stalk|bully)\b/.test(normalized)) {
    return "harassment";
  }
  return "other";
}

function buildActorRef(params: {
  canonicalAccountId?: string | null;
  did?: string | null;
  webId?: string | null;
  activityPubActorUri?: string | null;
  handle?: string | null;
}) {
  return {
    canonicalAccountId: params.canonicalAccountId ?? null,
    did: params.did ?? null,
    webId: params.webId ?? null,
    activityPubActorUri: params.activityPubActorUri ?? null,
    handle: params.handle ?? null,
  };
}

function buildObjectRefFromUri(uri: string) {
  return {
    canonicalObjectId: uri,
    activityPubObjectId: uri,
    canonicalUrl: uri,
  };
}

function collectReportedItems(value: unknown): Array<string | Record<string, unknown>> {
  const values = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return values.filter(
    (entry): entry is string | Record<string, unknown> =>
      (typeof entry === "string" && entry.trim().length > 0) || isRecord(entry),
  );
}

function collectPossibleActorUris(value: unknown, depth = 0): string[] {
  if (!isRecord(value) || depth > 2) return [];

  const out = new Set<string>();
  const id = typeof value["id"] === "string" ? value["id"].trim() : "";
  if (id && looksLikeActorType(value["type"])) {
    out.add(id);
  }

  for (const key of ["actor", "attributedTo"]) {
    for (const candidate of coerceStringArray(value[key])) {
      out.add(candidate);
    }
    const nestedValues = Array.isArray(value[key]) ? value[key] : [value[key]];
    for (const nested of nestedValues) {
      if (isRecord(nested) && typeof nested["id"] === "string") {
        out.add(String(nested["id"]).trim());
      }
    }
  }

  if (value["object"] !== undefined) {
    for (const nested of collectReportedItems(value["object"])) {
      if (typeof nested === "string") {
        if (looksLikeActorUriString(nested)) out.add(nested);
      } else {
        for (const nestedUri of collectPossibleActorUris(nested, depth + 1)) {
          out.add(nestedUri);
        }
      }
    }
  }

  return [...out].filter((entry) => {
    try {
      const parsed = new URL(entry);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  });
}



/** What became of a relay Announce: hydrated, refused (publish nothing), or left as it came (null). */
type RelayHydrationResult =
  | { activity: Record<string, unknown>; meta: ActivityEventMeta; suppressed?: false; retry?: false }
  | { suppressed: true; retry?: false }
  | { suppressed: true; retry: true }
  | null;
const RELAY_HYDRATION_SUPPRESSED = { suppressed: true } as const;
const RELAY_HYDRATION_RETRY = { suppressed: true, retry: true } as const;
/** Waits before each later try at a relay post whose origin was slow or busy. */
const RELAY_HYDRATION_RETRY_DELAYS_MS = [60_000, 5 * 60_000] as const;
/** Relay posts waiting for a later try, per process; more are dropped, as a relay post is best effort. */
const RELAY_HYDRATION_MAX_PENDING_RETRIES = 500;

/** What the sidecar-actor path needs to finish a relayed post, now or on a later try. */
interface SidecarActorDelivery {
  activity: any;
  verifiedActorUri: string;
  envelope: InboundEnvelope;
  activityType: string;
  isPublic: boolean;
  searchEventMeta: ActivityEventMeta | undefined;
  recipientCounts: { total: number; local: number };
  runProviderEffects: boolean;
  attempt: number;
}

export class InboundWorker {
  private queue: RedisStreamsQueue;
  private redpanda: RedPandaProducer;
  private config: InboundWorkerConfig;
  private adapter: FederationRuntimeAdapter;
  private isRunning = false;
  private activeJobs = 0;
  private readonly handlerProgress = new HandlerProgress();
  private readonly keyDocumentLoader: InboundKeyDocumentLoader;

  getHandlerProgress() { return this.handlerProgress.snapshot(); }

  constructor(
    queue: RedisStreamsQueue,
    redpanda: RedPandaProducer,
    config: InboundWorkerConfig
  ) {
    this.queue = queue;
    this.redpanda = redpanda;
    this.config = config;
    this.adapter = config.fedifyRuntimeIntegrationEnabled
      ? (config.adapter ?? NoopFederationRuntimeAdapter)
      : NoopFederationRuntimeAdapter;
    this.keyDocumentLoader = new InboundKeyDocumentLoader({
      cache: {
        get: (url) => this.queue.getCachedActorDoc(url),
        set: (url, document, ttlSeconds) => this.queue.cacheActorDoc(url, document, ttlSeconds),
      },
      userAgent: config.userAgent,
      timeoutMs: config.requestTimeoutMs,
      maxResponseBytes: REMOTE_DOCUMENT_MAX_BYTES,
      ...(config.actorCacheTtlMs !== undefined ? { cacheTtlMs: config.actorCacheTtlMs } : {}),
      ...(config.keyFetchSigner ? { signer: config.keyFetchSigner } : {}),
      ...(config.keyFetchInstanceActorUri ? { instanceActorUri: config.keyFetchInstanceActorUri } : {}),
    });
    // The later look at a first post: its thread, as when someone opens it.
    const backfill = config.conversationBackfillService;
    if (config.conversationRecheck && backfill) {
      const recheck = config.conversationRecheck;
      recheck.register("ap", async (postId) => {
        const result = await backfill.trigger({ postId, includeNewThreads: true }, this.conversationBackfillSink(`recheck:${postId}`));
        // A reply in a conversation that starts here, whose first pass had to wait, gets its later look as well.
        if (result?.threadKey && result.threadKey !== postId && backfill.isLocal(result.threadKey)) void recheck.schedule("ap", postId);
        // Cooldown is a deferral rather than successful completion. Retry
        // transient incomplete passes under the existing bounded recheck
        // policy. Only a fenced, persisted public frontier permits retrying a
        // truncated page chain; do not repeatedly restart a legacy prefix.
        return apBackfillRecheckOutcome(result, DEFAULT_CONVERSATION_BACKFILL_LIMITS.threadCooldownSeconds);
      });
    }
  }

  /**
   * Invoke a FederationRuntimeAdapter hook inside a noop-safe circuit-breaker.
   * Errors thrown by the adapter are logged and swallowed — they must never
   * affect the calling business-logic path.
   */
  private async callAdapter(
    hook: "onInboundVerified",
    input: NonNullable<Parameters<NonNullable<FederationRuntimeAdapter["onInboundVerified"]>>[0]>
  ): Promise<void> {
    if (!this.adapter.enabled) return;
    const fn = this.adapter[hook];
    if (!fn) return;
    try {
      await fn.call(this.adapter, input);
    } catch (err: any) {
      logger.warn("FederationRuntimeAdapter hook threw (swallowed)", {
        hook,
        error: err.message,
      });
    }
  }

  /** Call atProjection.projectToCanonical fault-isolated. */
  private async invokeAtProjection(
    activity: unknown,
    actorUri: string,
    envelopeId: string,
  ): Promise<void> {
    if (!this.config.atProjection) return;
    try {
      await this.config.atProjection.projectToCanonical(activity, actorUri);
    } catch (err: any) {
      logger.warn("AT projection failed (swallowed)", {
        envelopeId,
        error: err.message,
      });
    }
  }

  /**
   * Publish the tombstone a content-removing activity needs (see
   * contentRemovalTombstone), fault-isolated like the stream publications.
   */
  private async publishContentRemovalTombstone(
    activity: unknown,
    actorUri: string,
    envelopeId: string,
  ): Promise<boolean> {
    const tombstone = contentRemovalTombstone(activity);
    if (!tombstone) return false;
    try {
      await this.redpanda.publishTombstone({
        activityId: String((activity as Record<string, unknown>)["id"] ?? ""),
        objectId: tombstone.objectId,
        actorUri,
        deletedAt: Date.now(),
      });
      return true;
    } catch (err: any) {
      logger.error("Failed to publish tombstone", {
        envelopeId,
        error: err?.message ?? String(err),
      });
      return false;
    }
  }

  /** Call canonicalPublisher.publish fault-isolated. */
  private async invokeCanonicalPublisher(
    event: unknown,
    envelopeId: string,
  ): Promise<boolean> {
    if (!this.config.canonicalPublisher) return false;
    try {
      await this.config.canonicalPublisher.publish(event);
      return true;
    } catch (err: any) {
      logger.warn("Canonical publisher failed (swallowed)", {
        envelopeId,
        error: err.message,
      });
      return false;
    }
  }

  private isFlagActivity(activity: unknown): activity is Record<string, unknown> {
    return this.normalizeActivityType((activity as Record<string, unknown> | null)?.["type"]) === "Flag";
  }

  /**
   * Returns true when the activity is an Undo wrapping a Flag object.
   * Checks both the string form ("Undo" + object.type "Flag") and the
   * case where the nested object is only referenced by URI (unresolved).
   */
  private isUndoOfFlagActivity(activity: unknown): boolean {
    if (!isRecord(activity)) return false;
    if (this.normalizeActivityType(activity["type"]) !== "Undo") return false;

    const obj = activity["object"];
    // Inline object with explicit type
    if (isRecord(obj)) {
      return this.normalizeActivityType(obj["type"]) === "Flag";
    }
    // URI-only reference: we cannot know for certain — treat as generic Undo.
    // The ActivityPods backend will correlate by originalFlagId lookup anyway
    // when eventType is "UndoFlag", but we only claim it's an UndoFlag when
    // we can confirm the wrapped object type here.
    return false;
  }

  /**
   * Returns true when the activity type is Accept or Reject.
   */
  private isAcceptOrRejectActivity(activity: unknown): activity is Record<string, unknown> {
    if (!isRecord(activity)) return false;
    const t = this.normalizeActivityType(activity["type"]);
    return t === "Accept" || t === "Reject";
  }

  /**
   * Returns true when the inbound activity is directed at the provider actor —
   * either because the envelope arrived on a provider inbox path, or because
   * the activity's addressing fields contain a known provider actor URI.
   *
   * Classification inspects to/cc/bto/bcc/audience on both the top-level
   * activity and the nested object (for Undo{Flag} correlation).
   */
  private isProviderDirectedActivity(activity: unknown, envelopePath: string): boolean {
    const { providerActorInboxPaths, providerActorUris } = this.config;
    if (!providerActorInboxPaths && !providerActorUris) return false;

    // Fast path: envelope was delivered directly to a provider inbox path.
    if (providerActorInboxPaths?.has(envelopePath)) return true;

    // Slow path: shared inbox delivery — classify by recipient URIs.
    if (providerActorUris && providerActorUris.size > 0) {
      const recipients = extractActivityRecipients(activity);
      for (const uri of recipients) {
        if (providerActorUris.has(uri)) return true;
      }
    }

    return false;
  }

  /**
   * Extract the object URI from an Undo activity for Undo{Flag} correlation.
   * Returns null when the object field is absent or not a string/record-with-id.
   */
  private extractUndoObjectId(activity: Record<string, unknown>): string | null {
    const obj = activity["object"];
    if (typeof obj === "string" && obj.trim().length > 0) return obj.trim();
    if (isRecord(obj) && typeof obj["id"] === "string" && obj["id"].trim().length > 0) {
      return obj["id"].trim();
    }
    return null;
  }

  /**
   * Forward a non-Flag provider-directed activity to ActivityPods via the
   * provider inbox event client.
   *
   * Returns true when ActivityPods accepted (or permanently rejected) the
   * event — the caller should ACK the message.
   * Returns false when a transient error occurred — the caller must NOT ACK
   * so XAUTOCLAIM retries the message.
   */
  private async forwardProviderInboxEvent(
    activity: Record<string, unknown>,
    verifiedActorUri: string,
    envelopePath: string,
    receivedAt: string,
  ): Promise<boolean> {
    const client = this.config.providerInboxEventClient;
    if (!client) return false;

    const activityId = typeof activity["id"] === "string" && activity["id"].trim().length > 0
      ? activity["id"].trim()
      : null;
    const activityType = this.normalizeActivityType(activity["type"]);

    if (this.isUndoOfFlagActivity(activity)) {
      const originalFlagId = this.extractUndoObjectId(activity);
      return client.sendUndoFlag({
        activityId: activityId ?? "",
        actorUri: verifiedActorUri,
        originalFlagId: originalFlagId ?? "",
        envelopePath,
        receivedAt,
        rawActivity: activity,
      });
    }

    if (this.isAcceptOrRejectActivity(activity)) {
      const objectId =
        typeof activity["object"] === "string" ? activity["object"].trim() :
        isRecord(activity["object"]) && typeof activity["object"]["id"] === "string"
          ? activity["object"]["id"].trim()
          : null;
      return client.sendAcceptReject({
        activityId: activityId ?? "",
        actorUri: verifiedActorUri,
        activityType: activityType as "Accept" | "Reject",
        objectId: objectId || null,
        envelopePath,
        receivedAt,
        rawActivity: activity,
      });
    }

    return client.sendGenericEvent({
      activityId,
      actorUri: verifiedActorUri,
      activityType,
      envelopePath,
      receivedAt,
      rawActivity: activity,
    });
  }

  private buildFlagModerationCaseDedupeKey(
    activity: Record<string, unknown>,
    actorUri: string,
    inboxPath: string,
    reportedUris: string[],
    reason?: string,
  ): string {
    const activityId = typeof activity["id"] === "string" ? activity["id"].trim() : "";
    const seed = JSON.stringify({
      type: "Flag",
      actorUri,
      inboxPath,
      activityId,
      reason: reason ?? "",
      reportedUris: [...reportedUris].sort(),
    });
    return createHash("sha256").update(seed).digest("hex");
  }

  private async captureFlagModerationCase(
    activity: Record<string, unknown>,
    envelope: InboundEnvelope,
    actorUri: string,
  ): Promise<{ caseId: string; deduped: boolean } | null> {
    const store = this.config.getModerationBridgeStore?.() ?? null;
    if (!store) {
      logger.warn("Inbound ActivityPub Flag received without moderation bridge store; report dropped", {
        envelopeId: envelope.envelopeId,
        actorUri,
      });
      return null;
    }

    const reason = extractReasonFromFlagActivity(activity);
    const reportedItems = collectReportedItems(activity["object"]);
    const reportedUris = new Set<string>();
    const reportedActorUris = new Set<string>();

    for (const item of reportedItems) {
      if (typeof item === "string") {
        reportedUris.add(item);
        if (looksLikeActorUriString(item)) {
          reportedActorUris.add(item);
        }
        continue;
      }

      if (typeof item["id"] === "string" && item["id"].trim().length > 0) {
        reportedUris.add(item["id"].trim());
      }

      for (const candidate of collectPossibleActorUris(item)) {
        reportedActorUris.add(candidate);
      }
    }

    const dedupeKey = this.buildFlagModerationCaseDedupeKey(
      activity,
      actorUri,
      envelope.path,
      [...reportedUris],
      reason,
    );
    const existing = await store.findCaseByDedupeKey(dedupeKey);
    if (existing) {
      return { caseId: existing.id, deduped: true };
    }

    const recipientActorUri = this.deriveLocalActorUriFromInboxPath(envelope.path) ?? undefined;
    const sourceActorWebId = this.config.resolveWebIdForActorUri
      ? await this.config.resolveWebIdForActorUri(actorUri).catch(() => null)
      : null;
    const recipientWebId = recipientActorUri && this.config.resolveWebIdForActorUri
      ? await this.config.resolveWebIdForActorUri(recipientActorUri).catch(() => null)
      : null;
    const createdAtRaw =
      typeof activity["published"] === "string"
        ? activity["published"].trim()
        : typeof activity["updated"] === "string"
          ? activity["updated"].trim()
          : "";
    const createdAt =
      createdAtRaw && !Number.isNaN(Date.parse(createdAtRaw))
        ? new Date(createdAtRaw).toISOString()
        : undefined;

    const normalizedReportedUris = [...reportedUris];
    const normalizedReportedActorUris = [...reportedActorUris];
    const subject =
      normalizedReportedActorUris.length > 0
        ? {
            kind: "account" as const,
            actor: buildActorRef({
              activityPubActorUri: normalizedReportedActorUris[0],
            }),
            authoritativeProtocol: "ap" as const,
          }
        : {
            kind: "object" as const,
            object: buildObjectRefFromUri(normalizedReportedUris[0] || `urn:activitypub:flag:${dedupeKey}`),
            owner: null,
            authoritativeProtocol: "ap" as const,
          };
    const evidenceObjectRefs = normalizedReportedUris
      .filter((uri) => !(subject.kind === "account" && subject.actor.activityPubActorUri === uri))
      .map((uri) => buildObjectRefFromUri(uri));
    const receivedAt = new Date(envelope.receivedAt || Date.now()).toISOString();

    const moderationCase = {
      id: randomUUID(),
      source: "activitypub-flag" as const,
      protocol: "ap" as const,
      ...(typeof activity["id"] === "string" && activity["id"].trim().length > 0
        ? { activityId: activity["id"].trim() }
        : {}),
      dedupeKey,
      reporter: buildActorRef({
        canonicalAccountId: sourceActorWebId,
        webId: sourceActorWebId,
        activityPubActorUri: actorUri,
      }),
      inboxPath: envelope.path,
      recipient: {
        webId: recipientWebId,
        activityPubActorUri: recipientActorUri ?? null,
      },
      reasonType: inferReportReasonType(reason),
      ...(reason ? { reason } : {}),
      subject,
      evidenceObjectRefs,
      ...(createdAt ? { createdAt } : {}),
      receivedAt,
      status: "open" as const,
      relatedDecisionIds: [],
      canonicalEvent: {
        status: "pending" as const,
      },
    };

    await store.addCase(moderationCase);
    const sourceEventId =
      typeof activity["id"] === "string" && activity["id"].trim().length > 0
        ? activity["id"].trim()
        : `activitypub:flag:${dedupeKey}`;
    const reportIntent = createCanonicalReportCreateIntent({
      sourceProtocol: "activitypub",
      sourceEventId,
      sourceAccountRef: buildActorRef({
        canonicalAccountId: sourceActorWebId,
        webId: sourceActorWebId,
        activityPubActorUri: actorUri,
      }),
      reporterWebId: sourceActorWebId,
      subject,
      reasonType: moderationCase.reasonType,
      reason: moderationCase.reason,
      evidenceObjectRefs,
      createdAt: createdAt ?? receivedAt,
      observedAt: receivedAt,
    });

    const published = await this.invokeCanonicalPublisher(reportIntent, envelope.envelopeId);
    if (published) {
      await store.patchCase(moderationCase.id, {
        canonicalEvent: {
          status: "published",
          canonicalIntentId: reportIntent.canonicalIntentId,
          lastAttemptAt: receivedAt,
          publishedAt: receivedAt,
        },
      });
    } else {
      await store.patchCase(moderationCase.id, {
        canonicalEvent: {
          status: "failed",
          canonicalIntentId: reportIntent.canonicalIntentId,
          lastAttemptAt: receivedAt,
          lastError: "canonical_publish_failed",
        },
      }).catch(() => undefined);
    }

    return { caseId: moderationCase.id, deduped: false };
  }

  /**
   * Start the worker loop
   */
  async start(): Promise<void> {
    this.isRunning = true;
    this.stopping = false;
    logger.info("Inbound worker started", {
      concurrency: this.config.concurrency,
      fedifyRuntimeIntegrationEnabled: this.config.fedifyRuntimeIntegrationEnabled,
    });

    for await (const { messageId, envelope } of this.queue.consumeInbound()) {
      if (!this.isRunning) break;

      // Respect concurrency limit
      while (this.isRunning && this.activeJobs >= this.config.concurrency) {
        await this.sleep(100);
      }
      // The read may already be pending in Valkey. Leave it unacknowledged
      // for recovery rather than dispatching new work during shutdown.
      if (!this.isRunning) break;

      // Process envelope (don't await - run concurrently)
      this.handlerProgress.observe(() => this.processEnvelope(messageId, envelope)).catch(err => {
        logger.error("Unhandled error in envelope processing", { 
          envelopeId: envelope.envelopeId, 
          error: err.message 
        });
      });
    }

    // Drain any in-flight jobs before returning so callers (and tests) can
    // safely assert on side-effects produced by processEnvelope.
    while (this.activeJobs > 0) {
      await this.sleep(10);
    }
  }

  /**
   * Stop the worker gracefully
   */
  async stop(): Promise<void> {
    this.isRunning = false;
    // Relay posts waiting for a later try are best effort: a stopping worker drops them, and schedules no more.
    this.stopping = true;
    for (const timer of this.relayRetryTimers) clearTimeout(timer);
    this.relayRetryTimers.clear();
    this.pendingRelayRetries = 0;
    
    const timeout = Date.now() + 30000;
    while ((this.activeJobs > 0 || this.runningRelayRetries.size > 0) && Date.now() < timeout) {
      await this.sleep(100);
    }
    
    logger.info("Inbound worker stopped", { remainingJobs: this.activeJobs, remainingRelayRetries: this.runningRelayRetries.size });
  }

  getConcurrency(): number {
    return this.config.concurrency;
  }

  setConcurrency(nextConcurrency: number): void {
    const normalized = Math.max(1, Math.floor(nextConcurrency));
    if (normalized === this.config.concurrency) return;

    const previous = this.config.concurrency;
    this.config.concurrency = normalized;
    logger.info("Inbound worker concurrency updated", {
      previous,
      next: normalized,
    });
  }

  /**
   * Process a single inbound envelope
   */
  protected async processEnvelope(messageId: string, envelope: InboundEnvelope): Promise<void> {
    this.activeJobs++;

    try {
      // Step 0: Honour delayed retry — re-enqueue and ack if not yet due.
      if (envelope.notBeforeMs > 0 && Date.now() < envelope.notBeforeMs) {
        await this.queue.enqueueInbound(envelope);
        await this.queue.ack("inbound", messageId);
        return;
      }

      // Capability gate check (defense-in-depth: HTTP route also checks, but worker
      // runs independently and capability state may change after enqueue time)
      if (this.config.capabilityGate) {
        const gate = this.config.capabilityGate("ap.federation.ingress");
        if (!gate.allowed) {
          await this.queue.moveToDlq("inbound", envelope, gate.message || `Capability denied: ${gate.reasonCode || "feature_disabled"}`);
          await this.queue.ack("inbound", messageId);
          logger.warn("Inbound processing skipped by capability gate", {
            envelopeId: envelope.envelopeId,
            capabilityId: "ap.federation.ingress",
            reasonCode: gate.reasonCode,
          });
          return;
        }
      }

      // Step 1: Parse the activity
      let activity: any;
      try {
        activity = JSON.parse(envelope.body);
      } catch (err) {
        await this.queue.moveToDlq("inbound", envelope, "Invalid JSON body");
        await this.queue.ack("inbound", messageId);
        logger.warn("Invalid JSON in inbound envelope", { envelopeId: envelope.envelopeId });
        return;
      }

      // Step 2: Basic activity validation
      const activityType = this.normalizeActivityType(activity?.type);
      metrics.inboundActivityPubActivities.inc({ stage: "received", activity_type: activityType });

      if (!activity.type || !activity.actor) {
        metrics.inboundActivityPubActivities.inc({ stage: "rejected", activity_type: activityType });
        await this.queue.moveToDlq("inbound", envelope, "Missing required activity fields");
        await this.queue.ack("inbound", messageId);
        logger.warn("Invalid activity structure", { envelopeId: envelope.envelopeId });
        return;
      }

      // Step 3: Resolve the verified actor, trusting only envelopes that were
      // verified by the enabled Fedify ingress path before they entered Redis.
      // Origin reconciliation's Update/Delete has no signature: it stands only
      // when the post's origin, read again here, confirms it.
      let originReconciled: { authorUri: string; counts: OriginEngagementCounts | null; objectId: string } | null = null;
      let verifiedActorUri: string | null;
      if (envelope.headers["x-origin-reconciliation"] === "true" && !envelope.verification) {
        const confirmed = await this.confirmOriginReconciliation(activity);
        if (!confirmed.ok && confirmed.transient && envelope.attempt < 4) {
          // The origin couldn't be read just now (rate limit, timeout, 5xx):
          // try again later rather than lose the edit or delete.
          const nextAttempt = envelope.attempt + 1;
          await this.queue.enqueueInbound({ ...envelope, attempt: nextAttempt, notBeforeMs: Date.now() + backoffMs(nextAttempt) });
          await this.queue.ack("inbound", messageId);
          return;
        }
        if (!confirmed.ok) {
          metrics.inboundActivityPubActivities.inc({ stage: "rejected", activity_type: activityType });
          await this.queue.moveToDlq("inbound", envelope, `Origin reconciliation not confirmed: ${confirmed.reason}`);
          await this.queue.ack("inbound", messageId);
          logger.info("Origin reconciliation not confirmed by origin", {
            envelopeId: envelope.envelopeId,
            reason: confirmed.reason,
          });
          return;
        }
        activity = confirmed.activity;
        originReconciled = { authorUri: confirmed.authorUri, counts: confirmed.counts, objectId: confirmed.objectId };
        verifiedActorUri = confirmed.authorUri;
      } else {
        verifiedActorUri = await this.resolveVerifiedActorUri(messageId, envelope, activity);
      }
      if (!verifiedActorUri) {
        return;
      }

      // Step 3.5: FEP-8fcf — process Collection-Synchronization header if present.
      // Fire-and-forget: errors are swallowed so they never block activity processing.
      const collectionSyncHeader = envelope.headers[COLLECTION_SYNC_HEADER];
      if (
        collectionSyncHeader &&
        this.config.followersSyncService &&
        this.config.followersSyncSigningClient
      ) {
        const syncService = this.config.followersSyncService;
        const syncSigningClient = this.config.followersSyncSigningClient;
        // Derive the local actor URI from the inbox path so we can sign the
        // authenticated GET to the remote partial collection URL.
        const localActorUri = this.deriveLocalActorUriFromInboxPath(envelope.path);
        if (localActorUri) {
          // Fetch the sender's actor document to get their followers collection URI.
          // We already have it in cache from signature verification above.
          this.fetchActorDocument(verifiedActorUri).then((actorDoc) => {
            if (!actorDoc || typeof actorDoc !== "object") return;
            return syncService.processInboundSyncHeader(
              collectionSyncHeader,
              verifiedActorUri,
              actorDoc as Record<string, unknown>,
              syncSigningClient,
              localActorUri,
            );
          }).catch((err: Error) => {
            logger.warn("[fep8fcf] inbound sync header processing failed (swallowed)", {
              envelopeId: envelope.envelopeId,
              error: err.message,
            });
          });
        }
      }

      // Step 3.5b: Domain block check — reject activities from blocked domains.
      {
        const actorDomain = extractDomain(verifiedActorUri);
        if (actorDomain) {
          const blocked = await this.queue.isDomainBlocked(actorDomain);
          if (blocked) {
            metrics.inboundActivityPubActivities.inc({ stage: "domain_blocked", activity_type: activityType });
            await this.queue.ack("inbound", messageId);
            logger.info("Activity from blocked domain discarded", {
              envelopeId: envelope.envelopeId,
              actorDomain,
            });
            return;
          }
        }
      }

      // Step 3.55: A post the provider's moderators took down is not accepted again, whether it comes back as a
      // Create, an edit or a boost. Its Delete still passes.
      if (this.config.isRemovedObject && (activityType === "Create" || activityType === "Update" || activityType === "Announce")) {
        const object = (activity as Record<string, unknown>)["object"];
        const objectId =
          typeof object === "string"
            ? object
            : object && typeof object === "object" && typeof (object as Record<string, unknown>)["id"] === "string"
              ? ((object as Record<string, unknown>)["id"] as string)
              : null;
        if (objectId && (await this.config.isRemovedObject(objectId).catch(() => false))) {
          metrics.inboundActivityPubActivities.inc({ stage: "moderator_removed", activity_type: activityType });
          await this.queue.ack("inbound", messageId);
          logger.info("Activity on a post taken down by moderators discarded", {
            envelopeId: envelope.envelopeId,
            activityType,
          });
          return;
        }
      }

      // Step 3.6: Subject-specific ActivityPub policy check. This is the real
      // inbound enforcement path for provider-managed AP moderation rules.
      {
        const actorWebId = this.config.resolveWebIdForActorUri
          ? await this.config.resolveWebIdForActorUri(verifiedActorUri).catch(() => null)
          : null;
        const subjectPolicyDecision = await evaluateActivityPubSubjectPolicy(
          this.config.getMrfAdminStore?.() ?? null,
          {
            activityId: typeof activity.id === "string" ? activity.id : envelope.envelopeId,
            actorUri: verifiedActorUri,
            actorWebId: actorWebId ?? undefined,
            originHost: extractDomain(verifiedActorUri) ?? undefined,
            visibility: this.determineVisibility(activity),
          },
          { requestId: envelope.envelopeId },
        );

        if (
          subjectPolicyDecision &&
          (subjectPolicyDecision.appliedAction === "filter" || subjectPolicyDecision.appliedAction === "reject")
        ) {
          metrics.inboundActivityPubActivities.inc({
            stage: subjectPolicyDecision.appliedAction === "reject"
              ? "subject_policy_reject"
              : "subject_policy_filter",
            activity_type: activityType,
          });
          await this.queue.ack("inbound", messageId);
          logger.info("Inbound activity discarded by ActivityPub subject policy", {
            envelopeId: envelope.envelopeId,
            actorUri: verifiedActorUri,
            action: subjectPolicyDecision.appliedAction,
            matchedOn: subjectPolicyDecision.matchedOn,
            matchedValue: subjectPolicyDecision.matchedValue,
            traceId: subjectPolicyDecision.traceId,
          });
          return;
        }
      }

      // Step 3.62: Spam detection — actor reputation, content fingerprint, domain reputation.
      if (this.config.spamEvaluator) {
        const actorDoc = await this.fetchActorDocument(verifiedActorUri).catch(() => null);
        const spamDecision = await this.config.spamEvaluator.evaluateAp({
          activityId: typeof activity.id === "string" ? activity.id : envelope.envelopeId,
          actorUri: verifiedActorUri,
          actorDocument: actorDoc,
          activity: activity as Record<string, unknown>,
          originHost: extractDomain(verifiedActorUri) ?? undefined,
          visibility: this.determineVisibility(activity),
          requestId: envelope.envelopeId,
        });

        if (
          spamDecision &&
          (spamDecision.appliedAction === "filter" || spamDecision.appliedAction === "reject")
        ) {
          metrics.inboundActivityPubActivities.inc({
            stage: spamDecision.appliedAction === "reject" ? "spam_reject" : "spam_filter",
            activity_type: activityType,
          });
          await this.queue.ack("inbound", messageId);
          logger.info("Inbound activity discarded by spam evaluator", {
            envelopeId: envelope.envelopeId,
            actorUri: verifiedActorUri,
            moduleId: spamDecision.moduleId,
            action: spamDecision.appliedAction,
            traceId: spamDecision.traceId,
          });
          return;
        }
      }

      // Step 3.75: Flag activities → moderation store (own dedup); all others →
      // durable Redis idempotency guard, then in-process Set (tests only).
      if (this.isFlagActivity(activity)) {
        const moderationCase = await this.captureFlagModerationCase(activity, envelope, verifiedActorUri);
        const stage = moderationCase
          ? moderationCase.deduped
            ? "flag_case_deduped"
            : "flag_case_stored"
          : "flag_case_dropped";
        metrics.inboundActivityPubActivities.inc({ stage, activity_type: activityType });
        await this.queue.ack("inbound", messageId);
        logger.info("Inbound ActivityPub Flag stored as moderation case", {
          envelopeId: envelope.envelopeId,
          actorUri: verifiedActorUri,
          caseId: moderationCase?.caseId ?? null,
          deduped: moderationCase?.deduped ?? false,
        });
        return;
      }

      // Step 3.76: Non-Flag provider-directed activities.
      //
      // Runs BEFORE the Redis idempotency guard so that a transient ActivityPods
      // failure (return false from forwardProviderInboxEvent) does NOT ACK the
      // message.  If ActivityPods is down and we had claimed the activityId first,
      // the subsequent XAUTOCLAIM retry would be silently dropped as a duplicate.
      //
      // The client itself is idempotent on the ActivityPods side (keyed by
      // activityId), so duplicate delivery on retry is safe.
      if (
        this.config.providerInboxEventClient &&
        this.isProviderDirectedActivity(activity, envelope.path)
      ) {
        const receivedAt =
          typeof envelope.receivedAt === "string"
            ? envelope.receivedAt
            : new Date(envelope.receivedAt as number).toISOString();

        const accepted = await this.forwardProviderInboxEvent(
          activity,
          verifiedActorUri,
          envelope.path,
          receivedAt,
        );

        if (!accepted) {
          // Transient failure — do NOT ACK; XAUTOCLAIM will retry the message.
          metrics.inboundActivityPubActivities.inc({
            stage: "provider_inbox_event_retry",
            activity_type: activityType,
          });
          logger.warn("Provider inbox event forward failed (transient) — message will retry", {
            envelopeId: envelope.envelopeId,
            actorUri: verifiedActorUri,
            activityType,
          });
          return;
        }

        metrics.inboundActivityPubActivities.inc({
          stage: "provider_inbox_event_forwarded",
          activity_type: activityType,
        });
        await this.queue.ack("inbound", messageId);
        logger.info("Inbound provider-directed activity forwarded to ActivityPods", {
          envelopeId: envelope.envelopeId,
          actorUri: verifiedActorUri,
          activityType,
          path: envelope.path,
        });
        return;
      }

      if (activity.id) {
        const activityId = String(activity.id);

        // Durable Redis idempotency guard (production path — survives restarts).
        // Keyed per target inbox: the same activity delivered to two local inboxes is two
        // deliveries. A requeued envelope (attempt > 0) is this worker's own retry of a delivery
        // its first attempt already claimed, so it is not checked again.
        if (this.config.inboundIdempotencyGuard && envelope.attempt === 0) {
          const guard = this.config.inboundIdempotencyGuard;
          const isNew = guard.claimDeliveryIfNew
            ? await guard.claimDeliveryIfNew(activityId, envelope.path, envelope.envelopeId)
            : await guard.claimIfNew(activityId);
          if (!isNew) {
            metrics.inboundActivityPubActivities.inc({ stage: "duplicate", activity_type: activityType });
            await this.queue.ack("inbound", messageId);
            logger.debug("Duplicate inbound activity suppressed (Redis idempotency)", {
              envelopeId: envelope.envelopeId,
              activityId,
            });
            return;
          }
        }

        // In-process dedup (lightweight secondary guard, primarily for tests), also per inbox.
        const deliveryKey = `${activityId}\u0000${envelope.path}`;
        if (this.config.seenActivityIds && envelope.attempt === 0) {
          if (this.config.seenActivityIds.has(deliveryKey)) {
            await this.queue.ack("inbound", messageId);
            logger.debug("Duplicate activity suppressed by in-process idempotency gate", {
              activityId,
            });
            return;
          }
          this.config.seenActivityIds.add(deliveryKey);
        }
      }

      // Provider-wide work (Stream1/Stream2 publication, tombstones, AT projection, canonical
      // events, relay webhook, replies backfill) must happen once per activity, not once per local
      // inbox that receives it. Claimed lazily, only where that work runs, so a delivery that fails
      // before reaching it leaves the claim for its retry or for another inbox's copy.
      // A boost is also claimed by (actor, boosted object), unscoped: a remote server may send the
      // same semantic boost under different activity ids to different local inboxes, and the
      // per-inbox Announce claims below keep each forward, so this claim keeps the provider-wide
      // work to one copy. It is taken only after the activity-id claim succeeds.
      let providerEffectsClaim: Promise<boolean> | undefined;
      const shouldRunProviderEffects = (): Promise<boolean> => {
        if (!providerEffectsClaim) {
          const guard = this.config.inboundIdempotencyGuard;
          const idClaim =
            activity.id && guard?.claimDeliveryIfNew
              ? guard.claimIfNew(String(activity.id)).catch((err: Error) => {
                  logger.warn("Provider-wide claim failed; running provider-wide work anyway", {
                    envelopeId: envelope.envelopeId,
                    error: err.message,
                  });
                  return true;
                })
              : Promise.resolve(true);
          const announceGuard = this.config.announceAggregator;
          const boostedObjectId =
            activityType === "Announce" && announceGuard ? extractAnnounceObjectId(activity) : null;
          providerEffectsClaim =
            announceGuard && boostedObjectId
              ? idClaim.then(claimed =>
                  claimed
                    ? announceGuard.claimIfNew(verifiedActorUri, boostedObjectId).catch((err: Error) => {
                        logger.warn("Provider-wide boost claim failed; running provider-wide work anyway", {
                          envelopeId: envelope.envelopeId,
                          error: err.message,
                        });
                        return true;
                      })
                    : false,
                )
              : idClaim;
        }
        return providerEffectsClaim;
      };

      // Step 3.8: Provider-level Announce aggregation.
      // Deduplicates Announce (boost) activities at the (actor, boosted-object)
      // level within a 24-hour window.  This is separate from the activity-ID
      // idempotency guard — it suppresses re-deliveries that carry a new
      // activity ID for the same semantic boost, preventing duplicate forwards
      // to ActivityPods across sharedInbox paths, per-pod inbox retries, and
      // relay re-announcements.
      //
      // Activities with no resolvable object URI fall through unchanged: the
      // idempotency guard above already handles them by activity ID.
      if (activityType === "Announce" && this.config.announceAggregator && envelope.attempt === 0) {
        const objectId = extractAnnounceObjectId(activity);
        if (objectId) {
          const isNew = await this.config.announceAggregator.claimIfNew(verifiedActorUri, objectId, envelope.path);
          if (!isNew) {
            metrics.inboundActivityPubActivities.inc({ stage: "announce_aggregated", activity_type: activityType });
            await this.queue.ack("inbound", messageId);
            logger.debug("Provider-level Announce aggregated (duplicate suppressed)", {
              envelopeId: envelope.envelopeId,
              actorUri: verifiedActorUri,
              objectId,
            });
            return;
          }
        }
      }

      // Step 4: Check if activity is public
      const isPublic = this.isPublicActivity(activity);
      const baseSearchEventMeta = isPublic
        ? await this.buildPublicSearchEventMeta(activity, verifiedActorUri)
        : undefined;
      const searchEventMeta: ActivityEventMeta | undefined = baseSearchEventMeta && originReconciled
        ? {
            ...baseSearchEventMeta,
            originFetch: {
              objectId: originReconciled.objectId,
              authorUri: originReconciled.authorUri,
              fetchedAt: Date.now(),
              via: "origin-reconciliation",
              ...(originReconciled.counts ? { counts: originReconciled.counts } : {}),
            },
          }
        : baseSearchEventMeta;

      // Pre-compute recipient counts once for delivery metadata on Stream2 events.
      // Only meaningful for public activities; zero-fill otherwise.
      const recipientCounts = (isPublic && typeof this.config.domain === "string" && this.config.domain.length > 0)
        ? countActivityRecipients(activity, this.config.domain)
        : { total: 0, local: 0 };

      // Step 4.1: Detect sidecar-managed actors by actor URI.
      // Sidecar actors (e.g. https://<domain>/users/relay) take the Stream2
      // fast-path; ActivityPods never manages them. Only OUR origin counts:
      // a remote account that merely lives at /users/relay or /users/provider
      // on another server is an ordinary remote actor and must still reach
      // the local recipients it addressed. Without a configured domain we
      // cannot tell, so we fail safe and forward normally.
      const isSidecarActor = (() => {
        if (!this.config.sidecarActorPaths) return false;
        const localDomain = typeof this.config.domain === "string"
          ? this.config.domain.trim().toLowerCase()
          : "";
        if (localDomain.length === 0) return false;
        try {
          const actorUrl = new URL(verifiedActorUri);
          if (actorUrl.protocol !== "https:") return false;
          if (actorUrl.host.toLowerCase() !== localDomain && actorUrl.hostname.toLowerCase() !== localDomain) {
            return false;
          }
          return this.config.sidecarActorPaths.has(actorUrl.pathname);
        } catch {
          return false;
        }
      })();

      if (isSidecarActor) {
        metrics.inboundActivityPubActivities.inc({ stage: "sidecar_actor_uri", activity_type: activityType });
        await this.queue.ack("inbound", messageId);
        const runProviderEffects = await shouldRunProviderEffects();
        if (isPublic && runProviderEffects && !this.isLimitedPublicOrigin(activity, verifiedActorUri, activityType)) {
          try {
            await this.redpanda.publishToStream2({
              activity,
              actorUri: verifiedActorUri,
              receivedAt: envelope.receivedAt,
              path: envelope.path,
              meta: searchEventMeta,
              delivery: {
                forwarding: "bypassed",
                recipientCount: recipientCounts.total,
                localRecipientCount: recipientCounts.local,
              },
            });
          } catch (err: any) {
            logger.error("Failed to publish sidecar-actor activity to Stream2", {
              envelopeId: envelope.envelopeId,
              error: err.message,
            });
          }
        }
        // Canonical publisher (fault-isolated) for sidecar actor activities
        if (runProviderEffects) {
          await this.publishContentRemovalTombstone(activity, verifiedActorUri, envelope.envelopeId);
          await this.invokeCanonicalPublisher(
            { activity, actorUri: verifiedActorUri, isPublic, isPrivate: !isPublic, isLocal: false },
            envelope.envelopeId,
          );
        }
        logger.info("Inbound activity handled for sidecar actor (actor URI path)", {
          envelopeId: envelope.envelopeId,
          actorUri: verifiedActorUri,
          activityType,
        });
        return;
      }

      // Step 4.25: Detect locally-authored activities.
      // When a local actor (domain matches config.domain) appears on the inbound
      // path, route to Stream1 (not Stream2) and skip ActivityPods forwarding.
      const isLocalActor =
        typeof this.config.domain === "string" &&
        this.config.domain.length > 0 &&
        typeof verifiedActorUri === "string" &&
        extractDomain(verifiedActorUri) === this.config.domain.trim().toLowerCase();

      if (isLocalActor) {
        metrics.inboundActivityPubActivities.inc({ stage: "local_actor", activity_type: activityType });
        await this.queue.ack("inbound", messageId);
        const runProviderEffects = await shouldRunProviderEffects();
        if (isPublic && runProviderEffects) {
          try {
            await this.redpanda.publishToStream1({
              activity,
              actorUri: verifiedActorUri,
              receivedAt: envelope.receivedAt,
              path: envelope.path,
              meta: searchEventMeta,
            });
          } catch (err: any) {
            logger.error("Failed to publish local-actor activity to Stream1", {
              envelopeId: envelope.envelopeId,
              error: err.message,
            });
          }
        }
        // AT projection + canonical (fault-isolated) for local activities
        if (runProviderEffects) {
          await this.invokeAtProjection(activity, verifiedActorUri, envelope.envelopeId);
          const kind =
            activityType === "Update"
              ? "PostEdit"
              : activityType === "Delete" || activityType === "Undo"
                ? "PostDelete"
                : undefined;
          await this.invokeCanonicalPublisher(
            { activity, actorUri: verifiedActorUri, isPublic, isPrivate: !isPublic, isLocal: true, ...(kind ? { kind } : {}) },
            envelope.envelopeId,
          );
        }
        logger.info("Inbound activity handled for local actor (Stream1 path)", {
          envelopeId: envelope.envelopeId,
          path: envelope.path,
          activityType,
        });
        return;
      }

      // Step 4.5: Short-circuit for sidecar-owned actor inboxes.
      // These actors (e.g. /users/relay) are managed by the sidecar, not by
      // ActivityPods, so forwarding would always 404.  Ack immediately and
      // fall through to Stream2 publication below.
      if (this.config.sidecarActorPaths) {
        const pathWithoutInbox = envelope.path.replace(/\/inbox$/, "");
        if (this.config.sidecarActorPaths.has(pathWithoutInbox)) {
          metrics.inboundActivityPubActivities.inc({ stage: "sidecar_actor", activity_type: activityType });
          if (
            this.config.relayResponseHandler &&
            (activityType === "Accept" || activityType === "Reject")
          ) {
            try {
              const handled = await this.config.relayResponseHandler(verifiedActorUri, activity);
              if (handled) {
                metrics.inboundActivityPubActivities.inc({ stage: "relay_response", activity_type: activityType });
              }
            } catch (err: any) {
              logger.warn("Failed to record relay response", {
                envelopeId: envelope.envelopeId,
                error: err?.message ?? String(err),
              });
            }
          }
          await this.queue.ack("inbound", messageId);
          const runProviderEffects = await shouldRunProviderEffects();
          await this.finishSidecarActorActivity({
            activity,
            verifiedActorUri,
            envelope,
            activityType,
            isPublic,
            searchEventMeta,
            recipientCounts,
            runProviderEffects,
            attempt: 0,
          });
          return;
        }
      }

      // Step 4.9: A story isn't mail for each follower: the Pod gets it once, and nothing after this is about it.
      const story = (await this.config.stories?.receive(activity, verifiedActorUri)) ?? null;

      // Step 5: Forward to ActivityPods (via injectable bridge or HTTP).
      let forwardedSuccessfully = false;
      if (this.config.activityPodsBridge && !story) {
        try {
          await this.config.activityPodsBridge.forwardInboundActivity(
            { path: envelope.path, headers: envelope.headers },
            activity,
            verifiedActorUri,
          );
          forwardedSuccessfully = true;
        } catch (err: any) {
          metrics.inboundActivityPubActivities.inc({ stage: "failed_forward", activity_type: activityType });
          await this.queue.moveToDlq("inbound", envelope, `Bridge forward failed: ${err.message}`);
          await this.queue.ack("inbound", messageId);
          logger.warn("Injectable bridge forward failed", {
            envelopeId: envelope.envelopeId,
            error: err.message,
          });
          return;
        }
      } else {
        const forwardResult = story ?? await this.forwardToActivityPods(envelope, activity, verifiedActorUri);

        if (!forwardResult.success) {
          metrics.inboundActivityPubActivities.inc({ stage: "failed_forward", activity_type: activityType });

          // Persist the DLQ entry or the retry first; acknowledge (and delete)
          // the source only after its replacement exists.
          if (forwardResult.permanent || envelope.attempt >= MAX_INBOUND_ATTEMPTS) {
            await this.queue.moveToDlq(
              "inbound",
              envelope,
              forwardResult.permanent
                ? (forwardResult.error || "Forward failed (permanent)")
                : `Exhausted ${MAX_INBOUND_ATTEMPTS} attempts: ${forwardResult.error}`,
            );
            logger.warn("Inbound envelope moved to DLQ", {
              envelopeId: envelope.envelopeId,
              attempt: envelope.attempt,
              permanent: forwardResult.permanent,
              error: forwardResult.error,
            });
          } else {
            const nextAttempt = envelope.attempt + 1;
            const delay = backoffMs(nextAttempt);
            await this.queue.enqueueInbound({
              ...envelope,
              attempt: nextAttempt,
              notBeforeMs: Date.now() + delay,
            });
            logger.warn("Inbound envelope requeued with backoff", {
              envelopeId: envelope.envelopeId,
              attempt: nextAttempt,
              retryAt: new Date(Date.now() + delay).toISOString(),
              error: forwardResult.error,
            });
          }
          await this.queue.ack("inbound", messageId);
          return;
        }
        forwardedSuccessfully = true;
      }
      if (story) {
        metrics.inboundActivityPubActivities.inc({ stage: "story", activity_type: activityType });
        await this.queue.ack("inbound", messageId);
        return;
      }

      // Steps 6-6.9 are provider-wide: once per activity, however many local inboxes receive it.
      if (await shouldRunProviderEffects()) {
        // A relay's Announce passes a post on; it isn't someone's boost.
        if (!this.isSubscribedRelayActor(verifiedActorUri) && !this.isHashtagRelayActor(verifiedActorUri)) {
          this.config.onReceived?.(activity, verifiedActorUri);
        }
        // Step 5.9: a subscribed relay actor may deliver to a shared or user
        // inbox rather than the relay actor's own; hydrate its Announces too.
        const relayResult = this.isSubscribedRelayActor(verifiedActorUri)
          ? await this.hydrateRelayAnnounce(activity, verifiedActorUri, envelope)
          : null;
        if (relayResult?.retry) {
          // The Pods already have the delivery; the post itself is read again later for public streams.
          this.scheduleRelayRetry({
            activity,
            verifiedActorUri,
            envelope,
            activityType,
            isPublic,
            searchEventMeta,
            recipientCounts,
            runProviderEffects: true,
            attempt: 0,
          });
        }
        const relayHydrated = relayResult && !relayResult.suppressed ? relayResult : null;
        // Relay-hydrated posts were screened for their author (limited included) by screenOriginObject.
        const limitedOrigin = this.isLimitedPublicOrigin(activity, verifiedActorUri, activityType);
        // Step 6: Publish public activities to Stream2 (remote actors only).
        if (relayResult?.suppressed !== true && (isPublic || relayHydrated) && !limitedOrigin) {
          try {
            await this.redpanda.publishToStream2({
              activity: relayHydrated?.activity ?? activity,
              actorUri: verifiedActorUri,
              receivedAt: envelope.receivedAt,
              path: envelope.path,
              meta: relayHydrated?.meta ?? searchEventMeta,
              delivery: {
                forwarding: "attempted",
                recipientCount: recipientCounts.total,
                localRecipientCount: recipientCounts.local,
              },
            });
            logger.debug("Published to Stream2", {
              activityId: activity.id,
              type: activity.type,
            });
          } catch (err: any) {
            // Log but don't fail — Stream2 is best-effort
            logger.error("Failed to publish to Stream2", {
              envelopeId: envelope.envelopeId,
              error: err.message,
            });
          }
        }

        // Step 6.1: Tombstone activities that remove content (ids only), public or not.
        await this.publishContentRemovalTombstone(activity, verifiedActorUri, envelope.envelopeId);

        // Step 6.2: an edit that makes a public post private never enters the
        // public stream, so say (by id only) that the public copy must go.
        const madePrivate = isPublic ? null : postMadePrivate(activity, verifiedActorUri);
        if (madePrivate) {
          try {
            await this.redpanda.publishTombstone({
              activityId: String(activity.id ?? ""),
              objectId: madePrivate,
              actorUri: verifiedActorUri,
              deletedAt: Date.now(),
              reason: "made_private",
            });
          } catch (err: any) {
            logger.error("Failed to publish visibility change", { envelopeId: envelope.envelopeId, error: err.message });
          }
        }

        // Step 6.5: AT projection (fault-isolated — never affects AP routing).
        await this.invokeAtProjection(activity, verifiedActorUri, envelope.envelopeId);

        // Step 6.7: Canonical event publisher (fault-isolated).
        {
          const kind =
            activityType === "Update"
              ? "PostEdit"
              : activityType === "Delete" || activityType === "Undo"
                ? "PostDelete"
                : undefined;
          await this.invokeCanonicalPublisher(
            { activity, actorUri: verifiedActorUri, isPublic, isPrivate: !isPublic, isLocal: false, ...(kind ? { kind } : {}) },
            envelope.envelopeId,
          );
        }

        // Step 6.8: Collections announced without an audience (fault-isolated, not awaited).
        if (!isPublic && !relayHydrated && !originReconciled) {
          this.config.unaddressedPacks?.observe(activity, verifiedActorUri).catch((err: Error) => {
            logger.warn("[unaddressed-packs] could not be looked at (swallowed)", { envelopeId: envelope.envelopeId, error: err.message });
          });
        }

        // Step 6.9: Conversation backfill (fault-isolated, not awaited).
        // Not for what origin reconciliation re-applied: that would only
        // start the same work again for a post we already handled.
        if (this.config.conversationBackfillService && (isPublic || relayHydrated) && !originReconciled) {
          this.triggerConversationBackfill(activity, verifiedActorUri, envelope.envelopeId, relayHydrated?.activity?.["object"]);
        }

        if (this.config.originReconciliationService && isPublic && !originReconciled) {
          const noteObject = extractNoteObject(activity);
          if (noteObject) {
            this.config.originReconciliationService.scheduleFromActivity(activity).catch((err: Error) => {
              logger.warn("[origin-reconcile] schedule error (swallowed)", {
                envelopeId: envelope.envelopeId,
                error: err.message,
              });
            });
          }
        }
      }

      // Step 7: Ack the message
      await this.queue.ack("inbound", messageId);

      // Step 8: Notify integration adapter (fault-isolated — errors are swallowed)
      await this.callAdapter("onInboundVerified", {
        actorUri: verifiedActorUri,
        activityId: activity.id,
        activityType: activity.type,
        isPublic,
      });

      void forwardedSuccessfully; // used above, silence lint

      metrics.inboundActivityPubActivities.inc({ stage: "processed", activity_type: activityType });

      logger.info("Inbound activity processed", { 
        envelopeId: envelope.envelopeId,
        activityId: activity.id,
        type: activity.type,
        actor: verifiedActorUri,
        isPublic,
      });

    } catch (err: any) {
      if (isRedisStreamCapacityError(err)) {
        // Queue or DLQ is full: leave the source pending so it is reclaimed
        // later, instead of acknowledging (and deleting) unfinished work.
        logger.warn("Inbound envelope left pending: Redis stream at capacity", {
          envelopeId: envelope.envelopeId,
          error: err.message,
        });
        return;
      }
      logger.error("Error processing inbound envelope", { 
        envelopeId: envelope.envelopeId, 
        error: err.message 
      });
      try {
        await this.queue.moveToDlq("inbound", envelope, `Worker processing error: ${err?.message ?? String(err)}`);
        await this.queue.ack("inbound", messageId);
      } catch (dlqError: any) {
        logger.error("Inbound envelope left pending: DLQ write failed", {
          envelopeId: envelope.envelopeId,
          error: dlqError?.message ?? String(dlqError),
        });
      }
    } finally {
      this.activeJobs--;
    }
  }

  private async resolveVerifiedActorUri(
    messageId: string,
    envelope: InboundEnvelope,
    activity: any
  ): Promise<string | null> {
    const trustedVerification = this.getTrustedVerification(envelope);
    if (trustedVerification) {
      return this.validateVerifiedActorMatch(
        messageId,
        envelope,
        activity,
        trustedVerification.actorUri,
        trustedVerification.source,
      );
    }

    const verification = await this.verifySignature(envelope);

    if (!verification.valid && verification.temporary && envelope.attempt < MAX_INBOUND_ATTEMPTS) {
      // The sender's key document could not be read just now: try again
      // later instead of dead-lettering a delivery that was never judged.
      const nextAttempt = envelope.attempt + 1;
      const delay = backoffMs(nextAttempt);
      await this.queue.enqueueInbound({ ...envelope, attempt: nextAttempt, notBeforeMs: Date.now() + delay });
      await this.queue.ack("inbound", messageId);
      logger.warn("Signature verification deferred: key document temporarily unavailable", {
        envelopeId: envelope.envelopeId,
        attempt: nextAttempt,
        error: verification.error,
      });
      return null;
    }

    if (!verification.valid || !verification.actorUri) {
      const activityType = this.normalizeActivityType(activity?.type);
      metrics.inboundActivityPubActivities.inc({ stage: "rejected", activity_type: activityType });
      await this.queue.moveToDlq(
        "inbound",
        envelope,
        `Signature verification failed: ${verification.error}`,
      );
      await this.queue.ack("inbound", messageId);
      logger.warn("Signature verification failed", {
        envelopeId: envelope.envelopeId,
        error: verification.error,
      });
      return null;
    }

    return this.validateVerifiedActorMatch(
      messageId,
      envelope,
      activity,
      verification.actorUri,
      "http-signature",
    );
  }

  private getTrustedVerification(
    envelope: InboundEnvelope
  ): InboundEnvelopeVerification | null {
    // Only markers set by a verifying ingress before Redis: Fedify's inbox
    // handler, or the sidecar's own ingress, which verified the signature
    // before answering 202. Synthetic producers have theirs stripped before
    // Redis (stripUnverifiedSyntheticVerification).
    const verification = envelope.verification;
    if (!verification || !TRUSTED_INBOUND_VERIFICATION_SOURCES.has(verification.source)) {
      return null;
    }

    return verification;
  }

  private async validateVerifiedActorMatch(
    messageId: string,
    envelope: InboundEnvelope,
    activity: any,
    verifiedActorUri: string,
    verificationSource: string
  ): Promise<string | null> {
    const activityActorUri = this.extractActivityActorUri(activity);
    const activityType = this.normalizeActivityType(activity?.type);

    if (!activityActorUri) {
      metrics.inboundActivityPubActivities.inc({ stage: "rejected", activity_type: activityType });
      await this.queue.moveToDlq(
        "inbound",
        envelope,
        "Activity actor is missing a resolvable URI",
      );
      await this.queue.ack("inbound", messageId);
      logger.warn("Inbound activity actor URI missing", {
        envelopeId: envelope.envelopeId,
        verificationSource,
      });
      return null;
    }

    if (activityActorUri !== verifiedActorUri && this.isSubscribedRelayActor(verifiedActorUri)) {
      // A Mastodon-style relay forwards other servers' activities under its
      // own HTTP signature. The relay's word is not the author's, so the
      // content is taken only by fetching it from its origin (Step 5.9's
      // hydration path); the forwarded copy itself is never trusted.
      await this.handleRelayForwardedActivity(messageId, envelope, activity, verifiedActorUri, activityActorUri);
      return null;
    }

    if (activityActorUri !== verifiedActorUri) {
      metrics.inboundActivityPubActivities.inc({ stage: "rejected", activity_type: activityType });
      await this.queue.moveToDlq(
        "inbound",
        envelope,
        `Verified actor mismatch: envelope actor ${verifiedActorUri} != activity actor ${activityActorUri}`,
      );
      await this.queue.ack("inbound", messageId);
      logger.warn("Inbound activity rejected due to actor mismatch", {
        envelopeId: envelope.envelopeId,
        verificationSource,
        verifiedActorUri,
        activityActorUri,
      });
      return null;
    }

    // An actor may only name activities on its own server: otherwise a
    // verified actor elsewhere could claim another server's activity id first
    // and have the real delivery dropped as a duplicate. Fedify already
    // refuses this on its own path; the raw path now does too.
    const activityId = typeof activity?.id === "string" ? activity.id : null;
    if (activityId && !sameOrigin(activityId, verifiedActorUri)) {
      metrics.inboundActivityPubActivities.inc({ stage: "rejected", activity_type: activityType });
      await this.queue.moveToDlq(
        "inbound",
        envelope,
        `Activity id ${activityId} is not on the actor's server ${verifiedActorUri}`,
      );
      await this.queue.ack("inbound", messageId);
      logger.warn("Inbound activity rejected: activity id on another server than its actor", {
        envelopeId: envelope.envelopeId,
        verificationSource,
        verifiedActorUri,
        activityId,
      });
      return null;
    }

    return verifiedActorUri;
  }

  private extractActivityActorUri(activity: any): string | null {
    if (typeof activity?.actor === "string" && activity.actor.length > 0) {
      return activity.actor;
    }

    if (
      activity?.actor &&
      typeof activity.actor === "object" &&
      typeof activity.actor.id === "string" &&
      activity.actor.id.length > 0
    ) {
      return activity.actor.id;
    }

    return null;
  }

  private normalizeActivityType(type: unknown): string {
    if (typeof type === "string" && type.trim().length > 0) {
      return type.trim().slice(0, 64);
    }
    return "unknown";
  }

  /**
   * Verify the HTTP Signature (RFC 9421 or draft-cavage) on an inbound
   * envelope that did not arrive through Fedify's inbox handler. The verified actor is the actor
   * that provably owns the signing key (see legacy-http-signature-verifier),
   * never the key document's self-declared owner.
   */
  protected async verifySignature(envelope: InboundEnvelope): Promise<VerificationResult> {
    // Sign the key fetch as the delivery's local recipient when the inbox
    // names one; the loader falls back to the instance actor, then unsigned.
    const signAs = localSignerForDelivery(envelope, this.config);
    const result = await verifyInboundHttpSignature(envelope, {
      fetchDocument: this.keyDocumentLoader.verificationFetcher(signAs),
      timeWindowMs: this.config.signatureTimeWindowMs,
    });
    if (result.valid && result.actorUri) {
      return { valid: true, actorUri: result.actorUri };
    }
    return {
      valid: false,
      error: result.error ?? "Signature verification failed",
      ...(result.temporary ? { temporary: true as const } : {}),
    };
  }

  /**
   * Fetch a remote actor or key document with caching.
   *
   * Goes through the shared SSRF-guarded egress policy (DNS resolution
   * checked and pinned, private/loopback addresses refused, same-origin
   * redirects only) with a hard response-size cap, signed as `signAs` (or the
   * instance actor) when a key-fetch signer is configured.
   */
  private async fetchActorDocument(
    url: string,
    options: { bypassCache?: boolean; signAs?: string | null } = {},
  ): Promise<any | null> {
    return this.keyDocumentLoader.fetch(url, options);
  }

  /**
   * Derive a local actor URI from an inbox path, e.g.:
   *   "/users/alice/inbox" → "https://example.com/users/alice"
   *   "/inbox"             → null (shared inbox — no single actor)
   *
   * Used to choose a signer for FEP-8fcf authenticated GETs.
   */
  private deriveLocalActorUriFromInboxPath(inboxPath: string): string | null {
    return localActorUriFromInboxPath(inboxPath, this.config.domain, this.config.activityPodsUrl);
  }


  /**
   * Check if an activity is public
   */
  private isPublicActivity(activity: any): boolean {
    return audienceIncludesPublic(activity?.to) || audienceIncludesPublic(activity?.cc);
  }

  private determineVisibility(activity: any): "public" | "unlisted" | "followers" | "direct" {
    const checkAddressing = (field: any): string[] => {
      if (!field) return [];
      return Array.isArray(field) ? field : [field];
    };

    const to = checkAddressing(activity?.to);

    if (audienceIncludesPublic(activity?.to)) {
      return "public";
    }
    if (audienceIncludesPublic(activity?.cc)) {
      return "unlisted";
    }
    if (to.some((recipient) => typeof recipient === "string" && recipient.endsWith("/followers"))) {
      return "followers";
    }
    return "direct";
  }

  private extractSearchableObject(activity: unknown): Record<string, unknown> | null {
    if (!activity || typeof activity !== "object" || Array.isArray(activity)) {
      return null;
    }

    const record = activity as Record<string, unknown>;
    const object = record["object"];
    if (object && typeof object === "object" && !Array.isArray(object)) {
      return object as Record<string, unknown>;
    }

    return record;
  }

  /**
   * A subscribed relay passed on someone else's public Create. Fetch the
   * object from its origin, screen it as a relay Announce would be, and
   * publish it to Stream2. Anything else a relay passes on (Update, Delete,
   * Announce from others) is acknowledged and dropped: without the author's
   * own signature it proves nothing, and the origin is the authority.
   */
  private async handleRelayForwardedActivity(
    messageId: string,
    envelope: InboundEnvelope,
    activity: any,
    relayActorUri: string,
    authorUri: string,
  ): Promise<void> {
    const activityType = this.normalizeActivityType(activity?.type);
    const rawObject = activity?.object;
    const objectId = typeof rawObject === "string"
      ? rawObject
      : typeof rawObject?.id === "string" ? rawObject.id : null;

    let hydrated: { activity: Record<string, unknown>; meta: ActivityEventMeta } | null = null;
    if (activityType === "Create" && objectId) {
      const announce = { type: "Announce", actor: relayActorUri, object: objectId };
      const result = await this.hydrateRelayAnnounce(announce, relayActorUri, envelope);
      hydrated = result && !result.suppressed ? result : null;
      if (result?.retry) {
        // Read again later from its origin; only the verified post is ever published.
        this.scheduleRelayRetry({
          activity: announce,
          verifiedActorUri: relayActorUri,
          envelope,
          activityType: "Announce",
          isPublic: false,
          searchEventMeta: undefined,
          recipientCounts: { total: 0, local: 0 },
          runProviderEffects: true,
          attempt: 0,
        });
      }
    }

    if (hydrated) {
      try {
        await this.redpanda.publishToStream2({
          activity: hydrated.activity,
          actorUri: relayActorUri,
          receivedAt: envelope.receivedAt,
          path: envelope.path,
          meta: hydrated.meta,
          delivery: { forwarding: "attempted", recipientCount: 0, localRecipientCount: 0 },
        });
        metrics.inboundActivityPubActivities.inc({ stage: "processed", activity_type: activityType });
      } catch (err: any) {
        logger.error("Failed to publish relay-forwarded post to Stream2", {
          envelopeId: envelope.envelopeId,
          error: err?.message ?? String(err),
        });
      }
    } else {
      metrics.inboundActivityPubActivities.inc({ stage: "skipped", activity_type: activityType });
    }

    await this.queue.ack("inbound", messageId);
    logger.info("Relay-forwarded activity handled", {
      envelopeId: envelope.envelopeId,
      relayActorUri,
      authorUri,
      activityType,
      objectId,
      outcome: hydrated ? "hydrated" : "dropped",
    });
  }

  /** A relay followed for a hashtag: one of the run-time relays, else a fedi.buzz /tag/ address. */
  private isHashtagRelayActor(actorUri: string): boolean {
    const followed = this.config.dynamicRelayActorUris;
    if (followed && followed.size > 0) {
      try {
        return followed.has(actorUri) || followed.has(new URL(actorUri).href);
      } catch {
        return false;
      }
    }
    return isHashtagRelayActor(actorUri);
  }

  private isSubscribedRelayActor(actorUri: string): boolean {
    for (const relays of [this.config.relayActorUris, this.config.dynamicRelayActorUris]) {
      if (!relays || relays.size === 0) continue;
      if (relays.has(actorUri)) return true;
      try {
        if (relays.has(new URL(actorUri).href)) return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  /**
   * Confirms an origin reconciliation Update/Delete by reading the post from
   * its own server again: an Update stands as the post now served there (by
   * its verified author); a Delete stands when the origin serves a Tombstone
   * or says 404/410, and the deleting actor is on the post's own host. The
   * envelope's copy of the post is never used.
   */
  private async confirmOriginReconciliation(activity: any): Promise<
    | { ok: true; activity: Record<string, unknown>; authorUri: string; objectId: string; counts: OriginEngagementCounts | null }
    | { ok: false; reason: string; transient?: boolean }
  > {
    const fetch = this.config.originConfirmFetch;
    if (!fetch) return { ok: false, reason: "no-origin-fetch" };
    const type = activity?.type;
    if (type !== "Update" && type !== "Delete") return { ok: false, reason: "unsupported-type" };
    const objectId = refOfValue(activity.object);
    const objectHost = objectId ? httpsHost(objectId) : null;
    if (!objectId || !objectHost) return { ok: false, reason: "invalid-object" };

    let fetched: RemoteFetchResult;
    try {
      fetched = await fetch({ url: objectId });
    } catch {
      return { ok: false, reason: "fetch-failed", transient: true };
    }
    if (
      !fetched.ok &&
      (["rate-limited", "timeout", "network", "signing-failed"].includes(fetched.reason) ||
        (fetched.reason === "remote-status" && (fetched.status >= 500 || fetched.status === 429)))
    ) {
      return { ok: false, reason: `fetch-${fetched.reason}`, transient: true };
    }

    if (type === "Delete") {
      const actorUri = refOfValue(activity.actor);
      if (!actorUri || httpsHost(actorUri) !== objectHost) return { ok: false, reason: "cross-origin-actor" };
      // Only an explicit answer counts: 410 Gone or a Tombstone. A 404 may
      // just mean the post isn't visible to the instance actor (followers-
      // only, direct), which says nothing about whether it was deleted.
      const gone =
        (!fetched.ok && fetched.reason === "remote-status" && fetched.status === 410) ||
        (fetched.ok && fetched.body && typeof fetched.body === "object" && (fetched.body as any).type === "Tombstone" && (fetched.body as any).id === objectId);
      if (!gone) return { ok: false, reason: "origin-not-gone" };
      return {
        ok: true,
        authorUri: actorUri,
        objectId,
        counts: null,
        activity: {
          "@context": "https://www.w3.org/ns/activitystreams",
          type: "Delete",
          id: `urn:fedify-sidecar:origin-reconcile:${createHash("sha256").update(`delete:${objectId}`).digest("hex")}`,
          actor: actorUri,
          object: objectId,
          to: ["https://www.w3.org/ns/activitystreams#Public"],
        },
      };
    }

    if (!fetched.ok) return { ok: false, reason: `fetch-${fetched.reason}` };
    const verdict = verifyOriginPost(objectId, fetched.body);
    if (!verdict.ok) return { ok: false, reason: verdict.reason };
    const post = verdict.post;
    return {
      ok: true,
      authorUri: post.authorUri,
      objectId,
      counts: post.counts,
      activity: {
        "@context": "https://www.w3.org/ns/activitystreams",
        type: "Update",
        id: `urn:fedify-sidecar:origin-reconcile:${createHash("sha256").update(`update:${objectId}:${JSON.stringify(post.object)}`).digest("hex")}`,
        actor: post.authorUri,
        object: post.object,
        ...(post.object["to"] !== undefined ? { to: post.object["to"] } : {}),
        ...(post.object["cc"] !== undefined ? { cc: post.object["cc"] } : {}),
      },
    };
  }

  /**
   * Starts a conversation backfill for a public post that just arrived.
   *
   * - Create/Update from the post's own author: the delivered post (its
   *   signature was verified) gives the parent, context and replies to
   *   follow; it is not fetched again.
   * - Announce: only the announced post's address is used; the booster's
   *   inline copy is never trusted, so the post is fetched from its origin.
   */
  private triggerConversationBackfill(
    activity: any,
    verifiedActorUri: string,
    envelopeId: string,
    /** The announced post as hydration read and verified it from its origin, if it did. */
    hydratedPost?: unknown,
  ): void {
    const service = this.config.conversationBackfillService;
    if (!service) return;
    const type = activity?.type;
    let input: { deliveredPost?: Record<string, unknown>; postId?: string } | null = null;
    // The post a post quotes, read from its own server (one fetch; when that post
    // is a reply, its conversation comes with it, within the backfill's limits).
    // Counted against the server that sent the quoting post, never the quoted host (which the sender picks),
    // and never taking the last free pass, which stays for replies.
    const backfillQuoted = (post: Record<string, unknown> | null, rateSource: string) => {
      const quoted = post ? extractQuoteUri(post) : null;
      if (!quoted || quoted === post?.["id"]) return;
      service.trigger({ postId: quoted, rateSource, lowPriority: true }, this.conversationBackfillSink(envelopeId)).catch(() => undefined);
    };
    if (type === "Create" || type === "Update") {
      const post = extractNoteObject(activity);
      const author = post ? refOfValue(Array.isArray(post["attributedTo"]) ? post["attributedTo"][0] : post["attributedTo"]) : null;
      if (post && type === "Create" && author === verifiedActorUri) backfillQuoted(post, verifiedActorUri);
      // Only replies start a pass: a new first post has no conversation yet.
      if (post && typeof post["id"] === "string" && author === verifiedActorUri && post["inReplyTo"]) {
        input = { deliveredPost: post };
      } else if (
        post && type === "Create" && typeof post["id"] === "string" && author === verifiedActorUri &&
        this.config.conversationRecheck
      ) {
        // A followed account's new first post: replies from people nobody here follows won't be
        // delivered to us, so look at its thread once more later, as for a hashtag relay's post.
        void this.config.conversationRecheck.schedule("ap", post["id"] as string);
      }
    } else if (type === "Announce") {
      const hydrated = hydratedPost && typeof hydratedPost === "object" ? (hydratedPost as Record<string, unknown>) : null;
      if (hydrated && typeof hydrated["id"] === "string") {
        backfillQuoted(hydrated, hydrated["id"] as string);
        // Already read from its origin and verified: no second fetch, and
        // only a reply has a conversation to bring in yet.
        if (hydrated["inReplyTo"]) input = { deliveredPost: hydrated };
        // A first post from a hashtag relay: nobody here may follow its author, so its
        // replies won't be delivered to us. Look again later, once replies exist.
        else if (this.config.conversationRecheck && this.isHashtagRelayActor(verifiedActorUri)) {
          void this.config.conversationRecheck.schedule("ap", hydrated["id"] as string);
        }
      } else {
        const postId = refOfValue(activity.object);
        if (postId) input = { postId };
      }
    }
    if (!input) return;
    const recheck = this.config.conversationRecheck;
    const id = input.postId ?? (input.deliveredPost!["id"] as string);
    service.trigger({ ...input, onBusy: () => void recheck?.scheduleSoon("ap", id) }, this.conversationBackfillSink(envelopeId)).then((result) => {
      if (result?.continuationPending && result.threadKey) void recheck?.scheduleSoon("ap", result.threadKey, result.cooldownRetrySeconds ?? DEFAULT_CONVERSATION_BACKFILL_LIMITS.threadCooldownSeconds);
      else if (result?.incomplete && !result.truncated && !result.skippedCooldown) void recheck?.scheduleSoon("ap", id);
      // In a conversation that starts here, what others answer to this reply isn't delivered to us either.
      if (result?.threadKey && input!.deliveredPost && service.isLocal(result.threadKey)) void recheck?.schedule("ap", id);
    }).catch((err: unknown) => {
      logger.warn("[conversation-backfill] pass error (swallowed)", {
        envelopeId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /**
   * Where backfilled posts go: the same author screen as relay hydration
   * (domain block, MRF subject policy, spam), then Stream2 as the author's
   * post, marked `originFetch` so downstream knows it was read from its
   * origin rather than delivered.
   */
  private conversationBackfillSink(requestId: string): ConversationBackfillSink {
    return {
      screen: (post: VerifiedOriginPost) =>
        this.screenOriginObject(
          { objectId: post.objectId, object: post.object, authorUri: post.authorUri, authorHost: post.authorHost },
          requestId,
        ),
      publish: async (post: VerifiedOriginPost, route: BackfillRoute, threadKey: string | null) => {
        const baseMeta = await this.buildPublicSearchEventMeta(post.object, post.authorUri).catch(() => undefined);
        const meta: ActivityEventMeta = {
          ...(baseMeta ?? { isPublicActivity: true, visibility: post.visibility }),
          originFetch: {
            objectId: post.objectId,
            authorUri: post.authorUri,
            fetchedAt: Date.now(),
            via: "conversation-backfill",
            route,
            ...(threadKey ? { threadKey } : {}),
            ...(post.counts ? { counts: post.counts } : {}),
          },
        };
        const create = originFetchedCreate(post);
        await this.redpanda.publishToStream2({
          activity: create,
          actorUri: post.authorUri,
          receivedAt: Date.now(),
          path: "conversation-backfill",
          meta,
          delivery: { forwarding: "skipped", recipientCount: 0, localRecipientCount: 0 },
        });
        // Memory shows threads from its own store: the post and its origin's counts go there too.
        if (this.config.apRemoteWebhookUrl && !await this.forwardToMemory(create, {
          requestId, source: "conversation-backfill", counts: post.counts, requireAcknowledged: true,
        })) throw new Error("Memory backfill acknowledgment failed");
      },
      gone: (objectId: string) => this.passGone(objectId),
    };
  }

  /**
   * A thread someone opened (in Memory, say): read it again from its origin, replies and counts
   * included, within the backfill's own limits and cooldowns. Runs in the background; the reply
   * only says whether a pass was started.
   */
  refreshConversation(postId: string): "started" | "unavailable" | "invalid" {
    const service = this.config.conversationBackfillService;
    if (!service) return "unavailable";
    let url: URL;
    try {
      url = new URL(postId);
    } catch {
      return "invalid";
    }
    if (url.protocol !== "https:" || postId.length > 3072 || url.username || url.password) return "invalid";
    url.hash = "";
    const id = url.href;
    service.trigger({ postId: id, includeNewThreads: true, onBusy: () => void this.config.conversationRecheck?.scheduleSoon("ap", id) }, this.conversationBackfillSink(`open:${id}`)).then((result) => {
      if (result?.continuationPending && result.threadKey) void this.config.conversationRecheck?.scheduleSoon("ap", result.threadKey, result.cooldownRetrySeconds ?? DEFAULT_CONVERSATION_BACKFILL_LIMITS.threadCooldownSeconds);
      else if (result?.incomplete && !result.truncated && !result.skippedCooldown) void this.config.conversationRecheck?.scheduleSoon("ap", id);
    }).catch((err: unknown) => {
      logger.warn("[conversation-backfill] thread refresh error (swallowed)", {
        postId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return "started";
  }

  /** One public post by itself (a popular one), read from its origin and passed on like a backfilled one. */
  async readPost(postId: string): Promise<boolean> {
    return (await this.config.conversationBackfillService?.readPost(postId, this.conversationBackfillSink(`popular:${postId}`))) ?? false;
  }

  /**
   * A post of one of our Pods, read from it, with what it collected there: for Memory only, since our own posts reach
   * search as they are committed. `onlyIfKnown`: just the counts, for a post Memory has, which can then be from any
   * server. True when Memory took it.
   */
  async passOwnPost(post: Record<string, unknown>, counts: PodCounts, options: { onlyIfKnown: boolean }): Promise<boolean> {
    const verdict = typeof post["id"] === "string" ? verifyOriginPost(post["id"], post) : null;
    if (options.onlyIfKnown) {
      // A Pod keeps no audience on a post that an app sent without its Create. It was read without any rights, and only
      // the counts of a post Memory shows already are sent, so not saying is no reason to leave it out; a narrower audience is.
      const unaddressed = verdict?.ok === false && verdict.reason === "not-public" && post["to"] === undefined && post["cc"] === undefined;
      if (!verdict?.ok && !unaddressed) return false;
      const { id, type, attributedTo, updated } = post;
      return this.forwardToMemory({ type: "Create", object: { id, type, attributedTo, ...(typeof updated === "string" ? { updated } : {}) } }, { requestId: `counts:${String(id)}`, source: "own-post", counts, onlyIfKnown: true });
    }
    if (!verdict?.ok) return false;
    const requestId = `own:${verdict.post.objectId}`;
    if (await this.conversationBackfillSink(requestId).screen(verdict.post)) return false;
    return this.forwardToMemory(originFetchedCreate(verdict.post), { requestId, source: "own-post", counts });
  }

  /**
   * A post its own server says was deleted. Memory, which asks that server itself, answers whose it was when it has the
   * post; search then lets go of it too, since it takes a deletion only from the author.
   */
  async passGone(postId: string): Promise<void> {
    if (!this.config.apRemoteWebhookUrl) return;
    let author: unknown;
    if (!await this.forwardToMemory({ type: "Delete", object: postId }, {
      requestId: `gone:${postId}`, source: "gone", requireAcknowledged: true,
      onAnswer: (answer) => { author = answer["author"]; },
    })) throw new Error("Memory withdrawal acknowledgment failed");
    const host = httpsHost(postId);
    if (typeof author !== "string" || !host || httpsHost(author) !== host) return;
    if (!await this.publishContentRemovalTombstone(
      { type: "Delete", id: `urn:fedify-sidecar:gone:${createHash("sha256").update(postId).digest("hex")}`, object: postId }, author, `gone:${postId}`)) {
      throw new Error("Withdrawal tombstone publication failed");
    }
  }

  /** Whether readPost, or a backfill, passed a post on recently. */
  async passedOn(postId: string): Promise<boolean> {
    return (await this.config.conversationBackfillService?.passedOn(postId)) ?? false;
  }

  /**
   * Sends a public post read from its origin (relayed or backfilled) to Memory's AP webhook, with the
   * counts its origin states. Never throws; a refusal (wrong address or secret) is logged and counted.
   */
  private async forwardToMemory(
    activity: Record<string, unknown>,
    options: { requestId: string; source: string; counts?: PodCounts | null; onlyIfKnown?: boolean; requireAcknowledged?: boolean; onAnswer?: (answer: Record<string, unknown>) => void },
  ): Promise<boolean> {
    const url = this.config.apRemoteWebhookUrl;
    const secret = this.config.apRemoteWebhookSecret ?? "";
    // Never forward without a real shared secret (index.ts checks this at startup too).
    if (!url || secret.length < MIN_AP_BRIDGE_SECRET_LENGTH) return false;
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-bridge-secret": secret,
      };
      // Memory records which relay brought a post; a backfilled post says how it was found instead.
      if (/^https:\/\//.test(options.source)) headers["x-source-relay"] = options.source;
      else headers["x-origin-fetch"] = options.source;
      if (options.counts) {
        headers["x-origin-counts"] = JSON.stringify({ ...options.counts, readAt: new Date().toISOString() });
      }
      // Memory then takes the counts of a post it has, and leaves any other alone.
      if (options.onlyIfKnown) headers["x-counts-only"] = "1";
      const webhookResponse = await request(url, {
        method: "POST",
        headers,
        body: JSON.stringify(activity),
        bodyTimeout: 5000,
        headersTimeout: 5000,
      });
      let ok = webhookResponse.statusCode >= 200 && webhookResponse.statusCode < 300;
      if (ok && (options.onAnswer || options.requireAcknowledged)) {
        const answer: unknown = await webhookResponse.body.json().catch(() => null);
        // Memory deliberately returns HTTP 200 even when ingestion reports
        // errors. For durable backfill/withdrawal receipts, require the
        // actual acknowledgment rather than treating transport as success.
        if (options.requireAcknowledged && (!isRecord(answer) || answer["received"] !== true || answer["errors"] !== 0)) ok = false;
        if (ok && options.onAnswer && isRecord(answer)) options.onAnswer(answer);
      } else releaseUndiciBody(webhookResponse.body);
      metrics.memoryApWebhookDeliveries.inc({ outcome: ok ? "delivered" : "refused" });
      if (!ok) {
        // A wrong address or secret answers 404/401 rather than failing to connect: say so.
        logger.warn("Memory AP webhook refused a post", { requestId: options.requestId, status: webhookResponse.statusCode });
      }
      return ok;
    } catch (err: any) {
      metrics.memoryApWebhookDeliveries.inc({ outcome: "failed" });
      logger.warn("Failed to forward a post to memory AP webhook", { requestId: options.requestId, error: err?.message ?? String(err) });
      return false;
    }
  }

  /**
   * The rest of the sidecar-actor path once the message is acked: a subscribed relay's Announce is read
   * from its origin first, then the post goes to Stream2 and Memory. A relay post whose origin was slow
   * or busy is tried again later instead of passing on the content-less Announce, which Memory would
   * otherwise have to fetch itself, outside the sidecar's checks.
   */
  private async finishSidecarActorActivity(d: SidecarActorDelivery): Promise<void> {
    const { activity, verifiedActorUri, envelope, activityType, isPublic, searchEventMeta, recipientCounts, runProviderEffects } = d;
    // A later try exists only to read a relay post from its origin. If the relay was dropped meanwhile,
    // the post is dropped too: never published unread in place of the post.
    if (d.attempt > 0 && !this.isSubscribedRelayActor(verifiedActorUri)) {
      metrics.apRelayHydration.inc({ outcome: "dropped", reason: "relay-unsubscribed" });
      return;
    }
    // Only a relay we subscribed to may have its Announces fetched and published as relayed posts;
    // anyone else posting to the relay inbox gets no fetch on their behalf.
    const relayResult = runProviderEffects && this.isSubscribedRelayActor(verifiedActorUri)
      ? await this.hydrateRelayAnnounce(activity, verifiedActorUri, envelope)
      : null;
    if (relayResult?.retry) {
      this.scheduleRelayRetry(d);
      return;
    }
    const relayHydrated = relayResult && !relayResult.suppressed ? relayResult : null;
    const relaySuppressed = relayResult?.suppressed === true;
    const publicPost = !relaySuppressed && (isPublic || relayHydrated !== null) && runProviderEffects;
    // A limited server's posts stay out of public streams and out of Memory's public feed alike.
    const limitedOrigin = publicPost && this.isLimitedPublicOrigin(activity, verifiedActorUri, activityType);
    if (publicPost && !limitedOrigin) {
      try {
        await this.redpanda.publishToStream2({
          activity: relayHydrated?.activity ?? activity,
          actorUri: verifiedActorUri,
          receivedAt: envelope.receivedAt,
          path: envelope.path,
          meta: relayHydrated?.meta ?? searchEventMeta,
          delivery: {
            forwarding: "bypassed",
            recipientCount: recipientCounts.total,
            localRecipientCount: recipientCounts.local,
          },
        });
      } catch (err: any) {
        logger.error("Failed to publish sidecar-actor activity to Stream2", {
          envelopeId: envelope.envelopeId,
          error: err.message,
        });
      }
    }
    // A Delete (or content Undo) sent to a sidecar actor's inbox removes content like any other.
    if (runProviderEffects && d.attempt === 0) {
      await this.publishContentRemovalTombstone(activity, verifiedActorUri, envelope.envelopeId);
    }
    // A post a relay passed on (the relay inbox): bring in its conversation and quoted post,
    // and for a hashtag relay's first post, look again later for replies.
    if (relayHydrated && runProviderEffects && this.config.conversationBackfillService) {
      this.triggerConversationBackfill(activity, verifiedActorUri, envelope.envelopeId, relayHydrated.activity?.["object"]);
    }
    if (d.attempt === 0) {
      logger.info("Inbound activity handled for sidecar actor", {
        envelopeId: envelope.envelopeId,
        path: envelope.path,
        activityType,
      });
    }
    if (publicPost && !limitedOrigin) {
      const sent = relayHydrated?.activity ?? activity;
      await this.forwardToMemory(sent, {
        requestId: envelope.envelopeId,
        source: verifiedActorUri,
        counts: relayHydrated ? readOriginEngagementCounts((relayHydrated.activity as Record<string, unknown>)?.["object"]) : null,
      });
    }
  }

  private pendingRelayRetries = 0;
  private readonly relayRetryTimers = new Set<ReturnType<typeof setTimeout>>();
  /** Retries running now: a stopping worker waits for them as for its other jobs. */
  private readonly runningRelayRetries = new Set<Promise<void>>();
  private stopping = false;

  /** Tries a relay post again after a wait; after the last try it is dropped, never passed on unread. */
  private scheduleRelayRetry(d: SidecarActorDelivery): void {
    const delay = RELAY_HYDRATION_RETRY_DELAYS_MS[d.attempt];
    if (this.stopping) {
      metrics.apRelayHydration.inc({ outcome: "dropped", reason: "stopping" });
      return;
    }
    if (delay === undefined || this.pendingRelayRetries >= RELAY_HYDRATION_MAX_PENDING_RETRIES) {
      metrics.apRelayHydration.inc({ outcome: "dropped", reason: delay === undefined ? "retries-exhausted" : "retry-queue-full" });
      return;
    }
    this.pendingRelayRetries++;
    metrics.apRelayHydration.inc({ outcome: "retry-scheduled", reason: `attempt-${d.attempt + 1}` });
    const timer = setTimeout(() => {
      this.relayRetryTimers.delete(timer);
      this.pendingRelayRetries--;
      if (this.stopping) return;
      const running: Promise<void> = this.finishSidecarActorActivity({ ...d, attempt: d.attempt + 1 })
        .catch((err: any) =>
          logger.warn("Relay post retry failed (non-fatal)", {
            envelopeId: d.envelope.envelopeId,
            error: err?.message ?? String(err),
          }),
        )
        .finally(() => this.runningRelayRetries.delete(running));
      this.runningRelayRetries.add(running);
    }, delay);
    this.relayRetryTimers.add(timer);
    timer.unref?.();
  }

  /**
   * Hydrate a relay's Announce{object: URL}. Never throws: any failure is
   * counted and logged and the caller falls back to the original activity.
   * Returns null when nothing was hydrated.
   */
  private async hydrateRelayAnnounce(
    activity: any,
    relayActorUri: string,
    envelope: InboundEnvelope,
  ): Promise<RelayHydrationResult> {
    const hydrator = this.config.relayAnnounceHydrator;
    if (!hydrator || activity?.type !== "Announce" || typeof activity?.object !== "string") return null;

    try {
      const outcome = await hydrator.hydrate(activity as Record<string, unknown>, (input) =>
        this.screenRelayHydratedObject(input, envelope),
      );
      if (outcome.status !== "hydrated") {
        metrics.apRelayHydration.inc({ outcome: outcome.status, reason: outcome.reason });
        const details = {
          envelopeId: envelope.envelopeId,
          relayActorUri,
          objectId: activity.object,
          outcome: outcome.status,
          reason: outcome.reason,
          ...(outcome.status === "rejected" && outcome.detail ? { detail: outcome.detail } : {}),
        };
        if (outcome.status === "rejected") logger.info("Relay Announce not hydrated", details);
        else logger.debug("Relay Announce not hydrated", details);
        // The post was looked at and refused (blocked author, not public, not
        // the post it claims to be), or another relay already brought it: the
        // raw Announce must not reach a public stream in its place.
        // A fetch that may pass (slow or busy origin, too many reads in flight) is tried again later.
        // Any other refusal, a fetch the policy refused (a blocked or limited server) or a copy whose
        // origin did not vouch for it included, suppresses the raw Announce: it carries no content,
        // and Memory would otherwise fetch it itself, outside these checks.
        if (
          (outcome.status === "rejected" && outcome.retryable) ||
          (outcome.status === "skipped" && outcome.reason === "saturated")
        ) {
          return RELAY_HYDRATION_RETRY;
        }
        const suppress =
          outcome.status === "rejected" ||
          (outcome.status === "skipped" && outcome.reason === "duplicate");
        return suppress ? RELAY_HYDRATION_SUPPRESSED : null;
      }

      const baseMeta = await this.buildPublicSearchEventMeta(outcome.object, outcome.authorUri).catch(() => undefined);
      const meta: ActivityEventMeta = {
        ...(baseMeta ?? { isPublicActivity: true, visibility: "public" as const }),
        relayHydration: {
          relayActorUri,
          objectId: outcome.objectId,
          authorUri: outcome.authorUri,
          hydratedAt: Date.now(),
        },
      };
      metrics.apRelayHydration.inc({ outcome: "hydrated", reason: "ok" });
      logger.debug("Relay Announce hydrated", {
        envelopeId: envelope.envelopeId,
        relayActorUri,
        objectId: outcome.objectId,
        authorUri: outcome.authorUri,
      });
      return { activity: outcome.activity, meta };
    } catch (err: any) {
      metrics.apRelayHydration.inc({ outcome: "error", reason: "exception" });
      logger.warn("Relay Announce hydration failed (non-fatal)", {
        envelopeId: envelope.envelopeId,
        relayActorUri,
        error: err?.message ?? String(err),
      });
      // The claim was given back; an unread Announce is never passed on, so try again later.
      return RELAY_HYDRATION_RETRY;
    }
  }

  /**
   * The relay's Announce already passed Steps 3.5b-3.62 as the relay actor.
   * The object it points at is someone else's, so the same domain-block,
   * MRF subject-policy and spam checks run again for that author before the
   * content may enter a downstream public stream.
   */
  private async screenRelayHydratedObject(
    input: RelayObjectScreenInput,
    envelope: InboundEnvelope,
  ): Promise<string | null> {
    return this.screenOriginObject(input, envelope.envelopeId);
  }

  /**
   * Limited servers (block-list "silence"): their posts still reach followers through the Pods, but stay out
   * of public feeds, search and relays. Deletes and Undos still pass, so public copies are removed.
   */
  private isLimitedPublicOrigin(activity: any, actorUri: string, activityType: string): boolean {
    if (activity?.type === "Delete" || activity?.type === "Undo") return false;
    if (!isFederationLimited(actorUri)) return false;
    metrics.inboundActivityPubActivities.inc({ stage: "limited_not_public", activity_type: activityType });
    return true;
  }

  /** Author screen for a post read from its origin rather than delivered by its author. */
  private async screenOriginObject(input: RelayObjectScreenInput, requestId: string): Promise<string | null> {
    if (await this.queue.isDomainBlocked(input.authorHost)) return "domain-blocked";
    // Relayed, backfilled and hydrated posts are public by nature: a limited server's stay out.
    if (isFederationLimited(input.authorHost)) return "limited";

    const subjectDecision = await evaluateActivityPubSubjectPolicy(
      this.config.getMrfAdminStore?.() ?? null,
      {
        activityId: input.objectId,
        actorUri: input.authorUri,
        originHost: input.authorHost,
        visibility: "public",
      },
      { requestId },
    );
    if (subjectDecision && (subjectDecision.appliedAction === "filter" || subjectDecision.appliedAction === "reject")) {
      return "subject-policy";
    }

    if (this.config.spamEvaluator) {
      const actorDocument = await this.fetchActorDocument(input.authorUri).catch(() => null);
      const spamDecision = await this.config.spamEvaluator.evaluateAp({
        activityId: input.objectId,
        actorUri: input.authorUri,
        actorDocument,
        // Evaluation-only view of the object as its author's post; this is
        // never published (Stream2 gets the relay's Announce).
        activity: { type: "Create", id: input.objectId, actor: input.authorUri, object: input.object },
        originHost: input.authorHost,
        visibility: "public",
        requestId,
      });
      if (spamDecision && (spamDecision.appliedAction === "filter" || spamDecision.appliedAction === "reject")) {
        return "spam";
      }
    }
    return null;
  }

  private async readActorForConsent(actorUri: string): Promise<KeyDocumentFetchOutcome> {
    return this.keyDocumentLoader.fetchDetailed(actorUri)
      .catch((): KeyDocumentFetchOutcome => ({ ok: false, temporary: true, reason: "fetch-error" }));
  }

  private async buildPublicSearchEventMeta(
    activity: any,
    actorUri: string,
  ): Promise<{
    isPublicActivity: true;
    isPublicIndexable: boolean;
    visibility: "public" | "unlisted" | "followers" | "direct";
    searchConsent: PublicSearchConsentSignal;
  } | undefined> {
    const searchableObject = this.extractSearchableObject(activity);
    if (!searchableObject) {
      return undefined;
    }

    // A profile that cannot be read right now is not an opt-out. Try once
    // more, then record the choice as unknown rather than refused.
    let actor = await this.readActorForConsent(actorUri);
    if (!actor.ok && actor.temporary) {
      await new Promise((resolve) => setTimeout(resolve, CONSENT_LOOKUP_RETRY_MS));
      actor = await this.readActorForConsent(actorUri);
    }
    const actorUnavailable = !actor.ok && actor.temporary;
    const searchConsent = resolvePublicSearchConsent(searchableObject, {
      attributedToActor: actor.ok ? actor.document : null,
      actorUnavailable,
    });
    if (searchConsent.unresolved) {
      metrics.inboundActivityPubActivities.inc({
        stage: "search_consent_unresolved",
        activity_type: this.normalizeActivityType(activity?.type),
      });
      logger.warn("Author profile unavailable; search consent unknown for a public post", {
        actorUri,
        objectId: searchableObject["id"],
      });
    }

    return {
      isPublicActivity: true,
      isPublicIndexable: isPublicSearchIndexable(searchableObject, { consent: searchConsent }),
      visibility: this.determineVisibility(activity),
      searchConsent,
    };
  }

  /**
   * Forward activity to ActivityPods
   */
  /** Forward a verified activity to ActivityPods internal inbox receiver. */
  protected async forwardToActivityPods(
    envelope: InboundEnvelope, 
    activity: any,
    verifiedActorUri: string
  ): Promise<{ success: boolean; permanent?: boolean; error?: string }> {
    try {
      // Determine target inbox from path
      // Path format: /users/{username}/inbox or /{username}/inbox, or the
      // shared inbox (/inbox, also taken at /sharedInbox), which ActivityPods
      // resolves to the Pods the activity is for.
      const targetInbox = `${this.config.activityPodsUrl}${toActivityPodsInboxPath(envelope.path)}`;
      const isBenchmark = envelope.headers?.["x-sidecar-benchmark"] === "1";

      const response = await request(
        `${this.config.activityPodsUrl}/api/internal/activitypub-bridge/inbox/receive`,
        {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "authorization": `Bearer ${this.config.activityPodsToken}`,
        },
        body: JSON.stringify({
          targetInbox,
          activity,
          verifiedActorUri,
          receivedAt: envelope.receivedAt,
          remoteIp: envelope.remoteIp,
          benchmark: isBenchmark,
        }),
        bodyTimeout: this.config.requestTimeoutMs,
        headersTimeout: this.config.requestTimeoutMs,
        }
      );

      if (response.statusCode >= 200 && response.statusCode < 300) {
        await response.body.text();  // Consume body
        return { success: true };
      }

      const body = await response.body.text();
      
      // 4xx errors are permanent (except 429)
      if (response.statusCode >= 400 && response.statusCode < 500 && response.statusCode !== 429) {
        return { 
          success: false, 
          permanent: true, 
          error: `ActivityPods returned ${response.statusCode}: ${body}` 
        };
      }

      // 5xx and 429 are transient
      return { 
        success: false, 
        permanent: false, 
        error: `ActivityPods returned ${response.statusCode}: ${body}` 
      };

    } catch (err: any) {
      return { 
        success: false, 
        permanent: false, 
        error: `Network error: ${err.message}` 
      };
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// ============================================================================
// Factory
// ============================================================================

export function createInboundWorker(
  queue: RedisStreamsQueue,
  redpanda: RedPandaProducer,
  overrides?: Partial<InboundWorkerConfig>
): InboundWorker {
  const config: InboundWorkerConfig = {
    concurrency: parseInt(process.env["INBOUND_CONCURRENCY"] || "32", 10),
    activityPodsUrl: process.env["ACTIVITYPODS_URL"] || "http://localhost:3000",
    activityPodsToken: process.env["ACTIVITYPODS_TOKEN"] || "",
    requestTimeoutMs: parseInt(process.env["REQUEST_TIMEOUT_MS"] || "30000", 10),
    userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/1.0 (ActivityPods)",
    actorCacheTtlMs: parseInt(process.env["ACTOR_CACHE_TTL_MS"] || "3600000", 10),
    signatureTimeWindowMs: parseInt(process.env["INBOUND_SIGNATURE_TIME_WINDOW_MS"] || "3600000", 10),
    fedifyRuntimeIntegrationEnabled:
      process.env["ENABLE_FEDIFY_RUNTIME_INTEGRATION"] === "true",
    domain: process.env["DOMAIN"],
    localActorOrigins: localActorOriginsFromEnv(process.env),
    ...overrides,
  };

  // Safety invariant: claim idle timeout must exceed the per-request timeout.
  // If claimIdleTimeMs ≤ requestTimeoutMs, xAutoClaim can reclaim a message
  // while the original worker is still awaiting the HTTP response, causing
  // duplicate delivery to ActivityPods.
  const claimIdleMs = queue.getClaimIdleTimeMs();
  if (claimIdleMs <= config.requestTimeoutMs) {
    throw new Error(
      `Configuration error: CLAIM_IDLE_TIME_MS (${claimIdleMs}ms) must be ` +
      `greater than REQUEST_TIMEOUT_MS (${config.requestTimeoutMs}ms). ` +
      `Risk of double-delivery via xAutoClaim.`
    );
  }

  return new InboundWorker(queue, redpanda, config);
}

/** Whether two URLs share scheme, host and port. A URL that does not parse matches nothing. */
function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * The local actor an inbox path belongs to, e.g. "/users/alice/inbox" ->
 * "https://<domain>/users/alice"; null for a shared inbox. Uses the public
 * domain when set, otherwise the ActivityPods URL's origin (local dev, tests).
 */
/** REMOTE_FETCH_LOCAL_ACTOR_ORIGINS as a list of origins (empty when unset). */
export function localActorOriginsFromEnv(env: NodeJS.ProcessEnv): string[] {
  return (env["REMOTE_FETCH_LOCAL_ACTOR_ORIGINS"] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

const RECIPIENT_FIELDS = ["to", "cc", "bto", "bcc", "audience"] as const;

function collectUris(value: unknown, out: string[]): void {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectUris(item, out);
  else if (value && typeof value === "object") {
    const id = (value as Record<string, unknown>)["id"];
    if (typeof id === "string") out.push(id);
  }
}

/**
 * The local actor to sign a delivery's key fetch as. A server in secure mode only answers a signed read, and
 * the Pod's signing API signs only for this provider's own Pod actors, so the signer is: the recipient the
 * inbox path names; else a Pod actor (or the owner of a followers collection) the activity is addressed to;
 * else null, and the loader falls back to the instance actor, then unsigned. Reading the unverified body here
 * only chooses which of our own actors signs a GET; it grants nothing.
 */
export function localSignerForDelivery(
  envelope: { path: string; body?: unknown },
  config: { domain?: string | undefined; activityPodsUrl: string; localActorOrigins?: readonly string[] | undefined },
): string | null {
  const fromPath = localActorUriFromInboxPath(envelope.path, config.domain, config.activityPodsUrl);
  if (fromPath) return fromPath;

  const origins = new Set<string>();
  for (const origin of config.localActorOrigins ?? []) {
    try {
      const url = new URL(origin);
      if (url.protocol === "https:" || url.protocol === "http:") origins.add(url.origin);
    } catch {
      // ignore an unparseable origin
    }
  }
  if (origins.size === 0) return null;
  const toActor = (uri: string): string | null => {
    try {
      const url = new URL(uri);
      if (!origins.has(url.origin) || url.search || url.hash || url.username || url.password) return null;
      const match = url.pathname.match(/^\/([^/]+)(?:\/followers)?$/);
      return match && match[1] ? `${url.origin}/${match[1]}` : null;
    } catch {
      return null;
    }
  };

  // A per-user inbox on the Pod's own path layout (/<username>/inbox).
  const podInbox = envelope.path.match(/^\/([^/?#]+)\/inbox$/);
  if (podInbox && podInbox[1] && podInbox[1] !== "users") {
    for (const origin of origins) return `${origin}/${podInbox[1]}`;
  }

  let activity: unknown = envelope.body;
  if (typeof activity === "string") {
    if (activity.length > 1024 * 1024) return null;
    try {
      activity = JSON.parse(activity);
    } catch {
      return null;
    }
  }
  if (!activity || typeof activity !== "object") return null;
  const record = activity as Record<string, unknown>;
  const uris: string[] = [];
  for (const field of RECIPIENT_FIELDS) collectUris(record[field], uris);
  const object = record["object"];
  if (object && typeof object === "object" && !Array.isArray(object)) {
    for (const field of RECIPIENT_FIELDS) collectUris((object as Record<string, unknown>)[field], uris);
  } else {
    collectUris(object, uris);
  }
  for (const uri of uris.slice(0, 200)) {
    const actor = toActor(uri);
    if (actor) return actor;
  }
  return null;
}

export function localActorUriFromInboxPath(
  inboxPath: string,
  domain: string | undefined,
  activityPodsUrl: string,
): string | null {
  const m = inboxPath.match(/^\/users\/([^/?#]+)\/inbox$/);
  if (!m || !m[1]) return null;
  const origin = domain
    ? `https://${domain}`
    : (() => {
        try { return new URL(activityPodsUrl).origin; } catch { return null; }
      })();
  if (!origin) return null;
  return `${origin}/users/${m[1]}`;
}

/** The shared inbox is taken at /inbox and /sharedInbox; ActivityPods serves it at /inbox. */
export function toActivityPodsInboxPath(path: string): string {
  return path === "/sharedInbox" ? "/inbox" : path;
}

/** A fedi.buzz hashtag relay (https://relay.fedi.buzz/tag/<tag>), the relays followed for followed hashtags. */
function isHashtagRelayActor(actorUri: string): boolean {
  try {
    const url = new URL(actorUri);
    return url.protocol === "https:" && url.hostname === "relay.fedi.buzz" && url.pathname.startsWith("/tag/");
  } catch {
    return false;
  }
}
