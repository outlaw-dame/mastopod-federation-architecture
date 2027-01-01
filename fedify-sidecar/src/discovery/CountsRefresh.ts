/**
 * Reads again how many likes, boosts and replies posts have, each from its own server, for an app (Memory) that shows
 * them. An older post's counts otherwise change there only when a new reaction passes through here, or when its thread
 * is opened.
 *
 * A post found deleted is said to be, and one edited since goes with the date of the edit, for the app to read it anew.
 * Only the post is read (and, where it only links to its collections, those), never its thread, and only the counts go
 * to the app, for a post it has. The app decides when a reading is old. Here, a post is read once a minute at most by all
 * replicas together, MAX_READING at once, and what doesn't fit in the queue is left for the next time it is shown.
 */
import { createHash } from "node:crypto";
import { type OriginEngagementCounts, readOriginEngagementCounts } from "../federation/conversation-backfill/apRefs.js";
import type { BridgedCopyStore } from "../search/aliases/BridgedCopyStore.js";
import { statusApi, type BridgedReactions, type ListGet } from "./BridgedReactions.js";
import { isTombstone, verifyOriginPost } from "../federation/conversation-backfill/ConversationBackfillService.js";
import { type ApReader, httpsUrl, record, sameOrigin } from "./AccountConsent.js";
import type { OldPostOriginals } from "./OldPostOriginals.js";
import { originCollection, readOriginPost } from "./OriginCounts.js";

export const MAX_COUNTS_ASKED = 50;
const MAX_READING = 6;
const MAX_WAITING = 500;
const CLAIM_SECONDS = 60;

export interface CountsRefreshRedis {
  set(key: string, value: string, ex: "EX", seconds: number, nx: "NX"): Promise<unknown>;
}

/**
 * A post's counts, and how many of them are not on ATProto too (`outside…`). For our own posts those are by accounts of
 * other servers. For a post Bridgy copied they are those it did not carry over, still with the ones by our own accounts:
 * Memory knows who of ours reacted, of any age and by kind, and takes those off itself.
 */
export interface PodCounts extends OriginEngagementCounts {
  outsideLikeCount?: number;
  outsideRepostCount?: number;
  outsideReplyCount?: number;
}

export interface CountedPost {
  post: Record<string, unknown>;
  counts: PodCounts;
  /** Where a post of ours was before its author moved here (OldPostOriginals). */
  original?: string;
}

/** One of our posts, as its Pod has it now. */
export async function readPodCounts(ap: ApReader, uri: string, originals?: Pick<OldPostOriginals, "withOriginal">): Promise<CountedPost | null> {
  const found = await readOriginPost(ap, uri, { fresh: true });
  if (!found) return null;
  const { likes, shares, replies } = found.counts;
  const counts: PodCounts = {
    likeCount: likes.total, repostCount: shares.total, replyCount: replies.total,
    outsideLikeCount: likes.outside, outsideRepostCount: shares.outside, outsideReplyCount: replies.outside,
  };
  return { post: found.post, ...(originals ? await originals.withOriginal(found.post, counts) : { counts }) };
}

/** Any other post: only what its server says, since one that gives no number may still have likes. Null when it says nothing. */
export async function readStatedCounts(ap: ApReader, uri: string, onGone?: () => Promise<void>, statusGet?: ListGet): Promise<CountedPost | null> {
  const fetched = await ap.fetch({ url: uri, bypassCache: true });
  if (fetched.ok && !sameOrigin(fetched.finalUrl, uri)) return null;
  if (fetched.ok ? isTombstone(fetched.body, uri) : fetched.reason === "remote-status" && fetched.status === 410) {
    await onGone?.();
    return null;
  }
  const post = fetched.ok ? record(fetched.body) : null;
  if (!post || post["id"] !== uri) return null;
  const read = async (name: "likes" | "shares" | "replies"): Promise<number | undefined> => {
    const collection = record(post[name]);
    const total = stated(collection);
    // One that comes with its first page and no total (as Mastodon's replies do) gives none at its own address either.
    if (total !== undefined || collection?.["first"] || collection?.["items"] || collection?.["orderedItems"]) return total;
    const url = httpsUrl(collection ? collection["id"] : post[name]);
    if (!url || !sameOrigin(url, uri)) return undefined;
    const answer = await ap.fetch({ url, bypassCache: true });
    return stated(originCollection(answer, url, uri));
  };
  // Only a sound total counts: the items listed may be one page of many.
  const stated = (collection: Record<string, unknown> | null): number | undefined => readOriginEngagementCounts({ likes: collection })?.likeCount;
  const [likeCount, repostCount, replyCount] = await Promise.all([read("likes"), read("shares"), read("replies")]);
  const counts: PodCounts = {
    ...(likeCount !== undefined ? { likeCount } : {}),
    ...(repostCount !== undefined ? { repostCount } : {}),
    ...(replyCount !== undefined ? { replyCount } : {}),
  };
  // Mastodon's AP replies collection frequently omits the total, while its
  // same-origin public status API reports it. Only fill missing values;
  // never override an explicit ActivityPub zero or count, crawl the thread,
  // use a proxy API, or ask about an unverified/nonpublic origin post.
  if (statusGet && (likeCount === undefined || repostCount === undefined || replyCount === undefined) && verifyOriginPost(uri, post).ok) {
    const api = statusApi(uri);
    if (api) {
      try {
        const status = record((await statusGet(api.url)).body);
        if (status?.["id"] === api.id && status["uri"] === uri &&
          (status["visibility"] === "public" || status["visibility"] === "unlisted") &&
          status["reblog"] == null) {
          const rest = readOriginEngagementCounts({
            likes: { totalItems: status["favourites_count"] },
            shares: { totalItems: status["reblogs_count"] },
            replies: { totalItems: status["replies_count"] },
          });
          if (counts.likeCount === undefined && rest?.likeCount !== undefined) counts.likeCount = rest.likeCount;
          if (counts.repostCount === undefined && rest?.repostCount !== undefined) counts.repostCount = rest.repostCount;
          if (counts.replyCount === undefined && rest?.replyCount !== undefined) counts.replyCount = rest.replyCount;
        }
      } catch {
        // The shared public REST budget, endpoint or server may be unavailable.
        // Existing origin readings stand; missing numbers remain unknown.
      }
    }
  }
  return Object.keys(counts).length || typeof post["updated"] === "string" ? { post, counts } : null;
}

export class CountsRefresh {
  private readonly waiting = new Set<string>();
  private reading = 0;
  private stopped = false;
  private tally = { read: 0, without: 0 };

  constructor(private readonly deps: {
    /** For posts on our own Pods, and for everyone else's: blocked servers are refused by both. */
    ownAp: ApReader;
    /** For posts on our own Pods that were brought along from another server. */
    originals?: Pick<OldPostOriginals, "withOriginal">;
    ap: ApReader;
    redis: CountsRefreshRedis;
    isOurs: (uri: string) => boolean;
    /** Public same-origin Mastodon-compatible status read, under the existing shared REST-list budget (no redirects). */
    statusGet?: ListGet;
    /** For a post Bridgy copied to ATProto: where that copy is, and how many reactions it carried over. */
    bridged?: { copies: Pick<BridgedCopyStore, "getCopy">; reactions: Pick<BridgedReactions, "read"> } | null;
    /** Sends the counts of a public post to the app, and where it was before. */
    pass: (post: Record<string, unknown>, counts: PodCounts, original?: string) => Promise<boolean>;
    /** Tells the app that a post was deleted, as its own server says (410 or a Tombstone; a 404 can mean other things). */
    gone?: (uri: string) => Promise<void>;
    logger?: { info(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /** Queues posts to be read; how many were taken. */
  ask(uris: readonly string[]): number {
    let taken = 0;
    for (const uri of uris.slice(0, MAX_COUNTS_ASKED)) {
      if (this.stopped || this.waiting.size >= MAX_WAITING) break;
      if (httpsUrl(uri) !== uri || this.waiting.has(uri)) continue;
      this.waiting.add(uri);
      taken += 1;
    }
    this.next();
    return taken;
  }

  stop(): void {
    this.stopped = true;
    this.waiting.clear();
  }

  private next(): void {
    while (this.reading < MAX_READING && this.waiting.size) {
      const uri = this.waiting.values().next().value!;
      this.waiting.delete(uri);
      this.reading += 1;
      void this.read(uri).then((passed) => {
        this.tally[passed ? "read" : "without"] += 1;
        this.reading -= 1;
        this.next();
        if (this.reading || this.waiting.size) return;
        this.deps.logger?.info("post counts: read again", this.tally);
        this.tally = { read: 0, without: 0 };
      });
    }
  }

  private async readOther(uri: string): Promise<CountedPost | null> {
    const found = await readStatedCounts(this.deps.ap, uri, () => this.deps.gone?.(uri) ?? Promise.resolve(), this.deps.statusGet);
    // Not knowing about a copy is no reason to hold back the counts.
    const copy = found && await this.deps.bridged?.copies.getCopy({ protocol: "ap", id: uri }).catch(() => null);
    if (copy?.protocol !== "at") return found;
    const shared = await this.deps.bridged!.reactions.read(copy.uri, uri);
    const outside = (total: number | undefined, both: number | null) => total === undefined || both === null ? undefined : Math.max(0, total - both);
    const { likeCount, repostCount, replyCount } = found!.counts;
    const [outsideLikeCount, outsideRepostCount, outsideReplyCount] = [outside(likeCount, shared.likes), outside(repostCount, shared.shares), outside(replyCount, shared.replies)];
    return { post: found!.post, counts: {
      ...found!.counts,
      ...(outsideLikeCount !== undefined ? { outsideLikeCount } : {}),
      ...(outsideRepostCount !== undefined ? { outsideRepostCount } : {}),
      ...(outsideReplyCount !== undefined ? { outsideReplyCount } : {}),
    } };
  }

  private async read(uri: string): Promise<boolean> {
    try {
      const key = `discovery:counts-read:v1:${createHash("sha256").update(uri).digest("base64url")}`;
      if ((await this.deps.redis.set(key, "1", "EX", CLAIM_SECONDS, "NX")) !== "OK") return false;
      const found = await (this.deps.isOurs(uri) ? readPodCounts(this.deps.ownAp, uri, this.deps.originals) : this.readOther(uri));
      return found ? await this.deps.pass(found.post, found.counts, ...(found.original ? [found.original] : [])) : false;
    } catch (error) {
      this.deps.logger?.warn("post counts: could not be read", { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }
}
