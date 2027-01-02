/**
 * How many reactions to a post both networks count, because Bridgy Fed carried them over.
 *
 * Someone on the fediverse who uses Bridgy has an ATProto account that it keeps for them. When they like a post that is
 * on both networks, their like is on its server and, made by that account, on ATProto too; the same goes for a Bluesky
 * account that Bridgy shows on the fediverse. Either way one side of the pair is the bridge's own, so nobody has to be
 * matched by name:
 *  - on ATProto, those who reacted (getLikes, getRepostedBy, the first answers in getPostThread) with an account of the
 *    bridge: its handle ends in .ap.brid.gy, or it carries the label Bridgy gives its accounts, also with a handle of
 *    its owner's own. An account can only label itself, so a false label leaves out nobody else.
 *  - on the fediverse, those the post's own server lists (Mastodon's public favourited_by, reblogged_by and context)
 *    whose account is on bsky.brid.gy.
 *
 * What can't be known stays counted twice: Bluesky accounts on a server that states numbers but doesn't list people, and
 * whoever comes after the first MAX_PAGES pages.
 */
import { BRIDGY_BSKY_HOST } from "../search/aliases/BridgedCopy.js";
import { asArray, type AppViewGet, type DiscoveryCache, httpsUrl, record, sameOrigin } from "./AccountConsent.js";
import { originalOfBridgedPost } from "./CrossNetwork.js";

/** One page of a public list, and where it goes on. */
export type ListGet = (url: string) => Promise<{ body: unknown; next: string | null }>;

/** The server was asked enough for now: what it lists stays unknown until later. */
export class ListRefused extends Error {}

/** Reactions both networks count, of each kind; null when it could not be read. */
export interface SharedReactions { likes: number | null; shares: number | null; replies: number | null }

const MAX_PAGES = 5;
const AT_PAGE = 100;
const AP_PAGE = 80;
const KEEP_SECONDS = 30 * 60;
/** For an answer without what the fediverse server lists. */
const KEEP_PART_SECONDS = 5 * 60;
const BRIDGED_LABEL = "bridged-from-bridgy-fed-activitypub";
const MASTODON_POST = /\/statuses\/(\d{1,30})$/u;

/** Whether an ATProto account is the one Bridgy keeps for someone on the fediverse. */
export function isBridgedFromFediverse(profile: unknown): boolean {
  const account = record(profile);
  if (typeof account?.["handle"] === "string" && account["handle"].toLowerCase().endsWith(".ap.brid.gy")) return true;
  return asArray(account?.["labels"]).map(record).some((label) =>
    label?.["val"] === BRIDGED_LABEL && label["src"] === account!["did"] && label["neg"] !== true);
}

const isBridgedFromBluesky = (account: unknown): boolean => {
  const name = record(account)?.["acct"];
  return typeof name === "string" && name.toLowerCase().endsWith(`@${BRIDGY_BSKY_HOST}`);
};

/** The next page a Link header names. */
export function nextPage(link: string): string | null {
  return httpsUrl(/<([^<>]+)>\s*;[^<]*\brel="?next"?/u.exec(link)?.[1]);
}

export class BridgedReactions {
  constructor(private readonly deps: {
    appView: AppViewGet;
    getList: ListGet;
    cache: DiscoveryCache;
    onError?: (error: unknown) => void;
  }) {}

  /** For a post at `atUri` that is also at `apUri`; one of the two is Bridgy's copy. Kept for a while. Never throws. */
  async read(atUri: string, apUri: string): Promise<SharedReactions> {
    const key = `discovery:bridged-reactions:v1:${atUri} ${apUri}`;
    const kept = await this.deps.cache.get(key).catch(() => null);
    if (kept) {
      try { return JSON.parse(kept) as SharedReactions; } catch { /* read again */ }
    }
    let part = false;
    const missed = () => { part = true; };
    const [likes, shares, replies] = await Promise.all([
      this.sum(this.onAt("app.bsky.feed.getLikes", atUri, "likes", (like) => record(like)?.["actor"]), this.onAp(apUri, "favourited_by", missed), missed),
      this.sum(this.onAt("app.bsky.feed.getRepostedBy", atUri, "repostedBy", (actor) => actor), this.onAp(apUri, "reblogged_by", missed), missed),
      this.sum(this.repliesOnAt(atUri), this.repliesOnAp(apUri), missed),
    ]);
    const shared = { likes, shares, replies };
    if (likes !== null && shares !== null && replies !== null) {
      await this.deps.cache.set(key, JSON.stringify(shared), "EX", part ? KEEP_PART_SECONDS : KEEP_SECONDS).catch(() => undefined);
    }
    return shared;
  }

  /** ATProto's side has to be known; a fediverse server that lists nobody adds none. */
  private async sum(at: Promise<number>, ap: Promise<number>, missed: () => void): Promise<number | null> {
    const [there, here] = await Promise.allSettled([at, ap]);
    if (there.status === "rejected") {
      this.deps.onError?.(there.reason);
      return null;
    }
    if (here.status === "rejected") {
      if (here.reason instanceof ListRefused) return null;
      missed();
    }
    return there.value + (here.status === "fulfilled" ? here.value : 0);
  }

  private async onAt(method: string, uri: string, field: string, actorOf: (item: unknown) => unknown): Promise<number> {
    let [found, cursor] = [0, ""];
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = record(await this.deps.appView(method, { uri, limit: String(AT_PAGE), ...(cursor ? { cursor } : {}) }));
      found += asArray(body?.[field]).filter((item) => isBridgedFromFediverse(actorOf(item))).length;
      if (typeof body?.["cursor"] !== "string" || !body["cursor"]) break;
      cursor = body["cursor"];
    }
    return found;
  }

  private async repliesOnAt(uri: string): Promise<number> {
    const thread = record(record(await this.deps.appView("app.bsky.feed.getPostThread", { uri, depth: "1", parentHeight: "0" }))?.["thread"]);
    return asArray(thread?.["replies"]).filter((reply) => isBridgedFromFediverse(record(record(reply)?.["post"])?.["author"])).length;
  }

  private async onAp(uri: string, list: "favourited_by" | "reblogged_by", missed: () => void): Promise<number> {
    const api = statusApi(uri);
    let next: string | null = api && `${api.url}/${list}?limit=${AP_PAGE}`;
    let found = 0;
    for (let page = 0; next && page < MAX_PAGES; page++) {
      const answer: Awaited<ReturnType<ListGet>> | null = await this.deps.getList(next).catch((error) => {
        // What was found on earlier pages stands when a later one doesn't come.
        if (page === 0) throw error;
        missed();
        return null;
      });
      found += asArray(answer?.body).filter(isBridgedFromBluesky).length;
      next = answer?.next && sameOrigin(answer.next, uri) ? answer.next : null;
    }
    return found;
  }

  private async repliesOnAp(uri: string): Promise<number> {
    const api = statusApi(uri);
    if (!api) return 0;
    const { body } = await this.deps.getList(`${api.url}/context`);
    return asArray(record(body)?.["descendants"]).map(record)
      .filter((reply) => reply?.["in_reply_to_id"] === api.id && isBridgedFromBluesky(reply["account"])).length;
  }
}

/** Mastodon's address for a post of its own; null for other software, and for Bridgy's copies, which nobody lists. */
export function statusApi(uri: string): { url: string; id: string } | null {
  const id = httpsUrl(uri) && !originalOfBridgedPost(uri) ? MASTODON_POST.exec(new URL(uri).pathname)?.[1] : undefined;
  return id ? { url: `${new URL(uri).origin}/api/v1/statuses/${id}`, id } : null;
}
