/**
 * Whether an account may be suggested to someone, and what to show for it.
 *
 * Suggesting an account sends people to it, so only accounts that asked to be
 * found are suggested:
 *  - ActivityPub: the actor must set Mastodon's indexable flag (toot:indexable
 *    true) and must not have turned discoverable off.
 *  - ATProto: there is no indexable flag, so an account that hides from
 *    logged-out viewers (the !no-unauthenticated label) is never suggested. It
 *    may be put in a starter pack by hand, as Bluesky allows (`allowHiddenFromLoggedOut`).
 *  - Both: an account with a no-indexing tag such as #NoAI or #NoBots
 *    (SEARCH_OPTOUT_TAGS, any case) in its bio or its pinned posts is never
 *    suggested, even when it is indexable.
 *
 * Every answer, yes or no, is kept for a day, so a busy interest does not
 * fetch the same profile again and a change of mind is seen within a day.
 */
import { accountAddress } from "./AccountAddress.js";
import { htmlToText } from "../utils/htmlToText.js";
import { createHash } from "node:crypto";
import { extractAtprotoTagsFromFacets, extractAtprotoTagsFromRecordTags, extractHashtagsFromActivityPubTags } from "../utils/hashtags.js";
import {
  getIndexableValue,
  getSearchableBy,
  hasPublicSearchOptOut,
  hasSearchOptOutTag,
  textHasSearchOptOutTag,
} from "../utils/searchConsent.js";

export interface DiscoveryCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", ttlSeconds: number): Promise<unknown>;
}

/** The sidecar's RemoteFetchService, signed as the instance actor. */
export interface ApReader {
  fetch(request: { url: string; accept?: string; bypassCache?: boolean }): Promise<
    | { ok: true; body?: unknown; finalUrl: string }
    | { ok: false; status: number; reason: string; remoteStatus?: number }
  >;
}

/** A JSON GET against the public AppView. */
export type AppViewGet = (path: string, params: Record<string, string | string[]>) => Promise<unknown>;

export interface SuggestableAccount {
  protocol: "ap" | "at";
  actorUri: string | null;
  did: string | null;
  handle: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  summary: string | null;
  /** A group or community (an actor of type Group), which people post to together. */
  group?: true;
  /** Featured hashtags (Mastodon's featuredTags), lower case without #. */
  featuredTags: string[];
}

export type ConsentAnswer = { ok: true; account: SuggestableAccount } | { ok: false; reason: string };

const CACHE_TTL_SECONDS = 24 * 60 * 60;
const MAX_PINNED = 5;
const MAX_FEATURED_TAGS = 20;
const SUMMARY_MAX = 500;
export const ACTOR_TYPES = new Set(["Person", "Service", "Application", "Group", "Organization"]);
const NO_UNAUTHENTICATED = "!no-unauthenticated";
export const DID_PATTERN = /^did:(plc|web):[a-zA-Z0-9._:%-]{1,2000}$/;

/** How many accounts of each network were looked at and accepted, and why others weren't. Totals only, for the log. */
export function networkTotals(checks: { protocol: "ap" | "at"; answer: ConsentAnswer | undefined }[]): Record<string, unknown> {
  const totals = { ap: { checked: 0, accepted: 0, refused: {} as Record<string, number> }, at: { checked: 0, accepted: 0, refused: {} as Record<string, number> } };
  for (const { protocol, answer } of checks) {
    const network = totals[protocol];
    network.checked += 1;
    if (answer?.ok) network.accepted += 1;
    else {
      const reason = answer?.reason ?? "out_of_time";
      network.refused[reason] = (network.refused[reason] ?? 0) + 1;
    }
  }
  return totals;
}

/** Accounts of each network in an answer, for the log. */
export function shownByNetwork(accounts: { protocol: "ap" | "at" }[]): { ap: number; at: number } {
  const ap = accounts.filter((account) => account.protocol === "ap").length;
  return { ap, at: accounts.length - ap };
}

export function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value == null ? [] : [value];
}

export function httpsUrl(value: unknown): string | null {
  const raw = typeof value === "string" ? value : record(value)?.["href"] ?? record(value)?.["url"] ?? record(value)?.["id"];
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export function plainText(value: unknown, max = SUMMARY_MAX): string | null {
  if (typeof value !== "string") return null;
  const text = htmlToText(value).replace(/\s+/gu, " ").trim();
  return text ? text.slice(0, max) : null;
}

const cacheKey = (id: string) => `discovery:consent:v1:${createHash("sha256").update(id).digest("hex")}`;

/**
 * The items of a collection or of its first page. A first page given by URL is
 * read once, from the actor's own server. complete is false when a page could
 * not be read, or the collection says it has items and none were found.
 */
export async function readCollectionItems(
  ap: ApReader,
  actorId: string,
  collection: unknown,
): Promise<{ items: unknown[]; complete: boolean }> {
  const c = record(collection);
  if (!c) return { items: [], complete: true };
  const direct = asArray(c["orderedItems"] ?? c["items"]);
  if (direct.length) return { items: direct, complete: true };
  let first: Record<string, unknown> | null = record(c["first"]);
  if (!first && typeof c["first"] === "string") {
    const url = httpsUrl(c["first"]);
    if (!url || !sameOrigin(url, actorId)) return { items: [], complete: false };
    const fetched = await ap.fetch({ url });
    if (!fetched.ok) return { items: [], complete: false };
    first = record(fetched.body);
  }
  const items = first ? asArray(first["orderedItems"] ?? first["items"]) : [];
  const total = Number(c["totalItems"]);
  return { items, complete: items.length > 0 || !(Number.isFinite(total) && total > 0) };
}

export class AccountConsentChecker {
  constructor(private readonly deps: {
    ap: ApReader;
    appView: AppViewGet;
    cache: DiscoveryCache;
    /** Whether an actor is an account of a Pod here. */
    isOurs?: (actorUri: string) => boolean;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /**
   * Checks an ActivityPub actor by its URI. `ours`: an account of a Pod here. Those are indexable unless their
   * owner turned Discoverable off (activity-pods, search-consent), which the profile itself doesn't state.
   * `allowUnstated`: a profile that says nothing about being indexed is not a no (Loops' never do). Only for showing
   * something its owner made discoverable itself, such as a starter kit; kept apart, so that it never counts for
   * suggesting the account. A profile that says no still means no.
   */
  async checkActor(
    actorUri: string,
    { ours = this.deps.isOurs?.(actorUri) ?? false, allowUnstated = false }: { ours?: boolean; allowUnstated?: boolean } = {},
  ): Promise<ConsentAnswer> {
    const kind = ours ? "ap-ours" : allowUnstated ? "ap-unstated" : "ap";
    return this.cached(`${kind}:${actorUri}`, () => this.readActor(actorUri, ours || allowUnstated));
  }

  /**
   * Checks an ATProto account by its DID. `allowHiddenFromLoggedOut`: hiding from logged-out viewers alone is not a
   * no. Kept apart, so that such a yes never counts for suggestions.
   */
  async checkDid(did: string, { allowHiddenFromLoggedOut = false }: { allowHiddenFromLoggedOut?: boolean } = {}): Promise<ConsentAnswer> {
    if (!DID_PATTERN.test(did)) return { ok: false, reason: "invalid_did" };
    return this.cached(`${allowHiddenFromLoggedOut ? "at-any-viewer" : "at"}:${did}`, () => this.readAtProfile(did, allowHiddenFromLoggedOut));
  }

  /** The kept answer for an account, or a fresh read that is then kept (failures to read are not kept). */
  private async cached(id: string, read: () => Promise<ConsentAnswer>): Promise<ConsentAnswer> {
    const key = cacheKey(id);
    try {
      const hit = await this.deps.cache.get(key);
      if (hit) return JSON.parse(hit) as ConsentAnswer;
    } catch {
      // A cache miss or a bad entry: read it again.
    }
    let answer: ConsentAnswer;
    try {
      answer = await read();
    } catch (error) {
      // Not kept: a failure to read is not the account's answer.
      this.deps.logger?.warn("discovery: account check failed", { id, error: error instanceof Error ? error.message : String(error) });
      return { ok: false, reason: "unreadable" };
    }
    if (answer.ok || (answer.reason !== "unreadable" && answer.reason !== "pins_unchecked")) {
      await this.deps.cache.set(key, JSON.stringify(answer), "EX", CACHE_TTL_SECONDS).catch(() => undefined);
    }
    return answer;
  }

  private async readActor(actorUri: string, ours: boolean): Promise<ConsentAnswer> {
    const fetched = await this.deps.ap.fetch({ url: actorUri });
    if (!fetched.ok) return { ok: false, reason: fetched.status === 404 || fetched.status === 410 ? "gone" : "unreadable" };
    const actor = record(fetched.body);
    const id = httpsUrl(actor?.["id"]);
    if (!actor || !id || !sameOrigin(id, fetched.finalUrl)) return { ok: false, reason: "not_an_actor" };
    const types = asArray(actor["type"]).filter((t): t is string => typeof t === "string");
    if (!types.some((t) => ACTOR_TYPES.has(t))) return { ok: false, reason: "not_an_actor" };

    const indexable = getIndexableValue(actor) ?? (ours && getSearchableBy(actor).length === 0);
    if (!indexable) return { ok: false, reason: "not_indexable" };
    const discoverable = actor["discoverable"] ?? actor["http://joinmastodon.org/ns#discoverable"] ?? actor["toot:discoverable"];
    if (discoverable === false || discoverable === "false") return { ok: false, reason: "not_discoverable" };
    if (hasPublicSearchOptOut(actor)) return { ok: false, reason: "opt_out_tag" };

    const pinned = await this.pinnedCheck(id, actor["featured"]);
    if (pinned !== "clear") return { ok: false, reason: pinned };

    return {
      ok: true,
      account: {
        protocol: "ap",
        actorUri: id,
        did: null,
        handle: await accountAddress(actor, id, this.deps.ap),
        displayName: plainText(actor["name"], 200),
        avatarUrl: httpsUrl(asArray(actor["icon"])[0]),
        summary: plainText(actor["summary"]),
        ...(types.includes("Group") ? { group: true as const } : {}),
        featuredTags: await this.featuredTags(id, actor["featuredTags"]),
      },
    };
  }

  /**
   * Checks the pinned posts (the featured collection, at most five). A list or
   * post that can't be read is a pin that can't be checked, so the account is
   * left out rather than suggested unchecked.
   */
  private async pinnedCheck(actorId: string, featured: unknown): Promise<"clear" | "opt_out_tag" | "pins_unchecked"> {
    if (featured == null) return "clear";
    let collection: unknown = featured;
    if (typeof featured === "string") {
      const url = httpsUrl(featured);
      if (!url || !sameOrigin(url, actorId)) return "pins_unchecked";
      const fetched = await this.deps.ap.fetch({ url });
      if (!fetched.ok) return fetched.status === 404 || fetched.status === 410 ? "clear" : "pins_unchecked";
      collection = fetched.body;
    }
    const { items, complete } = await readCollectionItems(this.deps.ap, actorId, collection);
    if (!complete) return "pins_unchecked";
    for (const item of items.slice(0, MAX_PINNED)) {
      let post: unknown = item;
      if (typeof item === "string") {
        const itemUrl = httpsUrl(item);
        if (!itemUrl || !sameOrigin(itemUrl, actorId)) return "pins_unchecked";
        const fetched = await this.deps.ap.fetch({ url: itemUrl });
        if (!fetched.ok) {
          if (fetched.status === 404 || fetched.status === 410) continue;
          return "pins_unchecked";
        }
        post = fetched.body;
      }
      if (hasPublicSearchOptOut(post)) return "opt_out_tag";
    }
    return "clear";
  }

  private async featuredTags(actorId: string, featuredTags: unknown): Promise<string[]> {
    let collection: unknown = featuredTags;
    if (typeof featuredTags === "string") {
      const url = httpsUrl(featuredTags);
      if (!url || !sameOrigin(url, actorId)) return [];
      const fetched = await this.deps.ap.fetch({ url });
      if (!fetched.ok) return [];
      collection = fetched.body;
    }
    const { items } = await readCollectionItems(this.deps.ap, actorId, collection);
    return extractHashtagsFromActivityPubTags(items).slice(0, MAX_FEATURED_TAGS);
  }

  private async readAtProfile(did: string, allowHiddenFromLoggedOut: boolean): Promise<ConsentAnswer> {
    let profile: Record<string, unknown> | null;
    try {
      profile = record(await this.deps.appView("app.bsky.actor.getProfile", { actor: did }));
    } catch (error) {
      // The AppView answers 400 for an account that was deleted, deactivated or taken down.
      if (error instanceof Error && /^HTTP 400\b/u.test(error.message)) return { ok: false, reason: "gone" };
      throw error;
    }
    if (!profile || profile["did"] !== did) return { ok: false, reason: "unreadable" };
    const labels = asArray(profile["labels"]).map((label) => record(label)?.["val"]);
    if (!allowHiddenFromLoggedOut && labels.includes(NO_UNAUTHENTICATED)) return { ok: false, reason: "hidden_from_logged_out" };
    const viewer = record(profile["viewer"]);
    if (viewer?.["blockedBy"] === true) return { ok: false, reason: "blocked" };
    if (textHasSearchOptOutTag(profile["description"])) return { ok: false, reason: "opt_out_tag" };

    const pinned = record(profile["pinnedPost"])?.["uri"];
    if (typeof pinned === "string" && pinned.startsWith(`at://${did}/`)) {
      const posts = record(await this.deps.appView("app.bsky.feed.getPosts", { uris: [pinned] }));
      for (const post of asArray(posts?.["posts"])) {
        const value = record(record(post)?.["record"]);
        if (!value) continue;
        const tags = [
          ...extractAtprotoTagsFromFacets(value["facets"]),
          ...extractAtprotoTagsFromRecordTags(value["tags"]),
        ];
        if (hasSearchOptOutTag(tags) || textHasSearchOptOutTag(value["text"])) return { ok: false, reason: "opt_out_tag" };
      }
    }

    const handle = typeof profile["handle"] === "string" && profile["handle"] !== "handle.invalid" ? profile["handle"] : null;
    return {
      ok: true,
      account: {
        protocol: "at",
        actorUri: null,
        did,
        handle,
        displayName: plainText(profile["displayName"], 200),
        avatarUrl: httpsUrl(profile["avatar"]),
        summary: plainText(profile["description"]),
        featuredTags: [],
      },
    };
  }
}
