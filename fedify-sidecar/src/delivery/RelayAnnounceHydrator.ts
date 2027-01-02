/**
 * RelayAnnounceHydrator
 *
 * LitePub-style ActivityPub relays (yukimochi Activity-Relay, buzzrelay /
 * relay.fedi.buzz, Pleroma relays) deliver `Announce{ object: "<URL>" }` to
 * the sidecar's relay actor. The Announce carries no content, so without
 * dereferencing the URL nothing downstream (Stream2, the Tier 3 search
 * projector) has anything to index. Mastodon-style relays forward the
 * original signed Create instead; that path needs no hydration.
 *
 * This Tier 2 step fetches the announced object from its origin and returns a
 * hydrated Announce (same id, same relay actor, the verified object inlined).
 * It never forges a Create on the author's behalf.
 *
 * Trust rules (all must hold, or nothing is published):
 *   - the object is fetched through RemoteFetchService: SSRF-safe egress,
 *     size cap, deadline, redirect re-checks, blocked domains and subject
 *     policy on the URL and on the document's authors, signed as the relay
 *     (instance) actor;
 *   - the fetched object's `id` is exactly the announced URL, or, when the announced URL served a copy
 *     whose `id` is on another host, the object read again from that id has exactly that id (one hop);
 *   - every `attributedTo` is an https URI on the object's own host;
 *   - the object is a Note / Article / Page addressed to as:Public in `to`;
 *   - the caller's `screen` hook (domain block, MRF subject policy, spam) on
 *     the object's author accepts it.
 *
 * Efficiency:
 *   - one fetch per object id per TTL however many relays announce it
 *     (Redis SET NX claim); the claim is released after a transient failure
 *     so a later relay copy can retry;
 *   - a bounded number of fetches in flight per process; overflow is skipped
 *     rather than queued, so relay volume can never starve inbox delivery.
 */

import { createHash } from "node:crypto";
import type { RemoteFetchRefusal, RemoteFetchRequest, RemoteFetchResult } from "../remote-fetch/RemoteFetchService.js";

export const RELAY_HYDRATABLE_OBJECT_TYPES: ReadonlySet<string> = new Set(["Note", "Article", "Page", "Video", "Audio"]);

const AS_PUBLIC = new Set(["https://www.w3.org/ns/activitystreams#Public", "as:Public", "Public"]);

/** Fetch refusals worth retrying on a later relay copy of the same object. */
const TRANSIENT_FETCH_REFUSALS: ReadonlySet<RemoteFetchRefusal> = new Set<RemoteFetchRefusal>([
  "rate-limited",
  "signing-failed",
  "timeout",
  "network",
]);

/** A refusal that may pass: the fetch can be tried again later. */
function isTransientRefusal(result: { reason: RemoteFetchRefusal; status: number }): boolean {
  return (
    TRANSIENT_FETCH_REFUSALS.has(result.reason) ||
    (result.reason === "remote-status" && (result.status >= 500 || result.status === 429))
  );
}

export interface RelayHydrationClaims {
  /** True when this process won the right to fetch `objectId`. */
  claim(objectId: string): Promise<boolean>;
  /** Give the claim back (after a transient failure). */
  release(objectId: string): Promise<void>;
}

/** Minimal Redis surface the claim store needs (ioredis compatible). */
export interface RelayHydrationRedis {
  set(key: string, value: string, mode: "EX", ttlSeconds: number, nx: "NX"): Promise<string | null>;
  del(key: string): Promise<number>;
}

/**
 * Redis-backed claim: `ap:relay-hydrate:v1:<sha256(objectId)>` with SET NX EX.
 * Hashing keeps plain URLs out of Redis keys (same convention as
 * ProviderAnnounceGuard / InboundIdempotencyGuard).
 */
export class RedisRelayHydrationClaims implements RelayHydrationClaims {
  constructor(
    private readonly redis: RelayHydrationRedis,
    private readonly ttlSeconds = 24 * 3600,
  ) {}

  private key(objectId: string): string {
    return `ap:relay-hydrate:v1:${createHash("sha256").update(objectId).digest("hex")}`;
  }

  async claim(objectId: string): Promise<boolean> {
    return (await this.redis.set(this.key(objectId), "1", "EX", this.ttlSeconds, "NX")) === "OK";
  }

  async release(objectId: string): Promise<void> {
    await this.redis.del(this.key(objectId));
  }
}

export type RelayHydrationSkipReason =
  | "not-announce"
  | "inline-object"
  | "not-url"
  | "duplicate"
  | "saturated";

export type RelayHydrationRejectReason =
  | "fetch-failed"
  | "not-object"
  | "unsupported-type"
  | "id-mismatch"
  | "missing-author"
  | "cross-origin-author"
  | "not-public"
  | "policy";

export type RelayHydrationOutcome =
  | {
      status: "hydrated";
      activity: Record<string, unknown>;
      object: Record<string, unknown>;
      objectId: string;
      authorUri: string;
    }
  | { status: "skipped"; reason: RelayHydrationSkipReason }
  | {
      status: "rejected";
      reason: RelayHydrationRejectReason;
      detail?: string;
      /** The fetch failed for a reason that may pass (timeout, network, 5xx/429): trying again later may work. */
      retryable?: true;
    };

export interface RelayObjectScreenInput {
  objectId: string;
  object: Record<string, unknown>;
  authorUri: string;
  authorHost: string;
}

export interface RelayAnnounceHydratorDeps {
  /** Normally RemoteFetchService#fetch bound to a relay-specific instance. */
  fetch(request: RemoteFetchRequest): Promise<RemoteFetchResult>;
  claims?: RelayHydrationClaims;
  /** Fetches allowed in flight at once in this process. Default 8. */
  maxInFlight?: number;
  onClaimError?(error: unknown): void;
}

export class RelayAnnounceHydrator {
  private inFlight = 0;
  private readonly maxInFlight: number;

  constructor(private readonly deps: RelayAnnounceHydratorDeps) {
    this.maxInFlight = Math.max(1, deps.maxInFlight ?? 8);
  }

  /**
   * `screen` is the policy check for the fetched object's author (domain
   * block, MRF subject policy, spam). Return a short label such as
   * "domain-blocked" to refuse, or null to accept.
   */
  async hydrate(
    activity: Record<string, unknown>,
    screen?: (input: RelayObjectScreenInput) => Promise<string | null>,
  ): Promise<RelayHydrationOutcome> {
    if (activity["type"] !== "Announce") return { status: "skipped", reason: "not-announce" };
    const rawObject = activity["object"];
    if (typeof rawObject !== "string") return { status: "skipped", reason: "inline-object" };
    const objectUrl = parseHttpsUrl(rawObject.trim());
    if (!objectUrl) return { status: "skipped", reason: "not-url" };

    if (this.inFlight >= this.maxInFlight) return { status: "skipped", reason: "saturated" };
    // Reserve the slot before any await so concurrent calls can't overshoot.
    this.inFlight++;
    let holdsClaim = false;
    let keepClaim = true;
    // The origin id claimed for a copied post; given back with the copy's claim on any failed exit.
    let originClaim: string | null = null;
    try {
      if (this.deps.claims) {
        let claimed: boolean;
        try {
          claimed = await this.deps.claims.claim(objectUrl);
        } catch (error) {
          // Dedupe is an optimisation: without Redis, fetch anyway.
          this.deps.onClaimError?.(error);
          claimed = true;
        }
        if (!claimed) return { status: "skipped", reason: "duplicate" };
        holdsClaim = true;
      }

      let fetched: RemoteFetchResult;
      try {
        fetched = await this.deps.fetch({ url: objectUrl });
      } catch (error) {
        keepClaim = false;
        return { status: "rejected", reason: "fetch-failed", detail: errorMessage(error), retryable: true };
      }

      if (!fetched.ok) {
        if (isTransientRefusal(fetched)) {
          keepClaim = false;
          return { status: "rejected", reason: "fetch-failed", detail: fetched.reason, retryable: true };
        }
        return { status: "rejected", reason: "fetch-failed", detail: fetched.reason };
      }

      // A server that announces its cached copy of someone else's post (Bonfire, for one) serves that
      // copy under the post's own id on its origin. The origin is the source of truth, so the post is
      // read once more from that id and must be served there under the same id; one hop only.
      let canonicalUrl = objectUrl;
      let body: unknown = fetched.body;
      const servedId = canonicalIdOnOtherHost(objectUrl, body);
      if (servedId) {
        if (this.deps.claims) {
          let claimed: boolean;
          try {
            claimed = await this.deps.claims.claim(servedId);
          } catch (error) {
            this.deps.onClaimError?.(error);
            claimed = true;
          }
          if (!claimed) return { status: "skipped", reason: "duplicate" };
          originClaim = servedId;
        }
        // A transient origin failure gives both claims back (the copy's and the origin's, in `finally`),
        // so a later relay copy retries, as after a transient first fetch.
        const releaseOrigin = () => {
          keepClaim = false;
        };
        // RemoteFetchService already follows a cross-origin id to its home server and verifies it there;
        // its finalUrl then sits on the origin, and that body is reused rather than read a second time.
        const verifiedAtOrigin = sameHost(fetched.finalUrl, servedId);
        let origin: RemoteFetchResult;
        try {
          origin = verifiedAtOrigin ? fetched : await this.deps.fetch({ url: servedId });
        } catch (error) {
          releaseOrigin();
          return { status: "rejected", reason: "fetch-failed", detail: errorMessage(error), retryable: true };
        }
        if (!origin.ok) {
          if (isTransientRefusal(origin)) {
            releaseOrigin();
            return { status: "rejected", reason: "fetch-failed", detail: origin.reason, retryable: true };
          }
          return { status: "rejected", reason: "fetch-failed", detail: origin.reason };
        }
        canonicalUrl = servedId;
        body = origin.body;
      }

      const verdict = await this.verify(canonicalUrl, body, screen);
      if ("status" in verdict) return verdict;
      return {
        status: "hydrated",
        activity: { ...activity, object: verdict.object },
        object: verdict.object,
        objectId: canonicalUrl,
        authorUri: verdict.authorUri,
      };
    } catch (error) {
      keepClaim = false;
      throw error;
    } finally {
      this.inFlight--;
      if (holdsClaim && !keepClaim && this.deps.claims) {
        await this.deps.claims.release(objectUrl).catch((error: unknown) => this.deps.onClaimError?.(error));
      }
      if (originClaim && !keepClaim && this.deps.claims) {
        await this.deps.claims.release(originClaim).catch((error: unknown) => this.deps.onClaimError?.(error));
      }
    }
  }

  private async verify(
    objectUrl: string,
    body: unknown,
    screen: ((input: RelayObjectScreenInput) => Promise<string | null>) | undefined,
  ): Promise<Extract<RelayHydrationOutcome, { status: "rejected" }> | { object: Record<string, unknown>; authorUri: string }> {
    if (!isRecord(body)) return { status: "rejected", reason: "not-object" };
    const object = body;

    const types = ([] as unknown[]).concat(object["type"] ?? []);
    if (!types.some((type) => typeof type === "string" && RELAY_HYDRATABLE_OBJECT_TYPES.has(type))) {
      return { status: "rejected", reason: "unsupported-type" };
    }

    // Exact id match: the object must be the one the relay announced, served
    // by its own origin (RemoteFetchService already refetches from `id` when
    // the origin disagrees, so anything else here is a mismatch).
    if (object["id"] !== objectUrl) return { status: "rejected", reason: "id-mismatch" };

    const objectHost = new URL(objectUrl).host.toLowerCase();
    const authors = ([] as unknown[]).concat(object["attributedTo"] ?? []).map(refOf);
    if (authors.length === 0 || authors.some((author) => author === null)) {
      return { status: "rejected", reason: "missing-author" };
    }
    for (const author of authors as string[]) {
      if (httpsHostOf(author) !== objectHost) {
        return { status: "rejected", reason: "cross-origin-author" };
      }
    }
    const authorUri = authors[0] as string;

    const to = ([] as unknown[]).concat(object["to"] ?? []);
    if (!to.some((entry) => typeof entry === "string" && AS_PUBLIC.has(entry))) {
      return { status: "rejected", reason: "not-public" };
    }

    if (screen) {
      const refusal = await screen({
        objectId: objectUrl,
        object,
        authorUri,
        authorHost: new URL(authorUri).hostname.toLowerCase(),
      });
      if (refusal) return { status: "rejected", reason: "policy", detail: refusal };
    }

    return { object, authorUri };
  }
}

/**
 * The id the announced URL's server gave the document, when it is an https URL on another host: the
 * announced URL was a copy, and the document's own id is where its origin serves it. Null otherwise.
 */
function canonicalIdOnOtherHost(objectUrl: string, body: unknown): string | null {
  if (!isRecord(body) || typeof body["id"] !== "string" || body["id"] === objectUrl) return null;
  const servedId = parseHttpsUrl(body["id"].trim());
  if (!servedId || servedId !== body["id"]) return null;
  return new URL(servedId).host.toLowerCase() !== new URL(objectUrl).host.toLowerCase() ? servedId : null;
}

function sameHost(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.protocol === right.protocol && left.host.toLowerCase() === right.host.toLowerCase();
  } catch {
    return false;
  }
}

function parseHttpsUrl(value: string): string | null {
  if (value.length === 0 || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
    return url.href === value ? value : null;
  } catch {
    return null;
  }
}

function httpsHostOf(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

function refOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (isRecord(value) && typeof value["id"] === "string") return value["id"];
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
