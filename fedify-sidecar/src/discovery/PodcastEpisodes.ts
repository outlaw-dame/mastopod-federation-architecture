/**
 * Podcast episodes worth hearing now, from the platforms of both networks (PodcastSources): popular ones, and new ones
 * of popular shows.
 *
 * One score orders them all, though platforms count different things (popularity):
 *
 *   popularity = known × average(audience, response) × freshness
 *
 *  - audience: who follows the show, or how often it was played; response: this episode's plays, and its likes, boosts
 *    and shares, which count five times. Both from 0 to 1, on a logarithmic scale, against the most on that platform. Response
 *    weighs up to 60%, and less the fewer plays and likes the platform counts at all: a handful is chance.
 *  - What a platform doesn't tell is left out, never counted as nothing: Castopod's shows go by audience alone.
 *  - known: how many people stand behind it in all, 1 from a thousand on. The first of a tiny server stays low.
 *  - freshness halves every ten days. In its first three days an episode is taken for as popular as its show, for
 *    it had no time to collect a response: that is what brings new episodes of popular shows.
 *
 * When both networks have episodes, each has one among the first three.
 *
 * One episode of each show. This server's moderation applies each time the list is read. Each platform is kept on its
 * own and read again in the background: one that is slow or gone leaves the others as they are.
 */
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import type { DiscoveryCache } from "./AccountConsent.js";
import type { Category } from "./Categories.js";
import { topicKey } from "./CrossNetwork.js";
import { KeptList } from "./KeptList.js";
import { detectLanguage, readersFirst } from "./Languages.js";
import type { PodcastEpisode, PodcastPlatform, PodcastSource } from "./PodcastSources.js";

export const MAX_EPISODES = 100;
const PER_SOURCE = 12;
const DAY_MS = 24 * 60 * 60 * 1000;
const FRESH_MS = 2 * 60 * 60 * 1000;
const KEEP_SECONDS = 2 * 24 * 60 * 60;
/** Someone who liked or passed on an episode says more than someone who opened it. */
const LIKE = 5;
const RESPONSE_WEIGHT = 0.6;
/** From this many people on, a number is as good as any larger one. */
const WELL_KNOWN = 1000;
const HALF_LIFE_DAYS = 10;
const NEW_DAYS = 3;
/** Both networks are among this many. */
const FIRST = 3;
/** VoxPort tells nobody how many follow a show: its publisher's followers stand in, of whom few listen. */
const LISTENERS: Partial<Record<PodcastPlatform, number>> = { voxport: 0.1 };

type Counted = Pick<PodcastEpisode, "platform" | "audience" | "plays" | "likes" | "publishedAt">;
const audienceOf = ({ platform, audience }: Counted) => audience * (LISTENERS[platform] ?? 1);
const responseTo = ({ plays, likes }: Counted) => plays + LIKE * likes;
const size = (count: number) => Math.log10(1 + count);
const known = (count: number) => Math.min(1, size(count) / size(WELL_KNOWN));

/** The most that a platform's episodes have; 0 for what it doesn't tell. */
export interface Most { audience: number; response: number }
export const mostOf = (episodes: Counted[]): Most => ({
  audience: Math.max(0, ...episodes.map(audienceOf)), response: Math.max(0, ...episodes.map(responseTo)),
});

/** How popular an episode is now, from 0 to 1, comparable between platforms. Exported for tests. */
export function popularity(episode: Counted, most: Most, now: number): number {
  const age = Math.max(0, now - Date.parse(episode.publishedAt)) / DAY_MS;
  const audience = most.audience ? size(audienceOf(episode)) / size(most.audience) : null;
  const response = most.response ? size(responseTo(episode)) / size(most.response) : null;
  const weight = audience === null ? 1 : RESPONSE_WEIGHT * known(most.response);
  const both = (1 - weight) * (audience ?? 0) + weight * (response ?? 0);
  const standing = age < NEW_DAYS ? Math.max(both, audience ?? 0) : both;
  return known(Math.max(audienceOf(episode), responseTo(episode))) * standing * 0.5 ** (age / HALF_LIFE_DAYS);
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
        key: `discovery:podcasts:v2:${source.platform}:${source.host}`,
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
    const most = Math.max(1, Math.min(MAX_EPISODES, Math.floor(limit) || 20));
    const answers = await Promise.all(this.kept.map(async ({ source, list }) => {
      if (await screenRefuses(this.deps.screen, `https://${source.host}/`, this.deps.logger)) return [];
      return this.inTime(source, list);
    }));
    const allowed = await Promise.all(answers.flat().map((episode) => this.allowed(episode)));
    const ranked = byPopularity(answers.flat().filter((_, index) => allowed[index]), this.now());
    return bothFirst(readersFirst(onePerShow(ranked), languages)).slice(0, most).map(({ server: _server, ...episode }) => episode);
  }

  private async best(source: PodcastSource): Promise<PodcastEpisode[]> {
    const now = this.now();
    const found = (await source.read(now)).filter(({ image, audio }) => image || audio);
    const episodes = onePerShow(byPopularity(found, now)).slice(0, PER_SOURCE * 2);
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

  /** Neither its account, the server its records are on, nor any the reader's app would open is one this server blocks. */
  private async allowed(episode: PodcastEpisode): Promise<boolean> {
    const ids = [episode.account?.id, episode.server, episode.url, episode.audio, episode.image].filter((id): id is string => Boolean(id));
    return !(await Promise.all(ids.map((id) => screenRefuses(this.deps.screen, id, this.deps.logger)))).includes(true);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private warn(part: string, error: unknown): void {
    this.deps.logger?.warn("discovery: podcasts could not be read", { part, error: error instanceof Error ? error.message : String(error) });
  }
}

/** The servers of one platform are measured together. */
function byPopularity(episodes: PodcastEpisode[], now: number): PodcastEpisode[] {
  const most = new Map([...new Set(episodes.map(({ platform }) => platform))]
    .map((platform) => [platform, mostOf(episodes.filter((episode) => episode.platform === platform))]));
  return episodes.map((episode) => ({ episode, score: popularity(episode, most.get(episode.platform)!, now) }))
    .sort((a, b) => b.score - a.score).map(({ episode }) => episode);
}

/** The best of a network that isn't among the first comes in as the last of them. */
function bothFirst(episodes: PodcastEpisode[]): PodcastEpisode[] {
  const first = episodes.slice(0, FIRST);
  const missing = episodes.slice(FIRST).find(({ protocol }) => !first.some((episode) => episode.protocol === protocol));
  if (!missing) return episodes;
  return [...first.slice(0, -1), missing, first.at(-1)!, ...episodes.slice(FIRST).filter((episode) => episode !== missing)];
}

/** The first of each show, wherever it is published. */
function onePerShow(episodes: PodcastEpisode[]): PodcastEpisode[] {
  const seen = new Set<string>();
  return episodes.filter(({ show }) => {
    const key = topicKey(show) || show;
    return !seen.has(key) && Boolean(seen.add(key));
  });
}
