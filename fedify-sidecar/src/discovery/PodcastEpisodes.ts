/**
 * Podcast episodes worth hearing now, from the platforms of both networks (PodcastSources): popular ones, and new ones
 * of popular shows.
 *
 * Platforms count different things (followers, plays, views), so an episode is only compared with others of its own
 * platform: by the show's audience and by what it collected itself, less with each day. The platforms are then put
 * together by place, as the two networks are for popular posts, so that none fills the list.
 *
 * An episode only a handful of people follow or played comes after those: first on a small server is not popular.
 *
 * One episode of each show. This server's moderation applies each time the list is read. Each platform is kept on its
 * own and read again in the background: one that is slow or gone leaves the others as they are.
 */
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import type { DiscoveryCache } from "./AccountConsent.js";
import type { Category } from "./Categories.js";
import { rankTogether, topicKey } from "./CrossNetwork.js";
import { KeptList } from "./KeptList.js";
import { detectLanguage, readersFirst } from "./Languages.js";
import type { PodcastEpisode, PodcastSource } from "./PodcastSources.js";

export const MAX_EPISODES = 100;
const PER_SOURCE = 12;
const DAY_MS = 24 * 60 * 60 * 1000;
const FRESH_MS = 2 * 60 * 60 * 1000;
const KEEP_SECONDS = 2 * 24 * 60 * 60;
/** Someone who liked or passed on an episode says more than someone who opened it. */
const LIKE = 5;
/** A doubling of the audience makes up for this many days. */
const DAYS_PER_DOUBLING = 4;
/** From here on, the numbers say something. */
const KNOWN_AUDIENCE = 20;
const KNOWN_PLAYS = 10;

const isPopular = ({ audience, plays, likes }: PodcastEpisode) => audience >= KNOWN_AUDIENCE || plays + LIKE * likes >= KNOWN_PLAYS;

/** How popular an episode is now, against others of its platform. Exported for tests. */
export function warmth(episode: Pick<PodcastEpisode, "audience" | "plays" | "likes" | "publishedAt">, now: number): number {
  const age = Math.max(0, now - Date.parse(episode.publishedAt)) / DAY_MS;
  return Math.log2(1 + episode.audience) + 2 * Math.log2(1 + episode.plays + LIKE * episode.likes) - age / DAYS_PER_DOUBLING;
}

export class PodcastEpisodes {
  private readonly kept: { source: PodcastSource; list: KeptList<PodcastEpisode[]> }[];

  constructor(private readonly deps: {
    sources: PodcastSource[];
    cache: DiscoveryCache;
    screen?: ProfileScreen;
    /** How long a reader waits for platforms that were never read. */
    waitMs?: number;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {
    this.kept = deps.sources.map((source) => ({
      source,
      list: new KeptList({
        cache: deps.cache,
        key: `discovery:podcasts:v1:${source.platform}:${source.host}`,
        freshMs: FRESH_MS,
        keepSeconds: KEEP_SECONDS,
        build: async () => ({ value: await this.best(source), complete: true }),
        now: () => this.now(),
        onError: (error) => this.warn(source.host, error),
      }),
    }));
  }

  /** Best first, with those in the reader's languages before the rest. The category is not asked of podcasts. */
  async list(limit: number, _category: Category | null = null, languages: readonly string[] = []): Promise<PodcastEpisode[]> {
    const size = Math.max(1, Math.min(MAX_EPISODES, Math.floor(limit) || 20));
    const answers = await Promise.all(this.kept.map(async ({ source, list }) => {
      if (await screenRefuses(this.deps.screen, `https://${source.host}/`, this.deps.logger)) return [];
      return this.inTime(source, list);
    }));
    const byUrl = new Map(answers.flat().map((episode) => [keyOf(episode), episode]));
    // The servers of one platform make one order.
    const platforms = new Map<string, PodcastEpisode[]>();
    for (const episode of answers.flat()) platforms.set(episode.platform, [...(platforms.get(episode.platform) ?? []), episode]);
    const now = this.now();
    const together = rankTogether(...[...platforms.values()].map((episodes) =>
      episodes.sort((a, b) => warmth(b, now) - warmth(a, now)).map(keyOf))).map((key) => byUrl.get(key)!);
    const ranked = [...together.filter(isPopular), ...together.filter((episode) => !isPopular(episode))];
    const allowed = await Promise.all(ranked.map((episode) => this.allowed(episode)));
    return readersFirst(onePerShow(ranked.filter((_, index) => allowed[index])), languages).slice(0, size);
  }

  private async best(source: PodcastSource): Promise<PodcastEpisode[]> {
    const now = this.now();
    const episodes = onePerShow((await source.read(now)).filter(({ image, audio }) => image || audio)
      .sort((a, b) => warmth(b, now) - warmth(a, now))).slice(0, PER_SOURCE * 2);
    for (const episode of episodes) {
      if (episode.langs.length) continue;
      const language = await detectLanguage(`${episode.title}\n${episode.description ?? ""}`);
      if (language) episode.langs = [language];
    }
    return episodes;
  }

  /** What is kept, or what a first reading brings in time; that reading goes on for the next reader. */
  private async inTime(source: PodcastSource, list: KeptList<PodcastEpisode[]>): Promise<PodcastEpisode[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const found = list.get().catch((error) => { this.warn(source.host, error); return []; });
    const late = new Promise<PodcastEpisode[]>((resolve) => { timer = setTimeout(() => resolve([]), this.deps.waitMs ?? 4000); });
    return Promise.race([found, late]).finally(() => clearTimeout(timer));
  }

  /** Neither its account nor any server the reader's app would open is one this server blocks. */
  private async allowed(episode: PodcastEpisode): Promise<boolean> {
    const ids = [episode.account?.id, episode.url, episode.audio, episode.image].filter((id): id is string => Boolean(id));
    return !(await Promise.all(ids.map((id) => screenRefuses(this.deps.screen, id, this.deps.logger)))).includes(true);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private warn(part: string, error: unknown): void {
    this.deps.logger?.warn("discovery: podcasts could not be read", { part, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Episodes of one VoxPort show share a page, so the title counts too. */
const keyOf = (episode: PodcastEpisode) => `${episode.url} ${episode.title}`;

/** The first of each show, wherever it is published. */
function onePerShow(episodes: PodcastEpisode[]): PodcastEpisode[] {
  const seen = new Set<string>();
  return episodes.filter(({ show }) => {
    const key = topicKey(show) || show;
    return !seen.has(key) && Boolean(seen.add(key));
  });
}
