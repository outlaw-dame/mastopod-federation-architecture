/**
 * Well-known Bluesky accounts, as leads only: each passes the same consent check
 * as any other suggestion.
 *
 * Bluesky publishes no "most followed" list, so the names to look up are kept
 * here. Everything else (the DID, the follower count, whether the account still
 * exists) is read from Bluesky's own public API once a day. An account that is
 * gone or has fewer than MIN_FOLLOWERS is left out, which also covers a handle
 * that was given up and taken by someone else.
 */
import { asArray, DID_PATTERN, record, type AppViewGet, type DiscoveryCache } from "./AccountConsent.js";

const KEY = "discovery:bluesky-popular:v1";
const DAY_MS = 24 * 60 * 60 * 1000;
const TTL_SECONDS = DAY_MS / 1000;
/** getProfiles takes at most 25 accounts. */
const PROFILES_PER_CALL = 25;
/** Below this an account isn't called popular. */
const MIN_FOLLOWERS = 10_000;

/** Featured on Bluesky's community directory, then the most followed accounts, both as of late 2026. */
export const BLUESKY_POPULAR_HANDLES: readonly string[] = [
  "profgalloway.com", "atrupar.com", "reidhoffman.bsky.social", "barackobama.bsky.social", "mollyjongfast.bsky.social",
  "gtconway.bsky.social", "theathletic.com", "kelseyhightower.com", "anildash.com", "realgdt.bsky.social",
  "alyankovic.bsky.social", "markhamillofficial.bsky.social", "aoc.bsky.social", "georgetakei.bsky.social", "jay.bsky.team",
  "mubashariqbal.com", "jluther.net", "blainsmith.com", "straub.dev",
  "mcuban.bsky.social", "theonion.com", "nytimes.com", "maddow.bsky.social", "stephenking.bsky.social", "meidastouch.com",
  "npr.org", "altnps.bsky.social", "washingtonpost.com", "hankgreen.bsky.social", "briantylercohen.bsky.social",
  "rbreich.bsky.social", "chrislhayes.bsky.social", "theguardian.com", "ronfilipkowski.bsky.social", "hcrichardson.bsky.social",
  "petebuttigieg.bsky.social", "jamellebouie.net", "pattonoswalt.bsky.social", "lincolnproject.us", "muellershewrote.com",
  "marcelias.bsky.social", "adamkinzinger.substack.com", "cnn.com", "dieworkwear.bsky.social", "propublica.org",
  "acyn.bsky.social", "mehdirhasan.bsky.social", "aaronparnas.bsky.social", "thegodshow.com", "thedailyshow.com",
  "dril.bsky.social", "sanders.senate.gov", "crockett.house.gov", "bencollins.bsky.social", "weratedogs.com",
  "joycewhitevance.bsky.social", "jojofromjerz.bsky.social", "joncooper-us.bsky.social", "therickwilson.bsky.social",
  "politico.com", "katiephang.bsky.social",
];

export class BlueskyPopular {
  constructor(private readonly deps: {
    cache: DiscoveryCache;
    appView: AppViewGet;
    handles?: readonly string[];
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /** `count` accounts for today: the next ones each day, so everyone listed gets a turn. */
  async leads(count: number): Promise<string[]> {
    const all = await this.all();
    if (all.length <= count) return all;
    const day = Math.floor((this.deps.now ?? Date.now)() / DAY_MS);
    return Array.from({ length: count }, (_, index) => all[(day * count + index) % all.length]!);
  }

  /** Every listed account that is still popular, most followed first. */
  private async all(): Promise<string[]> {
    try {
      const hit = await this.deps.cache.get(KEY);
      if (hit) return JSON.parse(hit) as string[];
    } catch {
      // Read them again.
    }
    const handles = this.deps.handles ?? BLUESKY_POPULAR_HANDLES;
    const pages: string[][] = [];
    for (let at = 0; at < handles.length; at += PROFILES_PER_CALL) pages.push(handles.slice(at, at + PROFILES_PER_CALL));
    const answers = await Promise.allSettled(pages.map((actors) => this.deps.appView("app.bsky.actor.getProfiles", { actors })));
    const followers = new Map<string, number>();
    for (const answer of answers) {
      if (answer.status === "rejected") {
        this.deps.logger?.warn("discovery: popular Bluesky accounts unavailable", {
          error: answer.reason instanceof Error ? answer.reason.message : String(answer.reason),
        });
        continue;
      }
      for (const raw of asArray(record(answer.value)?.["profiles"])) {
        const profile = record(raw);
        const did = profile?.["did"];
        const count = profile?.["followersCount"];
        if (typeof did === "string" && DID_PATTERN.test(did) && typeof count === "number" && count >= MIN_FOLLOWERS) followers.set(did, count);
      }
    }
    const dids = [...followers].sort((a, b) => b[1] - a[1]).map(([did]) => did);
    // Kept only when every page answered, so a short list isn't fixed for a day.
    if (dids.length && answers.every((answer) => answer.status === "fulfilled")) {
      await this.deps.cache.set(KEY, JSON.stringify(dids), "EX", TTL_SECONDS).catch(() => undefined);
    }
    return dids;
  }
}
