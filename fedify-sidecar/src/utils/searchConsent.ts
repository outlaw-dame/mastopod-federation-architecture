import { extractHashtagsFromActivityPubTags, extractHashtagsFromText } from "./hashtags.js";
import { htmlToText } from "./htmlToText.js";

export const AS_PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
export const FEP_268D_CONTEXT = "https://w3id.org/fep/268d";
export const SEARCHABLE_BY_IRI = "http://fedibird.com/ns#searchableBy";
export const TOOT_INDEXABLE_IRI = "http://joinmastodon.org/ns#indexable";
export const TOOT_INDEXABLE_SHORT = "toot:indexable";

const AS_PUBLIC_ALIASES = new Set([AS_PUBLIC, "as:Public", "Public"]);
const SEARCHABLE_BY_KEYS = ["searchableBy", SEARCHABLE_BY_IRI] as const;
const INDEXABLE_KEYS = ["indexable", TOOT_INDEXABLE_IRI, TOOT_INDEXABLE_SHORT] as const;

export type PublicSearchConsentSource =
  | "object_searchableBy"
  | "actor_searchableBy"
  | "actor_indexable"
  | "none";

export interface PublicSearchConsentSignal {
  raw: string[];
  isPublic: boolean;
  explicitlySet: boolean;
  source: PublicSearchConsentSource;
  objectSearchableBy: string[];
  actorSearchableBy: string[];
  actorIndexable: boolean | null;
  actorIndexableExplicit: boolean;
  /**
   * The author's toot:discoverable, when ActivityPods' delivery handoff
   * supplies it. false keeps the author's posts off relays.
   */
  actorDiscoverable?: boolean | null;
  policyOptOut?: boolean;
  /**
   * The author's profile could not be read just now, so their choice is
   * unknown. Not a refusal: it must never remove what is already indexed.
   */
  unresolved?: boolean;
  /**
   * The post may be found by its hashtags even when its author's account is
   * out of search, as on Mastodon. Only true when the author's profile was
   * read and neither it nor the post carries an opt-out tag, noindex or a
   * narrower searchableBy of the post's own.
   */
  hashtagDiscoverable?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toArray<T>(value: T | T[] | null | undefined): T[] {
  return Array.isArray(value) ? value : value != null ? [value] : [];
}

function normalizeIri(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  return AS_PUBLIC_ALIASES.has(trimmed) ? AS_PUBLIC : trimmed;
}

function extractUriFromNode(value: unknown): string | null {
  const direct = normalizeIri(value);
  if (direct) {
    return direct;
  }

  const record = asRecord(value);
  if (!record) {
    return null;
  }

  return normalizeIri(record["id"] ?? record["@id"] ?? record["href"]);
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values));
}

export function resolveSearchableBy(rawValue: unknown): string[] {
  if (rawValue == null || (Array.isArray(rawValue) && rawValue.length === 0)) {
    return [];
  }

  return unique(
    toArray(rawValue)
      .map((entry) => extractUriFromNode(entry))
      .filter((entry): entry is string => typeof entry === "string"),
  );
}

export function getSearchableBy(object: unknown): string[] {
  const record = asRecord(object);
  if (!record) {
    return [];
  }

  for (const key of SEARCHABLE_BY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      return resolveSearchableBy(record[key]);
    }
  }

  return [];
}

export function getIndexableValue(actor: unknown): boolean | null {
  const record = asRecord(actor);
  if (!record) {
    return null;
  }

  for (const key of INDEXABLE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      continue;
    }

    const raw = record[key];
    if (typeof raw === "boolean") {
      return raw;
    }
    if (raw === "true") {
      return true;
    }
    if (raw === "false") {
      return false;
    }
  }

  return null;
}

/**
 * Community tags that ask not to be indexed, crawled, scraped or used for AI,
 * compared in lower case (#NoAI and #noai are one tag). An actor or post with
 * one in its bio, text or tags is kept out of public search and discovery,
 * even when it is otherwise indexable.
 */
export const SEARCH_OPTOUT_TAGS: ReadonlySet<string> = new Set([
  "noai", "noindex", "noindexing", "nocrawl", "nocrawling", "noscrape", "noscraping",
  "nobot", "nobots", "robotstxt", "nollm", "nollms", "nosearch",
]);

/** Whether any of these hashtags (any case, with or without #) is a no-indexing tag. */
export function hasSearchOptOutTag(tags: Iterable<string>): boolean {
  for (const tag of tags) {
    if (SEARCH_OPTOUT_TAGS.has(tag.replace(/^#+/u, "").toLowerCase())) return true;
  }
  return false;
}

/**
 * The hashtags of a text that may be HTML or plain, read twice: as shown, and with a break at every tag but those
 * of a link straight after a # (Mastodon has #<span>NoAI</span>). Neither reads what is inside a tag, such as an address.
 */
function hashtagsIn(text: string): string[] {
  const apart = text.replace(/#(?:<\/?(?:a|b|em|i|span|strong)\b[^<>]*>)+/giu, "#").replace(/<[a-z/!][^<>]*>/giu, " ");
  return [...extractHashtagsFromText(htmlToText(text)), ...extractHashtagsFromText(apart)];
}

/** Whether this text (HTML or plain) carries a no-indexing hashtag. */
export function textHasSearchOptOutTag(text: unknown): boolean {
  return typeof text === "string" && hasSearchOptOutTag(hashtagsIn(text));
}

function booleanFlag(value: unknown): boolean | null {
  return value === true || value === "true" ? true : value === false || value === "false" ? false : null;
}

/**
 * Local public discovery exclusion; these community tags are not FEP terms.
 * ignoreIndexable: read only the tags and noindex, for an author whose post
 * states its own searchableBy, which FEP-268d puts above the account's
 * indexable.
 */
export function hasPublicSearchOptOut(value: unknown, options: { ignoreIndexable?: boolean } = {}): boolean {
  const record = asRecord(value);
  if (!record) return false;
  if (booleanFlag(record["noindex"]) === true ||
      (options.ignoreIndexable !== true && INDEXABLE_KEYS.some(key => booleanFlag(record[key]) === false))) return true;
  const tags = extractHashtagsFromActivityPubTags(record["tag"]);
  for (const field of ["summary", "content", "name"]) {
    const text = record[field];
    if (typeof text === "string") tags.push(...hashtagsIn(text));
  }
  return hasSearchOptOutTag(tags);
}

export function normalizeSearchableByForOutput(
  value: string[] | string | null | undefined,
): string | string[] | undefined {
  const normalized = resolveSearchableBy(value);
  if (normalized.length === 0) {
    return undefined;
  }

  return normalized.length === 1 ? normalized[0] : normalized;
}

export function isPublicAddressed(object: unknown): boolean {
  const record = asRecord(object);
  if (!record) {
    return false;
  }

  return ["to", "cc"].some((field) =>
    toArray(record[field])
      .map((entry) => extractUriFromNode(entry))
      .some((entry) => entry === AS_PUBLIC),
  );
}

/**
 * Whether anyone can read the post an activity brings: the activity and its object each name Public wherever they
 * state an audience, and one of them does. Neither stating one isn't public.
 */
export function isPublicPost(activity: unknown): boolean {
  const stated = [asRecord(activity), asRecord(asRecord(activity)?.["object"])].filter((part) => part && (part["to"] != null || part["cc"] != null));
  return stated.length > 0 && stated.every(isPublicAddressed);
}

/** Whether a to/cc value names Public, in any of its valid spellings. */
export function audienceIncludesPublic(value: unknown): boolean {
  return toArray(value).some((entry) => extractUriFromNode(entry) === AS_PUBLIC);
}

const CARRIES_A_POST = new Set(["Create", "Update", "Announce", "Add", "Delete"]);

/**
 * Whether an activity brings a post whose own audience leaves Public out, whatever the activity itself says. The post
 * decides: a followers-only or direct post in an activity addressed to everyone is still private. An activity passed on
 * (a community's Announce of a Create) is looked into as well. A post that states no audience says nothing.
 */
export function carriesPrivatePost(activity: unknown, depth = 0): boolean {
  const record = asRecord(activity);
  if (!record || depth > 2 || !toArray(record["type"]).some((type) => CARRIES_A_POST.has(String(type)))) return false;
  return toArray(record["object"]).some((entry) => {
    const post = asRecord(entry);
    if (!post) return false;
    const statesAudience = [...toArray(post["to"]), ...toArray(post["cc"])].length > 0;
    return (statesAudience && !isPublicAddressed(post)) || carriesPrivatePost(post, depth + 1);
  });
}

const POST_TYPES = new Set(["Note", "Article", "Page"]);

/**
 * The id of a post whose author's edit says it is no longer addressed to
 * Public at all, or null. Only the author's own post on their own host, and
 * only when the post states its audience: silence is not a change.
 */
export function postMadePrivate(activity: unknown, actorUri: string): string | null {
  const update = asRecord(activity);
  const post = asRecord(update?.["object"]);
  if (update?.["type"] !== "Update" || !post || !POST_TYPES.has(String(post["type"]))) return null;
  const id = post["id"];
  const authors = toArray(post["attributedTo"]).map((entry) => extractUriFromNode(entry));
  // No stated author is fine: removal is still bound to the indexed author.
  if (typeof id !== "string" || authors.length > 1 || (authors.length === 1 && authors[0] !== actorUri)) return null;
  if (post["to"] == null && post["cc"] == null) return null;
  // The post's own audience decides, also in an Update addressed to everyone.
  if (isPublicAddressed(post)) return null;
  try {
    return new URL(id).host === new URL(actorUri).host ? id : null;
  } catch {
    return null;
  }
}

function includesPublic(searchableBy: string[]): boolean {
  return searchableBy.includes(AS_PUBLIC);
}

/** See PublicSearchConsentSignal.hashtagDiscoverable. An unread profile is never assumed to allow it. */
function allowsHashtagDiscovery(object: unknown, actor: Record<string, unknown> | null): boolean {
  const own = getSearchableBy(object);
  return actor !== null && (own.length === 0 || includesPublic(own)) &&
    !hasPublicSearchOptOut(object) && !hasPublicSearchOptOut(actor, { ignoreIndexable: true });
}

export function resolvePublicSearchConsent(
  object: unknown,
  options: { attributedToActor?: unknown; actorUnavailable?: boolean } = {},
): PublicSearchConsentSignal {
  const signal = resolveSearchConsent(object, options);
  return allowsHashtagDiscovery(object, asRecord(options.attributedToActor))
    ? { ...signal, hashtagDiscoverable: true }
    : signal;
}

function resolveSearchConsent(
  object: unknown,
  options: { attributedToActor?: unknown; actorUnavailable?: boolean } = {},
): PublicSearchConsentSignal {
  const objectSearchableBy = getSearchableBy(object);
  const actor = asRecord(options.attributedToActor);
  const actorDiscoverable = booleanFlag(actor?.["discoverable"] ?? actor?.["http://joinmastodon.org/ns#discoverable"]);
  const actorSearchableBy = getSearchableBy(actor);
  const actorIndexable = getIndexableValue(actor);
  if (hasPublicSearchOptOut(actor, { ignoreIndexable: includesPublic(objectSearchableBy) }) ||
      hasPublicSearchOptOut(object)) {
    return { raw: [], isPublic: false, explicitlySet: true, source: "none",
      objectSearchableBy, actorSearchableBy, actorIndexable,
      actorIndexableExplicit: actorIndexable !== null, actorDiscoverable, policyOptOut: true };
  }
  if (objectSearchableBy.length > 0) {
    return {
      raw: objectSearchableBy,
      isPublic: includesPublic(objectSearchableBy),
      explicitlySet: true,
      source: "object_searchableBy",
      objectSearchableBy,
      actorSearchableBy,
      actorIndexable,
      actorIndexableExplicit: actorIndexable !== null,
      actorDiscoverable,
    };
  }

  if (actorSearchableBy.length > 0) {
    return {
      raw: actorSearchableBy,
      isPublic: includesPublic(actorSearchableBy),
      explicitlySet: true,
      source: "actor_searchableBy",
      objectSearchableBy: [],
      actorSearchableBy,
      actorIndexable,
      actorIndexableExplicit: actorIndexable !== null,
      actorDiscoverable,
    };
  }

  if (actorIndexable !== null) {
    return {
      raw: [],
      isPublic: actorIndexable === true,
      explicitlySet: true,
      source: "actor_indexable",
      objectSearchableBy: [],
      actorSearchableBy: [],
      actorIndexable,
      actorIndexableExplicit: true,
      actorDiscoverable,
    };
  }

  return {
    raw: [],
    isPublic: false,
    explicitlySet: false,
    source: "none",
    objectSearchableBy: [],
    actorSearchableBy: [],
    actorIndexable: null,
    actorIndexableExplicit: false,
    actorDiscoverable,
    ...(options.actorUnavailable === true ? { unresolved: true } : {}),
  };
}

export function normalizePublicSearchConsent(value: unknown): PublicSearchConsentSignal | null {
  const record = asRecord(value);
  if (!record) {
    return null;
  }

  const objectSearchableBy = resolveSearchableBy(record["objectSearchableBy"]);
  const actorSearchableBy = resolveSearchableBy(record["actorSearchableBy"]);
  const raw = resolveSearchableBy(record["raw"]);
  const actorIndexable = getIndexableValue({ indexable: record["actorIndexable"] });
  const actorIndexableExplicit =
    typeof record["actorIndexableExplicit"] === "boolean"
      ? record["actorIndexableExplicit"]
      : actorIndexable !== null;

  const sourceValue = record["source"];
  const source: PublicSearchConsentSource =
    sourceValue === "object_searchableBy" ||
    sourceValue === "actor_searchableBy" ||
    sourceValue === "actor_indexable" ||
    sourceValue === "none"
      ? sourceValue
      : objectSearchableBy.length > 0
        ? "object_searchableBy"
        : actorSearchableBy.length > 0
          ? "actor_searchableBy"
          : actorIndexableExplicit
            ? "actor_indexable"
            : "none";

  const derivedRaw =
    source === "object_searchableBy"
      ? objectSearchableBy
      : source === "actor_searchableBy"
        ? actorSearchableBy
        : raw;
  const derivedIsPublic =
    source === "object_searchableBy"
      ? includesPublic(objectSearchableBy)
      : source === "actor_searchableBy"
        ? includesPublic(actorSearchableBy)
        : source === "actor_indexable"
          ? actorIndexable === true
          : false;

  return {
    raw: derivedRaw,
    isPublic: record["policyOptOut"] !== true && (actorIndexable !== false || source === "object_searchableBy") && record["isPublic"] !== false && derivedIsPublic,
    explicitlySet:
      typeof record["explicitlySet"] === "boolean" ? record["explicitlySet"] : source !== "none",
    source,
    objectSearchableBy,
    actorSearchableBy,
    actorIndexable,
    actorIndexableExplicit,
    actorDiscoverable: booleanFlag(record["actorDiscoverable"]),
    ...(record["policyOptOut"] === true ? { policyOptOut: true } : {}),
    ...(record["unresolved"] === true && source === "none" ? { unresolved: true } : {}),
    ...(record["hashtagDiscoverable"] === true ? { hashtagDiscoverable: true } : {}),
  };
}

export function isPublicSearchIndexable(
  object: unknown,
  options: { attributedToActor?: unknown; consent?: PublicSearchConsentSignal } = {},
): boolean {
  const consent =
    options.consent ?? resolvePublicSearchConsent(object, { attributedToActor: options.attributedToActor });

  const record = asRecord(object);
  const publicInTo = toArray(record?.["to"]).some(entry => extractUriFromNode(entry) === AS_PUBLIC);
  // FEP-268d: a post's own searchableBy goes before its author's indexable.
  const postDecides = consent.source === "object_searchableBy";
  return publicInTo && consent.isPublic && consent.explicitlySet &&
    consent.policyOptOut !== true && (postDecides || consent.actorIndexable !== false) &&
    !hasPublicSearchOptOut(object) &&
    !hasPublicSearchOptOut(options.attributedToActor, { ignoreIndexable: postDecides });
}

/**
 * Whether a post that is not searchable may still be found by its hashtags:
 * fully public (Public in `to`), and nothing on it or its author opts out.
 */
export function isPublicHashtagDiscoverable(object: unknown, consent: PublicSearchConsentSignal): boolean {
  return consent.hashtagDiscoverable === true &&
    (consent.objectSearchableBy.length === 0 || includesPublic(consent.objectSearchableBy)) &&
    audienceIncludesPublic(asRecord(object)?.["to"]) && !hasPublicSearchOptOut(object);
}
