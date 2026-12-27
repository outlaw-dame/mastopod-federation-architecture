/**
 * How many likes, boosts and replies a fediverse post has now, read from its own
 * server. A Pod lists them in collections beside the post and says how many there
 * are (totalItems); Mastodon states the totals in the post itself. A like taken
 * back is gone from both.
 */
import { type ApReader, asArray, httpsUrl, record, sameOrigin } from "./AccountConsent.js";

export interface OriginCount {
  total: number;
  /** Of those, the ones listed that are by accounts of other servers. 0 when only a number is given. */
  outside: number;
}

export interface OriginCounts { likes: OriginCount; shares: OriginCount; replies: OriginCount }

const NONE: OriginCount = { total: 0, outside: 0 };

/** What a collection says it holds; null when it says nothing. */
export function countOf(collection: Record<string, unknown>, postUri: string): OriginCount | null {
  const items = asArray(collection["orderedItems"] ?? collection["items"]);
  const stated = collection["totalItems"];
  if (stated === undefined && !items.length) return null;
  const outside = items.filter((item) => {
    const id = typeof item === "string" ? item : record(item)?.["id"];
    return typeof id === "string" && !sameOrigin(id, postUri);
  }).length;
  return { total: typeof stated === "number" && Number.isSafeInteger(stated) && stated >= 0 ? stated : items.length, outside };
}

/** The post's counts, or null when it, or one of them, could not be read. A post without a collection has none of that kind. */
export async function readOriginCounts(ap: ApReader, postUri: string): Promise<OriginCounts | null> {
  return (await readOriginPost(ap, postUri))?.counts ?? null;
}

/** The same, with the post. `fresh`: not as it was up to a minute ago (RemoteFetchService keeps answers that long). */
export async function readOriginPost(ap: ApReader, postUri: string, { fresh = false }: { fresh?: boolean } = {}): Promise<{ post: Record<string, unknown>; counts: OriginCounts } | null> {
  const get = (url: string) => ap.fetch({ url, ...(fresh ? { bypassCache: true } : {}) });
  const fetched = await get(postUri);
  const post = fetched.ok ? record(fetched.body) : null;
  if (!post || post["id"] !== postUri) return null;
  const read = async (name: "likes" | "shares" | "replies"): Promise<OriginCount | null> => {
    const collection = post[name];
    const stated = record(collection) && countOf(record(collection)!, postUri);
    if (stated) return stated;
    const url = httpsUrl(typeof collection === "string" ? collection : record(collection)?.["id"]);
    if (!url || !sameOrigin(url, postUri)) return NONE;
    const answer = await get(url);
    if (!answer.ok) return answer.status === 404 || answer.status === 410 ? NONE : null;
    return countOf(record(answer.body) ?? {}, postUri) ?? NONE;
  };
  const [likes, shares, replies] = await Promise.all([read("likes"), read("shares"), read("replies")]);
  return likes && shares && replies ? { post, counts: { likes, shares, replies } } : null;
}
