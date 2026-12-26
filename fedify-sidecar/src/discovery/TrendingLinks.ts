/**
 * Web pages many people share now, as large fediverse servers count them (FediverseTrends.links). ATProto's relays are
 * not counted for links yet, so this is the fediverse's view alone.
 *
 * A page ranks by the different people who shared it in the last day, on the server that saw most. Servers review
 * trending links before listing them, and this server's domain blocks apply to the page's own site each time the list
 * is read. The answer says what the servers' preview says; who made the page is for the app to confirm with the page.
 */
import type { DiscoveryCache } from "./AccountConsent.js";
import type { ProfileScreen } from "./AccountProfiles.js";
import { categoryOfText, type Category } from "./Categories.js";
import type { FediverseTrends } from "./FediverseTrends.js";
import { KeptList } from "./KeptList.js";
import { detectLanguage, readersFirst } from "./Languages.js";

export const MAX_LINKS = 30;
const FRESH_MS = 15 * 60 * 1000;
/** With no server answering, they are asked again after this long, not for every reader. */
const RETRY_MS = 60 * 1000;
const KEEP_SECONDS = 12 * 60 * 60;

export interface TrendingLink {
  url: string;
  title: string;
  description: string;
  image: string | null;
  /** Different people who shared it in the last day, on the server that saw most. */
  people: number;
  category: Category | null;
  langs: string[];
}

export class TrendingLinks {
  private readonly kept: KeptList<TrendingLink[]>;
  private emptyUntil = 0;

  constructor(private readonly deps: {
    fediverse: Pick<FediverseTrends, "links">;
    cache: DiscoveryCache;
    screen?: Pick<ProfileScreen, "isDomainBlocked">;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {
    this.kept = new KeptList({
      cache: deps.cache,
      key: "discovery:trending-links:v1",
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
    const links = (await this.deps.fediverse.links()).sort((a, b) => b.people - a.people);
    if (links.length === 0) this.emptyUntil = now + RETRY_MS;
    const value = await Promise.all(links.slice(0, MAX_LINKS * 2).map(async ({ language, ...link }): Promise<TrendingLink> => {
      const text = `${link.title}\n${link.description}`;
      const lang = language ?? await detectLanguage(text);
      return { ...link, category: categoryOfText(text), langs: lang ? [lang] : [] };
    }));
    // No server answered with any: not an answer to keep.
    return { value, complete: value.length > 0 };
  }
}
