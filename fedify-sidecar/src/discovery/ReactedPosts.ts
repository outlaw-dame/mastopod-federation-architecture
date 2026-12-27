/**
 * Which fediverse posts people react to in what passes through this server: likes,
 * emoji reactions and boosts by our accounts (from Paper or any other app on a Pod
 * here), and those other servers deliver to us.
 *
 * It only finds candidates for PopularPosts. A post on a Pod here never states its
 * counts when it is made, and a like is addressed to the author alone, so nothing
 * on the public streams says that a post was liked. The real counts, with likes
 * taken back left out, are read from the post's own server (OriginCounts).
 *
 * Kept in Valkey: a post's address and how many reactions were seen, for at most
 * two days. Not who reacted, and nothing that says whether the post is public:
 * PopularPosts shows only posts the public index has. How many of the reactions
 * were by our own accounts is kept too: theirs go out on both networks, so a post
 * that is on both has them in either count. For those, which post a reaction was
 * about is kept under a hash of the reaction's address, so it can be taken back.
 */
import { createHash } from "node:crypto";
import { isApEmojiReactionActivity } from "../utils/apEmojiReactions.js";
import { asArray, httpsUrl, record } from "./AccountConsent.js";
import { originalOfBridgedPost } from "./CrossNetwork.js";

const PREFIX = "discovery:reacted-posts:v1";
const WINDOW_MS = 12 * 60 * 60 * 1000;
/** The window under way and the three before it: the last 36 to 48 hours, as far back as popular posts go. */
const WINDOWS = 4;
const TTL_SECONDS = 48 * 60 * 60;
const MAX_POSTS = 5000;
const REACTIONS = new Set(["Like", "EmojiReact", "Announce"]);

export interface ReactedPostsRedis {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
  set(key: string, value: string, ex: "EX", seconds: number, nx: "NX"): Promise<unknown>;
  getdel(key: string): Promise<string | null>;
  zmscore(key: string, ...members: string[]): Promise<(string | null)[]>;
  zrevrange(key: string, start: number, stop: number, withScores: "WITHSCORES"): Promise<string[]>;
}

/** Counts one reaction. A new post takes the place of the least reacted to once there are ARGV[2] of them. */
const COUNT = `
if redis.call('ZSCORE', KEYS[1], ARGV[1]) == false and redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then
  redis.call('ZPOPMIN', KEYS[1])
end
redis.call('ZINCRBY', KEYS[1], 1, ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[3])
return 1
`;

/** Takes back one of our own accounts' reactions, seen in this window or an earlier one: the windows are added up. */
const UNCOUNT = `
redis.call('ZINCRBY', KEYS[1], -1, ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[2])
return 1
`;

/** What a like, emoji reaction or boost is about; null for anything else. */
export function reactionTarget(activity: unknown): string | null {
  const reaction = record(activity);
  if (!asArray(reaction?.["type"]).some((type) => typeof type === "string" && REACTIONS.has(type))) return null;
  const object = asArray(reaction!["object"])[0];
  return httpsUrl(typeof object === "string" ? object : record(object)?.["id"]);
}

/** The post a reaction counts for as popular; null for anything else, and for one's own post. Exported for tests. */
export function reactedPost(activity: unknown, actorUri: string): string | null {
  const uri = reactionTarget(activity);
  // Bridgy's copy of an ATProto post is counted on ATProto. A Pod's posts are under its owner's address.
  if (!uri || originalOfBridgedPost(uri) || uri.startsWith(`${actorUri}/`)) return null;
  return uri;
}

/** Whether both networks count such a reaction by an account of ours: ATProto's likes and reposts have no emoji reactions. */
const isOnBoth = (reaction: unknown): boolean => !isApEmojiReactionActivity(reaction);

const activityKey = (id: string): string => `${PREFIX}:by:${createHash("sha256").update(id).digest("base64url")}`;

export class ReactedPosts {
  constructor(private readonly redis: ReactedPostsRedis, private readonly options: {
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  } = {}) {}

  /** Counts a reaction; `here`: by an account of ours, which can also take one back. Never throws, and what handles the activity needn't wait for it. */
  async observe(activity: unknown, actorUri: string, { here = false }: { here?: boolean } = {}): Promise<void> {
    try {
      if (here && asArray(record(activity)?.["type"]).includes("Undo")) return await this.takeBack(asArray(record(activity)!["object"])[0], actorUri);
      const uri = reactedPost(activity, actorUri);
      if (!uri) return;
      const onBoth = here && isOnBoth(activity);
      const id = onBoth ? httpsUrl(record(activity)!["id"]) : null;
      // One that comes by twice is one reaction.
      const counted = onBoth && (!id || await this.redis.set(activityKey(id), uri, "EX", TTL_SECONDS, "NX") === "OK");
      const keys = [this.key(this.window()), ...(counted ? [this.key(this.window(), "here:")] : [])];
      await Promise.all(keys.map((key) => this.redis.eval(COUNT, 1, key, uri, MAX_POSTS, TTL_SECONDS)));
    } catch (error) {
      this.options.logger?.warn("reacted posts: write failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** A Pod undoes a reaction by its address, so which post that was about is kept with it. */
  private async takeBack(reaction: unknown, actorUri: string): Promise<void> {
    const id = httpsUrl(typeof reaction === "string" ? reaction : record(reaction)?.["id"]);
    const uri = id ? await this.redis.getdel(activityKey(id)) : isOnBoth(reaction) ? reactedPost(reaction, actorUri) : null;
    if (uri) await this.redis.eval(UNCOUNT, 1, this.key(this.window(), "here:"), uri, TTL_SECONDS);
  }

  /** Addresses of the posts with the most reactions seen, the most first. */
  async top(limit: number): Promise<string[]> {
    const current = this.window();
    const seen = new Map<string, number>();
    const windows = await Promise.all(Array.from({ length: WINDOWS }, (_, i) =>
      this.redis.zrevrange(this.key(current - i), 0, limit - 1, "WITHSCORES")));
    for (const flat of windows) {
      for (let i = 0; i + 1 < flat.length; i += 2) seen.set(flat[i]!, (seen.get(flat[i]!) ?? 0) + (Number(flat[i + 1]) || 0));
    }
    return [...seen].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([uri]) => uri);
  }

  /** How many reactions to each of these posts, not taken back, were by accounts of ours, for those that had any. */
  async byOurs(uris: readonly string[]): Promise<Map<string, number>> {
    const seen = new Map<string, number>();
    if (!uris.length) return seen;
    const current = this.window();
    const windows = await Promise.all(Array.from({ length: WINDOWS }, (_, i) => this.redis.zmscore(this.key(current - i, "here:"), ...uris)));
    for (const scores of windows) scores.forEach((score, i) => { if (score) seen.set(uris[i]!, (seen.get(uris[i]!) ?? 0) + (Number(score) || 0)); });
    return new Map([...seen].filter(([, reactions]) => reactions > 0));
  }

  private window(): number {
    return Math.floor((this.options.now ?? Date.now)() / WINDOW_MS);
  }

  private key(window: number, kind = ""): string {
    return `${PREFIX}:${kind}${window}`;
  }
}
