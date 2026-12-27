/**
 * Web pages many people share now, on both networks: as large fediverse servers count them (FediverseTrends.links), and
 * as counted from everything the ATProto relays send (RelayLinkCounts).
 *
 * The networks are ranked each on its own terms and put together by place, as hashtags are (Trending): added up, the
 * bigger one would bury the smaller. `people` is the different people who shared a page in the last day: those the
 * fediverse server that saw most counted, those on our own Pods (OwnLinks; such a server sees few of them), and those
 * on ATProto.
 *
 * Fediverse servers review links before they list them; nobody does on ATProto or here. So a page only shared there is listed
 * when its site is one those servers listed in the last month. This server's domain blocks apply to the page's own site
 * each time the list is read. A fediverse server says what a page's preview says; for the others `title` is null, and
 * the app reads the page itself. Who made a page is for the app to confirm with it too.
 */
import type { DiscoveryCache } from "./AccountConsent.js";
import type { ProfileScreen } from "./AccountProfiles.js";
import { categoryOfText, type Category } from "./Categories.js";
import type { FediverseLink, FediverseTrends } from "./FediverseTrends.js";
import { KeptList } from "./KeptList.js";
import { detectLanguage, readersFirst } from "./Languages.js";
import { rankTogether } from "./CrossNetwork.js";
import type { OwnLinks } from "./OwnLinks.js";
import type { RelayLinkCounts } from "./RelayLinkCounts.js";
import { pageOf } from "./SharedLinks.js";

export const MAX_LINKS = 30;
const FRESH_MS = 15 * 60 * 1000;
/** With no server answering, they are asked again after this long, not for every reader. */
const RETRY_MS = 60 * 1000;
const KEEP_SECONDS = 12 * 60 * 60;
const SITES_KEY = "discovery:link-sites:v1";
const SITES_SECONDS = 30 * 24 * 60 * 60;
const MAX_SITES = 3000;
const RELAY_CANDIDATES = 200;
/** On ATProto far more people share any page. */
const MIN_RELAY_PEOPLE = 15;
/** As Mastodon asks before a link trends. */
const MIN_OWN_PEOPLE = 5;

export interface TrendingLink {
  url: string;
  /** Null when no server listed it: posts can say anything about a page. */
  title: string | null;
  description: string;
  image: string | null;
  /** Different people who shared it in the last day. */
  people: number;
  networks: ("ap" | "at")[];
  category: Category | null;
  langs: string[];
}

type TopLink = Omit<FediverseLink, "title"> & { title: string | null };

export class TrendingLinks {
  private readonly kept: KeptList<TrendingLink[]>;
  private emptyUntil = 0;

  constructor(private readonly deps: {
    fediverse: Pick<FediverseTrends, "links">;
    relayLinks?: Pick<RelayLinkCounts, "top"> | null;
    /** Pages shared on our own Pods. */
    ownLinks?: Pick<OwnLinks, "top"> | null;
    cache: DiscoveryCache;
    screen?: Pick<ProfileScreen, "isDomainBlocked">;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {
    this.kept = new KeptList({
      cache: deps.cache,
      key: "discovery:trending-links:v2",
      freshMs: FRESH_MS,
      keepSeconds: KEEP_SECONDS,
      build: () => this.build(),
      ...(deps.now ? { now: deps.now } : {}),
      onError: (error) => deps.logger?.warn("discovery: trending links could not be read", { error: error instanceof Error ? error.message : String(error) }),
    });
  }

  /** The pages most people share now, of one category when asked, with the reader's languages before others. */
  async list(limit: number, category: Category | null = null, languages: readonly string[] = []): Promise<TrendingLink[]> {
    const all = (await this.kept.get()).filter((link) => !category || link.category === category);
    const blocked = await Promise.all(all.map((link) => this.isBlocked(new URL(link.url).hostname)));
    return readersFirst(all.filter((_, index) => !blocked[index]), languages).slice(0, Math.max(1, Math.min(MAX_LINKS, limit)));
  }

  private async isBlocked(host: string): Promise<boolean> {
    try {
      return (await this.deps.screen?.isDomainBlocked(host)) ?? false;
    } catch (error) {
      // Not known to be allowed: left out this time.
      this.deps.logger?.warn("discovery: a link's site could not be checked", { error: error instanceof Error ? error.message : String(error) });
      return true;
    }
  }

  private async build(): Promise<{ value: TrendingLink[]; complete: boolean }> {
    const now = (this.deps.now ?? Date.now)();
    if (now < this.emptyUntil) return { value: [], complete: false };
    const [links, relayed, own] = await Promise.all([
      this.deps.fediverse.links(),
      (this.deps.relayLinks?.top(RELAY_CANDIDATES) ?? Promise.resolve([])).catch((error) => {
        this.deps.logger?.warn("discovery: links shared on ATProto could not be read", { error: error instanceof Error ? error.message : String(error) });
        return null;
      }),
      (this.deps.ownLinks?.top(RELAY_CANDIDATES) ?? Promise.resolve([])).catch((error) => {
        this.deps.logger?.warn("discovery: links shared on our Pods could not be read", { error: error instanceof Error ? error.message : String(error) });
        return null;
      }),
    ]);
    if (links.length === 0) this.emptyUntil = now + RETRY_MS;
    const sites = await this.sites(links.map(({ url }) => hostOf(url)), now);
    const at = new Map((relayed ?? []).map((link) => [link.page, link]));
    const pages = new Map<string, TrendingLink>();
    const here = new Map((own ?? []).map(({ page, people }) => [page, people]));
    const served = new Set(links.map(({ url }) => pageOf(url) ?? url));
    const onlyHere = [...here].filter(([page, people]) => !served.has(page) && people >= MIN_OWN_PEOPLE && sites.has(hostOf(page)))
      .map(([page, people]): TopLink => ({ url: page, title: null, description: "", image: null, people, language: null }));
    const top = [...links.map((link): TopLink => ({ ...link, people: link.people + (here.get(pageOf(link.url) ?? link.url) ?? 0) })), ...onlyHere]
      .sort((a, b) => b.people - a.people).slice(0, MAX_LINKS * 2);
    await Promise.all(top.map(async ({ language, ...link }) => {
      const page = pageOf(link.url) ?? link.url;
      const text = `${link.title ?? ""}\n${link.description}`.trim();
      const lang = language ?? at.get(page)?.language ?? (text ? await detectLanguage(text) : null);
      const there = at.get(page)?.people ?? 0;
      pages.set(page, { ...link, people: link.people + there, networks: there ? ["ap", "at"] : ["ap"], category: categoryOfText(text), langs: lang ? [lang] : [] });
    }));
    const shared = [...at.values()].filter(({ page, people }) => pages.has(page) || (people >= MIN_RELAY_PEOPLE && sites.has(hostOf(page)))).slice(0, MAX_LINKS * 2);
    for (const { page, people, language } of shared) {
      if (!pages.has(page)) pages.set(page, { url: page, title: null, description: "", image: null, people, networks: ["at"], category: null, langs: language ? [language] : [] });
    }
    const value = rankTogether(top.map(({ url }) => pageOf(url) ?? url), shared.map(({ page }) => page)).map((page) => pages.get(page)!);
    // No server answered with any, or our own counts are missing: not an answer to keep.
    return { value, complete: links.length > 0 && relayed !== null && own !== null };
  }

  /** The sites fediverse servers listed in the last month, with those of today. */
  private async sites(today: string[], now: number): Promise<ReadonlySet<string>> {
    const known = new Map<string, number>();
    try {
      for (const [site, at] of JSON.parse((await this.deps.cache.get(SITES_KEY)) ?? "[]") as [string, number][]) if (now - at < SITES_SECONDS * 1000) known.set(site, at);
    } catch { /* begun again */ }
    for (const site of today) {
      known.delete(site);
      known.set(site, now);
    }
    if (today.length) await this.deps.cache.set(SITES_KEY, JSON.stringify([...known].slice(-MAX_SITES)), "EX", SITES_SECONDS).catch(() => undefined);
    return new Set(known.keys());
  }
}

const hostOf = (address: string): string => new URL(pageOf(address) ?? address).hostname;
