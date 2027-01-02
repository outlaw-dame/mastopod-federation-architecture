/**
 * What a post was before its author moved here, and the likes and boosts it got there.
 *
 * Someone who moves to a Pod can bring their old fediverse posts along. Each is a new post here, at a new address, and
 * states the one it had (`previously`). While the old server answers, its numbers are read there, as for any other post;
 * when it doesn't, the numbers the Pod kept at the move stand.
 *
 * A post can state any address, also of someone else's popular post. So the Pod is asked for the original: it answers
 * only for posts it brought along itself, after both accounts named each other (services/old-posts.service.mts there).
 */
import type { ListGet } from "./BridgedReactions.js";
import type { ApReader } from "./AccountConsent.js";
import { httpsUrl, record } from "./AccountConsent.js";
import { type PodCounts, readStatedCounts } from "./CountsRefresh.js";

const TIMEOUT_MS = 5000;

export interface OldPostOriginalsDeps {
  /** The Pod provider's address. */
  podUrl: string;
  /** For the old servers; blocked ones are refused. */
  ap: ApReader;
  statusGet?: ListGet;
  fetchPod?: typeof fetch;
}

const total = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export class OldPostOriginals {
  constructor(private readonly deps: OldPostOriginalsDeps) {}

  /** The post that one of ours was made from, with the numbers the Pod kept; null for any other. Fails when the Pod can't say. */
  async originalOf(post: Record<string, unknown>): Promise<{ uri: string; likes?: number; shares?: number } | null> {
    const uri = httpsUrl(post["id"]);
    if (!uri || !httpsUrl(post["previously"])) return null;
    const url = new URL("/api/old-posts/original", this.deps.podUrl);
    url.searchParams.set("post", uri);
    const answer = await (this.deps.fetchPod ?? fetch)(url, {
      headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (answer.status === 404) return null;
    if (!answer.ok) throw new Error(`The Pod could not say what a post was made from (${answer.status})`);
    const kept = record(await answer.json());
    const original = httpsUrl(kept?.["original"]);
    return original ? { uri: original, likes: total(kept?.["likes"]), shares: total(kept?.["shares"]) } : null;
  }

  /** The post's counts with those of its original added, and which that is. Fails when the Pod can't say, so that no lower ones go out. */
  async withOriginal(post: Record<string, unknown>, counts: PodCounts): Promise<{ counts: PodCounts; original?: string }> {
    const original = await this.originalOf(post);
    if (!original) return { counts };
    const live = (await readStatedCounts(this.deps.ap, original.uri, undefined, this.deps.statusGet).catch(() => null))?.counts;
    const likes = live?.likeCount ?? original.likes ?? 0;
    const reposts = live?.repostCount ?? original.shares ?? 0;
    const replies = live?.replyCount ?? 0;
    // None of them reached ATProto, nor any account here as a reaction to this post.
    const add = (have: number | undefined, more: number) => (have === undefined && more === 0 ? undefined : (have ?? 0) + more);
    const sum: PodCounts = {
      likeCount: add(counts.likeCount, likes),
      repostCount: add(counts.repostCount, reposts),
      replyCount: add(counts.replyCount, replies),
      outsideLikeCount: add(counts.outsideLikeCount, likes),
      outsideRepostCount: add(counts.outsideRepostCount, reposts),
      outsideReplyCount: add(counts.outsideReplyCount, replies),
    };
    return {
      counts: Object.fromEntries(Object.entries(sum).filter(([, value]) => value !== undefined)) as PodCounts,
      original: original.uri,
    };
  }
}
