/**
 * What large fediverse servers say is trending, through Mastodon's public
 * trends API (GET /api/v1/trends/tags, /api/v1/trends/statuses and /api/v1/trends/links), and their
 * public posts with one hashtag (GET /api/v1/timelines/tag/:tag).
 *
 * ATProto's relays carry the whole network; ActivityPub has no such place, so
 * what reaches this server alone would make the fediverse look smaller than it
 * is. A large server sees far more of it and says how many people used a
 * hashtag each day of the last week. The same people are seen by several
 * servers, so their counts are never added up: the largest one stands.
 *
 * Mastodon only trends posts by accounts that agreed to be discovered, and most
 * servers review trends first. Several servers run by different people are asked,
 * so none of them decides alone. DISCOVERY_FEDIVERSE_TRENDS_SERVERS names them
 * (hosts, comma separated); none is asked until it is set. Servers are asked only
 * for the public list, at most once per refresh; nothing about anyone here is sent.
 */
import { normalizeHashtag } from "../utils/hashtags.js";
import { asArray, httpsUrl, record } from "./AccountConsent.js";
import { languageCode, languageCodes } from "./Languages.js";
import type { JsonGet } from "./PopularAccounts.js";
import { pageOf } from "./SharedLinks.js";
import type { Picture } from "./TopicModel.js";

const MAX_SERVERS = 16;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/u;

export interface FediverseTag {
  tag: string;
  /** Different people in the last day, on the server that saw most. */
  people: number;
  /** On a usual day of the week before; null when the server gives no history to compare with. */
  usual: number | null;
}

export interface FediversePost {
  /** The post's ActivityPub id. */
  uri: string;
  /** Its web address. */
  url: string | null;
  actorUri: string;
  createdAt: number;
  /** Likes and boosts, on the server that saw most. */
  shares: number;
  /** Replies and quotes, on the server that saw most; servers before Mastodon 4.5 count no quotes. */
  talk: number;
  tags: string[];
  /** Its words, and the title of the page it links to. */
  text: string;
  langs: string[];
  /** Its first picture, or its video's still. */
  picture?: Picture | null;
}

export interface FediverseLink {
  url: string;
  title: string;
  description: string;
  image: string | null;
  /** Different people who shared it in the last day, on the server that saw most. */
  people: number;
  language: string | null;
}

/** The servers to ask, as the environment sets them; none by default. */
export function trendServers(env: NodeJS.ProcessEnv): string[] {
  return hostsNamed("DISCOVERY_FEDIVERSE_TRENDS_SERVERS", env["DISCOVERY_FEDIVERSE_TRENDS_SERVERS"]);
}

/** The hosts a setting names, comma separated; none for "off". */
export function hostsNamed(setting: string, value: string | undefined, most = MAX_SERVERS): string[] {
  const raw = (value ?? "").trim().toLowerCase();
  if (/^(off|false|0|no|none)$/u.test(raw)) return [];
  const hosts = raw.split(",").map((host) => host.trim()).filter(Boolean);
  for (const host of hosts) if (!HOST.test(host)) throw new Error(`${setting} must be host names, comma separated`);
  return [...new Set(hosts)].slice(0, most);
}

const count = (value: unknown): number => {
  const number = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
};

/** Different people a day, by how many UTC days ago. */
function peopleByDay(history: unknown, now: number): Map<number, number> {
  const today = Math.floor(now / DAY_MS);
  const days = new Map<number, number>();
  for (const item of asArray(history)) {
    const day = record(item);
    const at = Number(day?.["day"]);
    if (Number.isFinite(at)) days.set(today - Math.floor((at * 1000) / DAY_MS), count(day!["accounts"]));
  }
  return days;
}

/** The API gives whole UTC days, today's under way: the last 24 hours are today and the rest of yesterday. */
const lastDay = (days: Map<number, number>, now: number): number =>
  Math.round((days.get(0) ?? 0) + (days.get(1) ?? 0) * (1 - (now % DAY_MS) / DAY_MS));

/** One server's trending hashtags. Exported for tests. */
export function parseTrendTags(body: unknown, now: number): FediverseTag[] {
  const out: FediverseTag[] = [];
  for (const raw of asArray(body)) {
    const entry = record(raw);
    const tag = typeof entry?.["name"] === "string" ? normalizeHashtag(entry["name"], { allowMissingHash: true }) : null;
    if (!tag) continue;
    const days = peopleByDay(entry!["history"], now);
    const people = lastDay(days, now);
    if (!people) continue;
    const before = [...days].filter(([ago]) => ago >= 2 && ago <= 7).map(([, accounts]) => accounts);
    out.push({ tag, people, usual: before.length ? before.reduce((sum, n) => sum + n, 0) / before.length : null });
  }
  return out;
}

const said = (value: unknown, most: number): string => (typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, most) : "");

/** One server's trending links: pages with a title that people shared in the last day. Exported for tests. */
export function parseTrendLinks(body: unknown, now: number): FediverseLink[] {
  return asArray(body).flatMap((raw) => {
    const card = record(raw);
    const url = httpsUrl(card?.["url"]);
    const title = said(card?.["title"], 300);
    const people = lastDay(peopleByDay(card?.["history"], now), now);
    if (!url || !title || !people) return [];
    return [{ url, title, description: said(card!["description"], 1000), image: httpsUrl(card!["image"]), people, language: languageCode(card!["language"]) }];
  });
}

/** One server's trending posts: public first posts without a content warning. Exported for tests. */
function pictureOf(attachments: unknown[]): Picture | null {
  for (const raw of attachments) {
    const media = record(raw);
    if (!["image", "gifv", "video"].includes(String(media?.["type"]))) continue;
    const url = httpsUrl(media!["preview_url"]);
    if (url) return { url, description: typeof media!["description"] === "string" ? media!["description"] : "" };
  }
  return null;
}

export function parseTrendPosts(body: unknown): FediversePost[] {
  const out: FediversePost[] = [];
  for (const raw of asArray(body)) {
    const status = record(raw);
    const account = record(status?.["account"]);
    if (!status || !account) continue;
    if (status["visibility"] !== "public" || status["sensitive"] !== false || status["in_reply_to_id"] || status["reblog"]) continue;
    if (typeof status["spoiler_text"] === "string" && status["spoiler_text"].trim()) continue;
    if (account["discoverable"] === false || account["limited"] === true || account["suspended"] === true) continue;
    const uri = httpsUrl(status["uri"]);
    const actorUri = httpsUrl(account["uri"]);
    const createdAt = Date.parse(String(status["created_at"]));
    if (!uri || !actorUri || !Number.isFinite(createdAt)) continue;
    out.push({
      uri,
      url: httpsUrl(status["url"]),
      actorUri,
      createdAt,
      shares: count(status["favourites_count"]) + count(status["reblogs_count"]),
      talk: count(status["replies_count"]) + count(status["quotes_count"]),
      tags: asArray(status["tags"]).flatMap((tag) => {
        const name = record(tag)?.["name"];
        const normal = typeof name === "string" ? normalizeHashtag(name, { allowMissingHash: true }) : null;
        return normal ? [normal] : [];
      }),
      text: [typeof status["content"] === "string" ? status["content"].replace(/<[^>]*>/gu, " ") : "", record(status["card"])?.["title"]]
        .filter((part): part is string => typeof part === "string").map((part) => part.slice(0, 5000)).join("\n").trim(),
      langs: languageCodes([status["language"]]),
      picture: pictureOf(asArray(status["media_attachments"])),
    });
  }
  return out;
}

/** Servers asked for one hashtag's posts, and how long one that refused isn't asked for any. */
const TAG_SERVERS = 3;
/** Servers asked for the posts about one page. */
const LINK_SERVERS = 6;
const REFUSED_MS = 60 * 60 * 1000;

export class FediverseTrends {
  /** The servers that listed a page, with the address each has for it. */
  private linkedBy = new Map<string, Map<string, string>>();
  /** The servers that listed a hashtag as trending, when last asked. */
  private listedBy = new Map<string, string[]>();
  private readonly refusedUntil = new Map<string, number>();

  constructor(private readonly deps: {
    servers: string[];
    getJson: JsonGet;
    /** This server's domain blocks: a blocked server is not asked. */
    isDomainBlocked?: (host: string) => Promise<boolean>;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /** Trending hashtags, one entry each. */
  async tags(): Promise<FediverseTag[]> {
    const now = (this.deps.now ?? Date.now)();
    const best = new Map<string, FediverseTag>();
    const listedBy = new Map<string, string[]>();
    const entries = await this.ask("tags?limit=20", (body, host) => {
      const tags = parseTrendTags(body, now);
      for (const { tag } of tags) listedBy.set(tag, [...(listedBy.get(tag) ?? []), host]);
      return tags;
    });
    this.listedBy = listedBy;
    for (const entry of entries) {
      const known = best.get(entry.tag);
      // People and usual level from the same server, so they compare.
      if (!known || entry.people > known.people) best.set(entry.tag, entry);
    }
    return [...best.values()];
  }

  /** Trending posts, one entry each. */
  async posts(): Promise<FediversePost[]> {
    const best = new Map<string, FediversePost>();
    for (const entry of await this.ask("statuses?limit=40", parseTrendPosts)) {
      const known = best.get(entry.uri);
      if (!known) best.set(entry.uri, entry);
      else Object.assign(known, { shares: Math.max(known.shares, entry.shares), talk: Math.max(known.talk, entry.talk) });
    }
    return [...best.values()];
  }

  /** Posts about a page, from the servers that list it as trending; when that isn't known, a few are asked. */
  async sharing(page: string, address: string, limit: number): Promise<FediversePost[]> {
    const listed = this.linkedBy.get(page);
    const posts = new Map<string, FediversePost>();
    const asked = listed ? [...listed] : this.deps.servers.map((host): [string, string] => [host, address]);
    await Promise.all(asked.slice(0, LINK_SERVERS).map(async ([host, url]) => {
      try {
        if (await this.deps.isDomainBlocked?.(host)) return;
        const body = await this.deps.getJson(`https://${host}/api/v1/timelines/link?limit=${Math.min(40, limit)}&url=${encodeURIComponent(url)}`);
        for (const post of parseTrendPosts(body)) if (!posts.has(post.uri)) posts.set(post.uri, post);
      } catch {
        // The usual answer for a page that doesn't trend there, or from a server that shows this only to its own people.
      }
    }));
    return [...posts.values()].slice(0, limit);
  }

  /** Trending links, one entry each. */
  async links(): Promise<FediverseLink[]> {
    const now = (this.deps.now ?? Date.now)();
    const best = new Map<string, FediverseLink>();
    const linkedBy = new Map<string, Map<string, string>>();
    for (const { host, ...entry } of await this.ask("links?limit=20", (body, host) => parseTrendLinks(body, now).map((link) => ({ ...link, host })))) {
      const page = pageOf(entry.url) ?? entry.url;
      linkedBy.set(page, (linkedBy.get(page) ?? new Map<string, string>()).set(host, entry.url));
      const known = best.get(page);
      if (!known || entry.people > known.people) best.set(page, entry);
    }
    if (linkedBy.size) this.linkedBy = linkedBy;
    return [...best.values()];
  }

  /** Recent public posts with a hashtag (without #), from the servers that list it first; a few servers, one after another. */
  async tagged(tag: string, limit: number): Promise<FediversePost[]> {
    const now = (this.deps.now ?? Date.now)();
    const posts = new Map<string, FediversePost>();
    let asked = 0;
    for (const host of new Set([...(this.listedBy.get(tag) ?? []), ...this.deps.servers])) {
      if (asked >= TAG_SERVERS || posts.size >= limit) break;
      if ((this.refusedUntil.get(host) ?? 0) > now || (await this.deps.isDomainBlocked?.(host))) continue;
      asked += 1;
      try {
        const body = await this.deps.getJson(`https://${host}/api/v1/timelines/tag/${encodeURIComponent(tag)}?limit=${limit}`);
        for (const post of parseTrendPosts(body)) if (!posts.has(post.uri)) posts.set(post.uri, post);
      } catch (error) {
        // Many servers show hashtags only to people signed in: another one is asked instead.
        this.refusedUntil.set(host, now + REFUSED_MS);
        this.deps.logger?.warn("discovery: a server's posts with a hashtag could not be read", {
          host, error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return [...posts.values()].slice(0, limit);
  }

  private async ask<T>(path: string, parse: (body: unknown, host: string) => T[]): Promise<T[]> {
    const answers = await Promise.all(this.deps.servers.map(async (host) => {
      try {
        if (await this.deps.isDomainBlocked?.(host)) return [];
        return parse(await this.deps.getJson(`https://${host}/api/v1/trends/${path}`), host);
      } catch (error) {
        this.deps.logger?.warn("discovery: a server's trends could not be read", {
          host, error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    }));
    return answers.flat();
  }
}
