/**
 * PeerTube videos for Clips, from Framasoft's search across PeerTube servers (sepiasearch.org): new short ones, popular
 * ones of any length, and those with a hashtag someone opens.
 *
 * PeerTube posts seldom reach the servers our relays read, so without this Clips would have next to none. The search only
 * says which there are: each video is then read from its own server, and goes through moderation to search and the app like
 * any other post. Only by accounts that pass the consent check suggestions use, and one an account each time.
 *
 * Bounded: the search is asked twice every REFRESH_SECONDS, by one process, and at most NEW_PER_READ + POPULAR_PER_READ
 * videos are read then. No video file is copied: the media pipeline fetches one when somebody watches it.
 */
import { asArray, httpsUrl, record, type AccountConsentChecker, type DiscoveryCache } from "./AccountConsent.js";
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import type { PublicJson } from "./PodcastSources.js";
import type { PopularPost } from "./PopularPosts.js";

const SEPIA = "https://sepiasearch.org/api/v1/search/videos";
export const REFRESH_SECONDS = 30 * 60;
/** The longest video Clips shows, unless it is popular or looked up. */
export const CLIP_SECONDS = 180;
/** The media pipeline takes no longer ones. */
const LONGEST_SECONDS = 60 * 60;
const NEW_DAYS = 2;
const POPULAR_DAYS = 14;
const NEW_PER_READ = 15;
const POPULAR_PER_READ = 10;
/** Accounts asked for each that aren't here yet: every one may take a few reads of its server the first time in a day. */
const CHECKED_PER_READ = 100;
const RECHECKED_AT_ONCE = 10;
/** A like says more than a view. */
const LIKE = 5;
const POPULAR_FROM = 200;
export const MAX_CLIP_VIDEOS = 100;
const LIST_KEY = "discovery:clip-videos:popular:v1";
const LIST_SECONDS = POPULAR_DAYS * 24 * 60 * 60;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface FoundVideo {
  uri: string;
  /** The account it is by, whose consent counts. */
  author: string;
  seconds: number;
  /** Views and likes together. */
  popularity: number;
  at: number;
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/** The videos in an answer of the search that a feed can play, in its order. Exported for tests. */
export function videosIn(body: unknown): FoundVideo[] {
  return asArray(record(body)?.["data"]).flatMap((raw): FoundVideo[] => {
    const video = record(raw);
    const uri = httpsUrl(video?.["url"]);
    const author = httpsUrl(record(video?.["account"])?.["url"]);
    const seconds = count(video?.["duration"]);
    const at = Date.parse(String(video?.["publishedAt"]));
    if (!uri || !author || new URL(uri).host !== new URL(author).host || !Number.isFinite(at)) return [];
    if (video!["nsfw"] !== false || video!["isLive"] === true || !seconds || seconds > LONGEST_SECONDS) return [];
    return [{ uri, author, seconds, at, popularity: count(video!["views"]) + LIKE * count(video!["likes"]) }];
  });
}

export interface ClipVideosRedis extends DiscoveryCache {
  set(key: string, value: string, ex: "EX", seconds: number): Promise<unknown>;
  set(key: string, value: string, ex: "EX", seconds: number, nx: "NX"): Promise<unknown>;
}

export class ClipVideos {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: {
    redis: ClipVideosRedis;
    getJson: PublicJson;
    consent: Pick<AccountConsentChecker, "checkActor">;
    screen?: ProfileScreen;
    /** Has a post read from its author's server and passed on; true when it was. */
    bring: (post: Pick<PopularPost, "protocol" | "uri">) => Promise<unknown>;
    /** Whether a post was passed on recently already. */
    has?: (post: Pick<PopularPost, "protocol" | "uri">) => Promise<boolean>;
    now?: () => number;
    logger?: { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  start(): void {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_SECONDS * 1000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Popular videos taken in, best first: Clips shows these whatever their length. Moderation applies each time. */
  async list(limit: number): Promise<{ uri: string; seconds: number }[]> {
    const all = await this.popular();
    const refused = await Promise.all(all.map(({ author }) => screenRefuses(this.deps.screen, author, this.deps.logger)));
    return all.filter((_, index) => !refused[index]).slice(0, limit).map(({ uri, seconds }) => ({ uri, seconds }));
  }

  /** Videos with a hashtag, newest first, of any length our pipeline takes. */
  async tagged(tag: string, limit: number): Promise<{ uri: string; actorUri: string }[]> {
    if (await this.searchBlocked()) return [];
    const found = await this.search({ "tagsOneOf[]": tag, sort: "-publishedAt", count: String(limit) });
    return found.map(({ uri, author }) => ({ uri, actorUri: author }));
  }

  /** Reads the search and takes in what is new. One process does, at most every REFRESH_SECONDS. Never throws. */
  async refresh(): Promise<void> {
    try {
      // A little less than the timer waits, or every other turn would find its own claim.
      if (await this.deps.redis.set("discovery:clip-videos:read:v1", "1", "EX", REFRESH_SECONDS - 60, "NX") !== "OK") return;
      if (await this.searchBlocked()) return;
      const [recent, popular] = await Promise.all([
        this.tried("new", () => this.search({ durationMax: String(CLIP_SECONDS), startDate: this.daysAgo(NEW_DAYS), sort: "-publishedAt", count: "100" })),
        this.tried("popular", () => this.mostSeen()),
      ]);
      const best = popular.filter(({ popularity }) => popularity >= POPULAR_FROM).sort((a, b) => b.popularity - a.popularity);
      const taken = await this.take(best, POPULAR_PER_READ);
      const short = await this.take(recent.filter(({ seconds }) => seconds <= CLIP_SECONDS), NEW_PER_READ);
      await this.keep(taken.shown);
      this.deps.logger?.info?.("discovery: videos for Clips read", {
        found: recent.length, popularFound: best.length, taken: short.brought, popularTaken: taken.brought,
      });
    } catch (error) {
      this.warn("all", error);
    }
  }

  /** The most viewed lately. A search that doesn't sort by views still gives recent ones, whose views are looked at above. */
  private async mostSeen(): Promise<FoundVideo[]> {
    const asked = { durationMax: String(LONGEST_SECONDS), startDate: this.daysAgo(POPULAR_DAYS), count: "100" };
    try {
      return await this.search({ ...asked, sort: "-views" });
    } catch {
      return this.search({ ...asked, sort: "-publishedAt" });
    }
  }

  private async search(asked: Record<string, string>): Promise<FoundVideo[]> {
    return videosIn(await this.deps.getJson(`${SEPIA}?${new URLSearchParams({ ...asked, nsfw: "false", isLive: "false" })}`, MAX_ANSWER_BYTES));
  }

  /** Takes in up to `most` that aren't here yet, in their order; `shown` are those here now, whoever took them in. */
  private async take(videos: FoundVideo[], most: number): Promise<{ brought: number; shown: FoundVideo[] }> {
    const authors = new Set<string>();
    const shown: FoundVideo[] = [];
    let brought = 0;
    let checked = 0;
    for (const video of videos) {
      if (brought >= most || checked >= CHECKED_PER_READ) break;
      if (authors.has(video.author)) continue;
      const post = { protocol: "ap" as const, uri: video.uri };
      if (await screenRefuses(this.deps.screen, video.author, this.deps.logger)) continue;
      checked += 1;
      if (!(await this.deps.consent.checkActor(video.author).catch(() => null))?.ok) continue;
      if (await this.deps.has?.(post).catch(() => false)) {
        authors.add(video.author);
        shown.push(video);
      } else if (await this.deps.bring(post).catch(() => false)) {
        authors.add(video.author);
        shown.push(video);
        brought += 1;
      }
    }
    return { brought, shown };
  }

  /** Adds these to the popular ones, and lets go of old ones and of those whose account no longer agrees. */
  private async keep(videos: FoundVideo[]): Promise<void> {
    const all = new Map([...await this.popular(), ...videos].map((video) => [video.uri, video]));
    const recent = [...all.values()].filter(({ at }) => this.now() - at <= POPULAR_DAYS * DAY_MS)
      .sort((a, b) => b.popularity - a.popularity).slice(0, MAX_CLIP_VIDEOS);
    const kept: FoundVideo[] = [];
    // A few at a time: an account's answer is remembered for a day, and then takes a few reads of its server.
    for (let from = 0; from < recent.length; from += RECHECKED_AT_ONCE) {
      const batch = recent.slice(from, from + RECHECKED_AT_ONCE);
      const agrees = await Promise.all(batch.map(({ author }) => this.stillAgrees(author)));
      kept.push(...batch.filter((_, index) => agrees[index]));
    }
    await this.deps.redis.set(LIST_KEY, JSON.stringify(kept), "EX", LIST_SECONDS);
  }

  /** An account whose server doesn't answer now keeps its place: it agreed when its video was taken in. */
  private async stillAgrees(author: string): Promise<boolean> {
    const answer = await this.deps.consent.checkActor(author).catch(() => null);
    return !answer || answer.ok || answer.reason === "unreadable" || answer.reason === "pins_unchecked";
  }

  private async popular(): Promise<FoundVideo[]> {
    try {
      const kept = JSON.parse((await this.deps.redis.get(LIST_KEY)) ?? "[]");
      return Array.isArray(kept) ? kept : [];
    } catch {
      return [];
    }
  }

  private searchBlocked(): Promise<boolean> {
    return screenRefuses(this.deps.screen, `${new URL(SEPIA).origin}/`, this.deps.logger);
  }

  private async tried(part: string, read: () => Promise<FoundVideo[]>): Promise<FoundVideo[]> {
    try {
      return await read();
    } catch (error) {
      this.warn(part, error);
      return [];
    }
  }

  private daysAgo(days: number): string {
    return new Date(this.now() - days * DAY_MS).toISOString();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private warn(part: string, error: unknown): void {
    this.deps.logger?.warn("discovery: videos for Clips could not be read", { part, error: error instanceof Error ? error.message : String(error) });
  }
}
