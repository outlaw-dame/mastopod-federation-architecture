/**
 * Feeds (app.bsky.feed.generator records) that accounts on our own Pods publish, from any app. The AppView finds them
 * from the relays like any other feed, but a new one has no likes yet and would be on no list, so its address is kept
 * here for the Feeds page. Which feeds exist is public: the record is in the account's public repo.
 */
import { FEED_URI } from "./RelayFeedCounts.js";

const KEY = "discovery:own-feeds:v1";
const MAX_KEPT = 2000;
/** One account can't fill the list, nor push others' feeds out of it. */
const MAX_PER_ACCOUNT = 5;

export interface OwnFeedsRedis {
  zadd(key: string, score: number, member: string): Promise<unknown>;
  zrem(key: string, member: string): Promise<unknown>;
  zrevrange(key: string, start: number, stop: number): Promise<string[]>;
  zremrangebyrank(key: string, start: number, stop: number): Promise<unknown>;
}

export class OwnFeeds {
  constructor(private readonly redis: OwnFeedsRedis, private readonly now: () => number = Date.now) {}

  async published(uri: string): Promise<void> {
    if (!FEED_URI.test(uri)) return;
    await this.redis.zadd(KEY, this.now(), uri);
    // Publishing a feed is rare, so reading the list then costs little.
    const maker = `${uri.slice(0, uri.indexOf("/", "at://".length))}/`;
    const theirs = (await this.all()).filter((kept) => kept.startsWith(maker));
    for (const old of theirs.slice(MAX_PER_ACCOUNT)) await this.redis.zrem(KEY, old);
    await this.redis.zremrangebyrank(KEY, 0, -MAX_KEPT - 1);
  }

  async removed(uri: string): Promise<void> {
    await this.redis.zrem(KEY, uri);
  }

  private all(): Promise<string[]> {
    return this.redis.zrevrange(KEY, 0, MAX_KEPT - 1);
  }

  /** Addresses, the last published or changed first, at most a few per account. */
  async list(limit: number): Promise<string[]> {
    const perAccount = new Map<string, number>();
    return (await this.all()).filter((uri) => {
      const did = FEED_URI.exec(uri)?.[1];
      const count = perAccount.get(did ?? "") ?? 0;
      if (!did || count >= MAX_PER_ACCOUNT) return false;
      perAccount.set(did, count + 1);
      return true;
    }).slice(0, limit);
  }
}
