/**
 * A small sample of posts on the onboarding topics from ATProto accounts nobody
 * here follows, taken from the relays we already read, so suggestions, search
 * and trends include people who are new to everyone on this server.
 *
 * Followed hashtags bring in every post with them; a topic nobody follows yet
 * brings in nothing, and its suggestions would stay empty. The sample fills
 * that gap within hard caps, counted in Valkey across every relay and worker:
 *  - POSTS_PER_HOUR in all (AT_INGRESS_TOPIC_SAMPLE_PER_HOUR changes it),
 *  - POSTS_PER_TAG_PER_HOUR for one hashtag, so a busy one doesn't fill it,
 *  - POSTS_PER_AUTHOR_PER_DAY for one account.
 * The hourly caps are handed out in ten-minute parts, so the sample isn't only
 * the first minutes of each hour. The same post from several relays is taken once.
 *
 * Sampled posts are for search only: they are not bridged, and no replies or
 * quoted posts are fetched for them. Replies and posts their author labelled
 * adult or graphic are not sampled.
 *
 * AT_INGRESS_TOPIC_SAMPLE=false turns it off; AT_INGRESS_TOPIC_SAMPLE_TAGS
 * replaces the hashtags (comma separated).
 */
import { followedTagsOf, normalizeFollowedTag } from "./FollowedTags.js";

export const POSTS_PER_HOUR = 300;
export const POSTS_PER_TAG_PER_HOUR = 18;
export const POSTS_PER_AUTHOR_PER_DAY = 3;
const PART_MS = 10 * 60 * 1000;
const PARTS_PER_HOUR = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FULL_AUTHORS = 50_000;

/** The hashtags of the interests onboarding offers (memory-api, src/interests.ts). */
export const DEFAULT_TOPIC_TAGS: readonly string[] = `
photography photo photos photographer streetphotography filmphotography
science sciencemastodon physics biology chemistry astronomy
books reading literature bookstodon booksky amreading
film movies tv television cinema filmsky
music nowplaying newmusic musician musicsky
sports sport football soccer baseball basketball
food cooking recipes foodie baking
climate climatechange climatecrisis climateaction sustainability
design graphicdesign uxdesign typography webdesign
politics uspolitics policy elections
art mastoart artsky illustration painting digitalart
tech technology programming softwaredevelopment webdev
nba nbatwitter nbasky nfl nflsky
parenting parents motherhood fatherhood
anime manga animesky
ai artificialintelligence machinelearning llm genai
news worldnews breakingnews international
apple ios macos iphone ipad
playstation xbox nintendo nintendoswitch consolegaming pcgaming steamdeck pcgamer
opensource foss freesoftware linux oss
kpop kpopsky entertainment celebrity popculture
fashion ootd streetwear
travel travelphotography traveling vacation
fitness workout running gym cycling
mentalhealth mentalhealthawareness selfcare wellbeing
pets catsofmastodon dogsofmastodon wildlife birds nature
academia academicchatter phdlife research highered
business finance economics investing startups
cars electricvehicles carsofmastodon automotive
crafts diy knitting crochet sewing woodworking
history histodons historysky archaeology
beauty makeup skincare
socialmedia twittermigration bluesky
fediverse opensocialweb activitypub atproto mastodon decentralization
wwe wrestling prowrestling aew
`.trim().split(/\s+/u);

/**
 * Takes a place for one post, all or nothing.
 * KEYS: the post, the part's total, the author's day, then each tag's part.
 * ARGV: the total's cap, a tag's cap, an author's cap.
 * Answers "ok", "seen", "total", "author", or "tag" when every tag is full.
 */
const TAKE = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 'seen' end
if tonumber(redis.call('GET', KEYS[2]) or '0') >= tonumber(ARGV[1]) then return 'total' end
if tonumber(redis.call('GET', KEYS[3]) or '0') >= tonumber(ARGV[3]) then return 'author' end
local open = false
for i = 4, #KEYS do
  if tonumber(redis.call('GET', KEYS[i]) or '0') < tonumber(ARGV[2]) then open = true end
end
if not open then return 'tag' end
redis.call('SET', KEYS[1], '1', 'EX', 86400)
redis.call('INCR', KEYS[2]) redis.call('EXPIRE', KEYS[2], 1200)
redis.call('INCR', KEYS[3]) redis.call('EXPIRE', KEYS[3], 90000)
for i = 4, #KEYS do redis.call('INCR', KEYS[i]) redis.call('EXPIRE', KEYS[i], 1200) end
return 'ok'
`;

export interface TopicSampleRedis {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

export type TopicSampleOutcome = "ok" | "seen" | "total" | "author" | "tag" | "not_sampled" | "error";

const ADULT_LABELS = new Set(["porn", "sexual", "nudity", "graphic-media", "nsfw", "gore"]);

function selfLabelledAdult(record: Record<string, unknown>): boolean {
  const labels = record["labels"] as { values?: unknown } | undefined;
  return Array.isArray(labels?.values)
    && labels.values.some((label) => ADULT_LABELS.has(String((label as { val?: unknown } | null)?.val ?? "").toLowerCase()));
}

export class TopicSample {
  private readonly tags: ReadonlySet<string>;
  private readonly perPart: number;
  private readonly perTagPart: number;
  private part = -1;
  private open: ReadonlySet<string>;
  private day = -1;
  private readonly fullAuthors = new Set<string>();

  constructor(private readonly redis: TopicSampleRedis, private readonly options: {
    tags?: readonly string[];
    perHour?: number;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  } = {}) {
    this.tags = new Set((options.tags ?? DEFAULT_TOPIC_TAGS).map(normalizeFollowedTag).filter((tag): tag is string => tag !== null));
    this.open = this.tags;
    this.perPart = Math.max(1, Math.ceil((options.perHour ?? POSTS_PER_HOUR) / PARTS_PER_HOUR));
    this.perTagPart = Math.ceil(POSTS_PER_TAG_PER_HOUR / PARTS_PER_HOUR);
  }

  /**
   * The hashtags still worth looking for in this account's posts; empty once the
   * sample or the account is full, so nothing is verified for no use. What is
   * full is remembered here from the last answer, so asking costs no lookup.
   */
  openTags(did: string): ReadonlySet<string> {
    this.roll();
    return this.fullAuthors.has(did) ? new Set() : this.open;
  }

  /** Whether to take this verified new post, counting it when so. */
  async take(did: string, rkey: string, record: Record<string, unknown> | null): Promise<TopicSampleOutcome> {
    if (!record || record["reply"] || selfLabelledAdult(record)) return "not_sampled";
    const { part, day } = this.roll();
    const tags = followedTagsOf(record, this.tags);
    if (!tags.length) return "not_sampled";
    const key = (name: string) => `at:ingress:topic-sample:v1:${name}`;
    let outcome: TopicSampleOutcome;
    try {
      outcome = String(await this.redis.eval(
        TAKE, 3 + tags.length,
        key(`post:${did}/${rkey}`), key(`total:${part}`), key(`author:${day}:${did}`), ...tags.map((tag) => key(`tag:${part}:${tag}`)),
        this.perPart, this.perTagPart, POSTS_PER_AUTHOR_PER_DAY,
      )) as TopicSampleOutcome;
    } catch (error) {
      // The sample is optional: without its counters nothing is taken.
      this.options.logger?.warn("topic sample: counting failed", { error: error instanceof Error ? error.message : String(error) });
      return "error";
    }
    if (part === this.part) {
      if (outcome === "total") this.open = new Set();
      else if (outcome === "tag") this.open = new Set([...this.open].filter((tag) => !tags.includes(tag)));
    }
    if (outcome === "author" && day === this.day && this.fullAuthors.size < MAX_FULL_AUTHORS) this.fullAuthors.add(did);
    return outcome;
  }

  private roll(): { part: number; day: number } {
    const now = (this.options.now ?? Date.now)();
    const part = Math.floor(now / PART_MS);
    const day = Math.floor(now / DAY_MS);
    if (part !== this.part) { this.part = part; this.open = this.tags; }
    if (day !== this.day) { this.day = day; this.fullAuthors.clear(); }
    return { part, day };
  }
}

/** The sample as the environment sets it, or null when it is off. */
export function topicSampleFromEnv(redis: TopicSampleRedis, env: NodeJS.ProcessEnv, logger?: { warn(message: string, meta?: Record<string, unknown>): void }): TopicSample | null {
  if (/^(false|off|0|no)$/i.test(env["AT_INGRESS_TOPIC_SAMPLE"] ?? "")) return null;
  const perHour = Number.parseInt(env["AT_INGRESS_TOPIC_SAMPLE_PER_HOUR"] ?? "", 10);
  const tags = (env["AT_INGRESS_TOPIC_SAMPLE_TAGS"] ?? "").split(",").map((tag) => tag.trim()).filter(Boolean);
  return new TopicSample(redis, {
    ...(Number.isFinite(perHour) && perHour > 0 ? { perHour } : {}),
    ...(tags.length ? { tags } : {}),
    logger,
  });
}
