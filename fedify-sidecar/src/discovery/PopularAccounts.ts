/**
 * Popular fediverse accounts, from FediDB (https://api.fedidb.org/v1/popular-accounts).
 *
 * FediDB refreshes the list once a day, so it is read at most once a day and
 * kept in Valkey. Each entry is only a lead: it is resolved through WebFinger to
 * its actor and goes through the same consent check as any other suggestion,
 * so a popular account that isn't indexable, or carries a no-indexing tag, is
 * never suggested.
 */
import type { ApReader, DiscoveryCache } from "./AccountConsent.js";

const LIST_KEY = "discovery:popular:fedidb:v1";
const ACTOR_KEY_PREFIX = "discovery:popular:actor:v1:";
const LIST_TTL_SECONDS = 24 * 60 * 60;
/** How many of FediDB's top accounts are considered. */
const MAX_ENTRIES = 50;
const ACCT = /^@?([a-zA-Z0-9_.-]{1,100})@([a-zA-Z0-9.-]{1,253}\.[a-zA-Z]{2,63})$/u;

export interface PopularLead {
  rank: number;
  acct: string;
  followersCount: number;
}

export type JsonGet = (url: string) => Promise<unknown>;

/** FediDB entries to leads, best ranked first. Exported for tests. */
export function parsePopularAccounts(body: unknown): PopularLead[] {
  const list = Array.isArray(body) ? body : Array.isArray((body as { data?: unknown })?.data) ? (body as { data: unknown[] }).data : [];
  const leads: PopularLead[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const webfinger = typeof entry["webfinger"] === "string" ? entry["webfinger"] : null;
    const fallback = typeof entry["username"] === "string" && typeof entry["domain"] === "string" ? `${entry["username"]}@${entry["domain"]}` : null;
    const match = (webfinger ?? fallback ?? "").trim().match(ACCT);
    if (!match) continue;
    const acct = `${match[1]}@${match[2]!.toLowerCase()}`;
    if (seen.has(acct)) continue;
    seen.add(acct);
    leads.push({
      rank: typeof entry["rank"] === "number" ? entry["rank"] : leads.length + 1,
      acct,
      followersCount: typeof entry["followers_count"] === "number" ? entry["followers_count"] : 0,
    });
  }
  return leads.sort((a, b) => a.rank - b.rank).slice(0, MAX_ENTRIES);
}

/** The ActivityPub actor a WebFinger answer points to, on the account's own host. Exported for tests. */
export function actorFromWebfinger(body: unknown, host: string): string | null {
  const links = (body as { links?: unknown })?.links;
  if (!Array.isArray(links)) return null;
  for (const link of links) {
    const l = link as Record<string, unknown>;
    if (l?.["rel"] !== "self" || typeof l["href"] !== "string") continue;
    const type = typeof l["type"] === "string" ? l["type"] : "";
    if (type !== "application/activity+json" && !type.startsWith("application/ld+json")) continue;
    try {
      const url = new URL(l["href"]);
      // The actor may live on a subdomain of the handle's host (Mastodon's WEB_DOMAIN), never elsewhere.
      if (url.protocol !== "https:" || url.username || url.password) continue;
      if (url.hostname !== host && !url.hostname.endsWith(`.${host}`)) continue;
      url.hash = "";
      return url.toString();
    } catch {
      continue;
    }
  }
  return null;
}

export class PopularAccounts {
  constructor(private readonly deps: {
    cache: DiscoveryCache;
    /** Reads FediDB's public list (no key). */
    getJson: JsonGet;
    /** The sidecar's remote fetch, for WebFinger. */
    ap: ApReader;
    url?: string;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  async leads(): Promise<PopularLead[]> {
    try {
      const hit = await this.deps.cache.get(LIST_KEY);
      if (hit) return JSON.parse(hit) as PopularLead[];
    } catch {
      // Read FediDB again.
    }
    try {
      const leads = parsePopularAccounts(await this.deps.getJson(this.deps.url ?? "https://api.fedidb.org/v1/popular-accounts"));
      if (leads.length) await this.deps.cache.set(LIST_KEY, JSON.stringify(leads), "EX", LIST_TTL_SECONDS).catch(() => undefined);
      return leads;
    } catch (error) {
      this.deps.logger?.warn("discovery: FediDB popular accounts unavailable", { error: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }

  /** The actor URI for a lead, through WebFinger on its own host; kept a day. */
  async actorFor(lead: PopularLead): Promise<string | null> {
    const key = `${ACTOR_KEY_PREFIX}${lead.acct}`;
    const hit = await this.deps.cache.get(key).catch(() => null);
    if (hit) return hit === "-" ? null : hit;
    const host = lead.acct.split("@")[1]!;
    const fetched = await this.deps.ap.fetch({
      url: `https://${host}/.well-known/webfinger?resource=${encodeURIComponent(`acct:${lead.acct}`)}`,
      accept: "application/jrd+json, application/json;q=0.5",
    });
    if (!fetched.ok) return null;
    const actor = actorFromWebfinger(fetched.body, host);
    await this.deps.cache.set(key, actor ?? "-", "EX", LIST_TTL_SECONDS).catch(() => undefined);
    return actor;
  }
}
