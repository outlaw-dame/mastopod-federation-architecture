/**
 * Public starter packs and collections, indexed by the words and hashtags they are about, so packs can be matched to
 * a person's interests (PackSuggestions).
 *
 * What comes in, on both protocols equally:
 *  - ActivityPub: a FEP-7aa9 `FeaturedCollection` (Mastodon's Collections, Pixelfed's starter kits, and the packs our
 *    own Pods publish) in a public Create, Add or Update that the search indexer reads; a Delete, a Remove, or an
 *    Update that makes it private or undiscoverable, takes it out. Those nobody announces to us, Loops' starter kits
 *    among them, come in through the links people share (PackLinks).
 *  - ATProto: an `app.bsky.graph.starterpack` record create, update or delete from the relays we read
 *    (AtIngressRelevancePolicy admits them from any repo, on a per-repo budget).
 * Only what a pack says about itself is kept: its address, its curator, its name, a short description and the words
 * it is about. Members are not stored; who is in a pack is read from its origin when someone opens it.
 *
 * Storage is Valkey: one JSON document per pack (`disc:pack:v1:<sha256(uri)>`), and one sorted set per word
 * (`disc:packterm:v1:<word>`, newest first, at most MAX_PER_TERM packs), both kept for TTL_SECONDS after the pack's
 * last change, so a pack nobody touches for three months drops out by itself.
 */
import { createHash } from "node:crypto";
import { asCollection, isFedidevsPack } from "./FedidevsPack.js";

export const STARTERPACK_COLLECTION = "app.bsky.graph.starterpack";
export const MAX_TERMS_PER_PACK = 40;
export const MAX_PER_TERM = 500;
const TTL_SECONDS = 90 * 24 * 60 * 60;
const NAME_MAX = 200;
const DESCRIPTION_MAX = 1000;
const URI_MAX = 2048;
const TERM_PATTERN = /^[\p{L}\p{N}_]{2,100}$/u;
const AS_PUBLIC = new Set(["https://www.w3.org/ns/activitystreams#Public", "as:Public", "Public"]);
const DID_PATTERN = /^did:(plc|web):[a-zA-Z0-9._:%-]{1,2000}$/u;
const RKEY_PATTERN = /^[A-Za-z0-9._:~-]{1,512}$/u;

/** Words that say nothing about what a pack is about. */
const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "have", "in", "into", "is", "it", "its", "my",
  "of", "on", "or", "our", "so", "that", "the", "their", "these", "this", "to", "us", "we", "who", "with", "you",
  "your", "all", "some", "more", "most", "also", "here", "about", "folks", "people", "accounts", "account", "list",
  "pack", "packs", "starter", "starterpack", "collection", "collections", "follow", "follows", "new", "best", "great",
  "good", "cool", "awesome", "fediverse", "bluesky", "mastodon",
]);

export type PackProtocol = "ap" | "at";

export interface IndexedPack {
  uri: string;
  protocol: PackProtocol;
  /** ActivityPub actor URI or ATProto DID. */
  curator: string;
  name: string;
  description: string;
  /** Word → weight: the pack's topic 3, its hashtags 2, words of its name and description 1. */
  terms: Record<string, number>;
  /** ActivityPub totalItems as the pack states it; ATProto counts are read from the AppView when suggesting. */
  members: number | null;
  /** Its maker marked it sensitive: only for people who turned adult content on. */
  sensitive?: true;
  updatedAt: number;
}

/** The Valkey commands the index uses (ioredis). */
export interface PackIndexRedis {
  get(key: string): Promise<string | null>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  zrevrange(key: string, start: number, stop: number): Promise<string[]>;
  multi(): PackIndexMulti;
}
export interface PackIndexMulti {
  set(key: string, value: string, mode: "EX", seconds: number): PackIndexMulti;
  del(key: string): PackIndexMulti;
  zadd(key: string, score: number, member: string): PackIndexMulti;
  zrem(key: string, member: string): PackIndexMulti;
  zremrangebyrank(key: string, start: number, stop: number): PackIndexMulti;
  expire(key: string, seconds: number): PackIndexMulti;
  exec(): Promise<unknown>;
}

export const packKey = (uri: string) => `disc:pack:v1:${createHash("sha256").update(uri).digest("hex")}`;
export const termKey = (term: string) => `disc:packterm:v1:${term}`;

function normalizeTerm(value: string): string | null {
  const term = value.normalize("NFKC").toLowerCase().replace(/^#+/u, "");
  return TERM_PATTERN.test(term) ? term : null;
}

function plainText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/<[^>]{0,2000}>/gu, " ")
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/gu, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: "\"", "#39": "'", apos: "'", nbsp: " " }[e] ?? " "))
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, max);
}

/** The words a pack is about, with their weights (exported for tests). */
export function packTerms(input: { name: string; description: string; topic?: string | null; hashtags?: string[] }): Record<string, number> {
  const terms = new Map<string, number>();
  const add = (raw: string, weight: number) => {
    const term = normalizeTerm(raw);
    if (!term || STOPWORDS.has(term)) return;
    terms.set(term, Math.max(terms.get(term) ?? 0, weight));
  };
  if (input.topic) add(input.topic, 3);
  for (const tag of input.hashtags ?? []) add(tag, 2);
  const text = `${input.name}\n${input.description}`;
  for (const match of text.matchAll(/#([\p{L}\p{N}_]{2,100})/gu)) add(match[1]!, 2);
  // Words, and each pair of neighbours run together, so "Artificial Intelligence" also matches #ArtificialIntelligence.
  for (const line of text.split(/[\n.!?;:|•·,()[\]{}"]+/u)) {
    const words = line.split(/[^\p{L}\p{N}_]+/u).map((w) => w.normalize("NFKC").toLowerCase()).filter(Boolean);
    words.forEach((word, index) => {
      add(word, 1);
      const next = words[index + 1];
      if (next && !STOPWORDS.has(word) && !STOPWORDS.has(next)) add(`${word}${next}`, 1);
    });
  }
  return Object.fromEntries([...terms.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_TERMS_PER_PACK));
}

/** The words of a typed search that packs can be found by, as they are indexed. */
export function packSearchTerms(query: string): string[] {
  const words = query.slice(0, 200).split(/[^\p{L}\p{N}_]+/u).map((word) => normalizeTerm(word)).filter((word): word is string => word !== null);
  return [...new Set(words.filter((word) => !STOPWORDS.has(word)))].slice(0, 8);
}

function idOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return idOf(value[0]);
  if (value && typeof value === "object") {
    const id = (value as Record<string, unknown>)["id"] ?? (value as Record<string, unknown>)["@id"];
    return typeof id === "string" ? id : null;
  }
  return null;
}

function httpsUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > URI_MAX) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash ? url : null;
  } catch {
    return null;
  }
}

function hasType(object: Record<string, unknown>, type: string): boolean {
  const value = object["type"];
  return value === type || (Array.isArray(value) && value.includes(type));
}

function addressedToPublic(...objects: Record<string, unknown>[]): boolean {
  for (const object of objects) {
    for (const field of ["to", "cc"]) {
      const value = object[field];
      for (const entry of Array.isArray(value) ? value : [value]) {
        const id = idOf(entry);
        if (id && AS_PUBLIC.has(id)) return true;
      }
    }
  }
  return false;
}

function firstMapValue(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  for (const entry of Object.values(value as Record<string, unknown>)) if (typeof entry === "string") return entry;
  return "";
}

export type PackChange = { kind: "upsert"; pack: IndexedPack } | { kind: "remove"; uri: string; by: string };

/**
 * What an ActivityPub activity means for the index, or null when it is not about a pack. The activity's actor must
 * be the pack's curator, on the pack's own server; anything else is ignored.
 */
export function packChangeFromActivity(activity: unknown, now: number): PackChange | null {
  return changeFrom(activity, now, false);
}

/** `read`: the pack is what its own server answered, which Fedidevs may say of a maker elsewhere. */
function changeFrom(activity: unknown, now: number, read: boolean): PackChange | null {
  if (!activity || typeof activity !== "object" || Array.isArray(activity)) return null;
  const a = activity as Record<string, unknown>;
  const type = a["type"];
  const actor = httpsUrl(idOf(a["actor"]));
  if (!actor) return null;

  // A Remove names the pack, or one member's place in it: the latter matches no pack here, so it changes nothing.
  if (type === "Delete" || type === "Remove") {
    const target = httpsUrl(idOf(a["object"]));
    if (!target || target.origin !== actor.origin) return null;
    return { kind: "remove", uri: target.href, by: actor.href };
  }
  if (type !== "Create" && type !== "Update" && type !== "Add") return null;
  const object = a["object"];
  if (!object || typeof object !== "object" || Array.isArray(object)) return null;
  const o = object as Record<string, unknown>;
  if (!hasType(o, "FeaturedCollection")) return null;
  const id = httpsUrl(idOf(o["id"]));
  const curator = httpsUrl(idOf(o["attributedTo"]));
  if (!id || !curator || curator.href !== actor.href || (id.origin !== curator.origin && !(read && isFedidevsPack(id.href)))) return null;

  if (!addressedToPublic(o, a) || o["discoverable"] === false) {
    return { kind: "remove", uri: id.href, by: actor.href };
  }
  const name = plainText(o["name"], NAME_MAX) || plainText(firstMapValue(o["nameMap"]), NAME_MAX);
  if (!name) return null;
  const description = plainText(o["summary"], DESCRIPTION_MAX) || plainText(firstMapValue(o["summaryMap"]), DESCRIPTION_MAX);
  const topicValue = o["topic"];
  const topicName = topicValue && typeof topicValue === "object" && !Array.isArray(topicValue)
    ? (topicValue as Record<string, unknown>)["name"]
    : topicValue;
  const hashtags: string[] = [];
  for (const tag of Array.isArray(o["tag"]) ? o["tag"] : [o["tag"]]) {
    if (tag && typeof tag === "object" && hasType(tag as Record<string, unknown>, "Hashtag")) {
      const tagName = (tag as Record<string, unknown>)["name"];
      if (typeof tagName === "string") hashtags.push(tagName);
    }
    if (hashtags.length >= 20) break;
  }
  // Loops lists every hashtag of a kit by name; its topic is only the first.
  for (const tagName of Array.isArray(o["hashtags"]) ? o["hashtags"].slice(0, 20) : []) {
    if (typeof tagName === "string") hashtags.push(tagName);
  }
  const total = o["totalItems"];
  return {
    kind: "upsert",
    pack: {
      uri: id.href,
      protocol: "ap",
      curator: curator.href,
      name,
      description,
      terms: packTerms({ name, description, topic: typeof topicName === "string" ? topicName : null, hashtags }),
      members: typeof total === "number" && Number.isFinite(total) && total >= 0 ? Math.floor(total) : null,
      ...(o["sensitive"] === true ? { sensitive: true as const } : {}),
      updatedAt: now,
    },
  };
}

/**
 * A pack as its own server answers it now. Mastodon, Pixelfed and Loops give a collection no audience: `discoverable`
 * and being served are what make it public. An audience that is given still counts, so one without Public is private.
 */
export function packChangeFromDocument(answer: unknown, curator: string, now: number): PackChange | null {
  const document = asCollection(answer);
  const o = document && typeof document === "object" && !Array.isArray(document) ? (document as Record<string, unknown>) : null;
  const unaddressed = o?.["discoverable"] === true && o["to"] === undefined && o["cc"] === undefined;
  return changeFrom({ type: "Update", actor: curator, object: document, ...(unaddressed ? { to: "as:Public" } : {}) }, now, true);
}

/** What a verified ATProto starterpack record write means for the index, or null when it is not one. */
export function packChangeFromAtCommit(
  input: { did: string; operation: string; collection: string; rkey: string; record?: unknown },
  now: number,
): PackChange | null {
  if (input.collection !== STARTERPACK_COLLECTION) return null;
  if (!DID_PATTERN.test(input.did) || !RKEY_PATTERN.test(input.rkey)) return null;
  const uri = `at://${input.did}/${STARTERPACK_COLLECTION}/${input.rkey}`;
  if (input.operation === "delete") return { kind: "remove", uri, by: input.did };
  if (input.operation !== "create" && input.operation !== "update") return null;
  const record = input.record && typeof input.record === "object" && !Array.isArray(input.record)
    ? (input.record as Record<string, unknown>)
    : null;
  if (!record) return null;
  const name = plainText(record["name"], NAME_MAX);
  if (!name) return null;
  const description = plainText(record["description"], DESCRIPTION_MAX);
  return {
    kind: "upsert",
    pack: { uri, protocol: "at", curator: input.did, name, description, terms: packTerms({ name, description }), members: null, updatedAt: now },
  };
}

export class PackIndex {
  constructor(private readonly redis: PackIndexRedis) {}

  async apply(change: PackChange): Promise<void> {
    if (change.kind === "upsert") await this.upsert(change.pack);
    else await this.remove(change.uri, change.by);
  }

  /** Puts right a pack that was read at its own server, unless an update of it came in while it was being read. */
  correct(pack: IndexedPack): Promise<void> {
    return this.upsert(pack, pack.updatedAt);
  }

  async upsert(pack: IndexedPack, onlyRevision?: number): Promise<void> {
    const key = packKey(pack.uri);
    const before = await this.read(key);
    if (onlyRevision !== undefined && before?.updatedAt !== onlyRevision) return;
    // A pack can only be replaced by its own curator (an Update from another server names a URI that isn't its own).
    if (before && before.curator !== pack.curator) return;
    const multi = this.redis.multi();
    for (const term of Object.keys(before?.terms ?? {})) {
      if (!(term in pack.terms)) multi.zrem(termKey(term), key);
    }
    multi.set(key, JSON.stringify(pack), "EX", TTL_SECONDS);
    for (const term of Object.keys(pack.terms)) {
      multi.zadd(termKey(term), pack.updatedAt, key);
      multi.zremrangebyrank(termKey(term), 0, -(MAX_PER_TERM + 1));
      multi.expire(termKey(term), TTL_SECONDS);
    }
    await multi.exec();
  }

  async remove(uri: string, by: string): Promise<void> {
    const key = packKey(uri);
    const before = await this.read(key);
    if (!before || before.curator !== by) return;
    const multi = this.redis.multi();
    for (const term of Object.keys(before.terms)) multi.zrem(termKey(term), key);
    multi.del(key);
    await multi.exec();
  }

  /** Up to `perTerm` of the newest packs for each term, with the packs themselves. */
  async candidates(terms: string[], perTerm: number, maxPacks: number): Promise<IndexedPack[]> {
    const keys = new Set<string>();
    const lists = await Promise.all(terms.map((term) => this.redis.zrevrange(termKey(term), 0, perTerm - 1).catch(() => [] as string[])));
    for (const list of lists) for (const key of list) keys.add(key);
    const wanted = [...keys].slice(0, maxPacks);
    if (!wanted.length) return [];
    const raw = await this.redis.mget(...wanted);
    const out: IndexedPack[] = [];
    for (const value of raw) {
      const pack = parsePack(value);
      if (pack) out.push(pack);
    }
    return out;
  }

  private async read(key: string): Promise<IndexedPack | null> {
    return parsePack(await this.redis.get(key));
  }
}

function parsePack(value: string | null): IndexedPack | null {
  if (!value) return null;
  try {
    const pack = JSON.parse(value) as IndexedPack;
    if (typeof pack?.uri !== "string" || typeof pack.curator !== "string" || !pack.terms || typeof pack.terms !== "object") return null;
    return pack;
  } catch {
    return null;
  }
}
