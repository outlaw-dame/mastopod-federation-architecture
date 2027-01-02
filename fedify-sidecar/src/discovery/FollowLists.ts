/**
 * Whom an account follows, when it shows that to everyone, for "followed by people you follow".
 *
 * An account can keep its follow list to itself, and then it is never used:
 *  - ActivityPub: Mastodon's hide_collections gives a `following` collection with a count and no pages. A
 *    collection that needs a permission, or isn't there, is taken the same way.
 *  - ATProto: follows are public records, so only an account that hides from logged-out viewers
 *    (!no-unauthenticated) is left out.
 *
 * One account is asked about at a time and never for whom. An answer is kept for a day, so a list hidden since is
 * dropped within a day.
 */
import { createHash } from "node:crypto";
import {
  DID_PATTERN,
  asArray,
  httpsUrl,
  record,
  sameOrigin,
  type ApReader,
  type AppViewGet,
  type DiscoveryCache,
} from "./AccountConsent.js";
import { didOfBridgedActor } from "./CrossNetwork.js";

export type FollowList =
  /** The newest follows first, as far as they were read: actor URIs and DIDs. A bridged ATProto account is its DID. */
  | { ok: true; follows: string[] }
  /** hidden: the account doesn't show its follows; unreadable: they could not be read just now. */
  | { ok: false; reason: "hidden" | "unreadable" };

const TTL_SECONDS = 24 * 60 * 60;
/** For a list that broke off part way, so the rest is tried again soon. */
const PARTIAL_TTL_SECONDS = 60 * 60;
/** Mastodon gives 12 a page, so this is its newest hundred or so, without asking one server for much. */
const MAX_AP_PAGES = 8;
const MAX_AT_PAGES = 2;
const MAX_FOLLOWS = 200;
const NO_UNAUTHENTICATED = "!no-unauthenticated";
/** How long a read waits when we have asked one server enough for this minute, and how often before it gives up. */
const PACE_WAIT_MS = 20_000;
const MAX_PACE_WAITS = 45;
/** More lists than this being read at once don't wait, so waiting reads can't pile up. */
const MAX_WAITING = 500;

const cacheKey = (id: string) => `discovery:follows:v1:${createHash("sha256").update(id).digest("hex")}`;

type Read = { list: FollowList; complete: boolean };

export class FollowLists {
  /** What a caller gets: the list, or unreadable as soon as the read has to wait its turn. */
  private readonly reading = new Map<string, Promise<FollowList>>();

  constructor(private readonly deps: {
    ap: ApReader;
    appView: AppViewGet;
    cache: DiscoveryCache;
    /** Waits between tries; replaced in tests. */
    sleep?: (ms: number) => Promise<void>;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /**
   * One read from a server. When our own limit for that server is reached, it waits its turn: many people follow
   * accounts on the same large server. Whoever asked is told at once (onWait), and a later ask finds the list.
   */
  private async fetch(url: string, onWait: () => void): ReturnType<ApReader["fetch"]> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }));
    for (let waits = 0; ; waits++) {
      const answer = await this.deps.ap.fetch({ url });
      if (answer.ok || answer.reason !== "rate-limited" || waits >= MAX_PACE_WAITS || this.reading.size > MAX_WAITING) return answer;
      onWait();
      await sleep(PACE_WAIT_MS);
    }
  }

  /** Whom this account follows. `id` is an https actor URI or a DID. */
  async read(id: string): Promise<FollowList> {
    try {
      const hit = await this.deps.cache.get(cacheKey(id));
      if (hit) return JSON.parse(hit) as FollowList;
    } catch {
      // A cache miss or a bad entry: read it again.
    }
    let reading = this.reading.get(id);
    if (!reading) {
      reading = new Promise<FollowList>((resolve) => {
        const onWait = () => resolve({ ok: false, reason: "unreadable" });
        void this.readAndKeep(id, onWait).then(resolve).finally(() => this.reading.delete(id));
      });
      this.reading.set(id, reading);
    }
    return reading;
  }

  private async readAndKeep(id: string, onWait: () => void): Promise<FollowList> {
    let answer: Read;
    try {
      answer = DID_PATTERN.test(id) ? await this.readAt(id) : await this.readAp(id, onWait);
    } catch (error) {
      this.deps.logger?.warn("discovery: follows could not be read", { error: error instanceof Error ? error.message : String(error) });
      return { ok: false, reason: "unreadable" };
    }
    const { list, complete } = answer;
    if (list.ok || list.reason === "hidden") {
      await this.deps.cache
        .set(cacheKey(id), JSON.stringify(list), "EX", complete ? TTL_SECONDS : PARTIAL_TTL_SECONDS)
        .catch(() => undefined);
    }
    return list;
  }

  private async readAp(actorUri: string, onWait: () => void): Promise<Read> {
    const unreadable: Read = { list: { ok: false, reason: "unreadable" }, complete: false };
    const hidden: Read = { list: { ok: false, reason: "hidden" }, complete: true };
    const fetchedActor = await this.fetch(actorUri, onWait);
    if (!fetchedActor.ok) return unreadable;
    const actor = record(fetchedActor.body);
    const id = httpsUrl(actor?.["id"]);
    if (!actor || !id || !sameOrigin(id, fetchedActor.finalUrl)) return unreadable;
    const following = httpsUrl(actor["following"]);
    if (!following || !sameOrigin(following, id)) return hidden;

    const fetched = await this.fetch(following, onWait);
    if (!fetched.ok) return [401, 403, 404, 410].includes(fetched.status) ? hidden : unreadable;
    const collection = record(fetched.body);
    if (!collection) return unreadable;

    const follows = new Set<string>();
    const add = (page: Record<string, unknown>) => {
      for (const item of asArray(page["orderedItems"] ?? page["items"])) {
        const uri = httpsUrl(item);
        if (uri && uri !== id && follows.size < MAX_FOLLOWS) follows.add(didOfBridgedActor(uri) ?? uri);
      }
    };
    add(collection);
    let next: unknown = collection["first"];
    if (!next && !follows.size) {
      return collection["totalItems"] === 0 ? { list: { ok: true, follows: [] }, complete: true } : hidden;
    }
    let complete = true;
    const visited = new Set<string>();
    for (let page = 0; next && page < MAX_AP_PAGES && follows.size < MAX_FOLLOWS; page++) {
      let body = record(next);
      if (!body) {
        const url = httpsUrl(next);
        if (!url || !sameOrigin(url, id) || visited.has(url)) break;
        visited.add(url);
        const fetchedPage = await this.fetch(url, onWait);
        body = fetchedPage.ok ? record(fetchedPage.body) : null;
        if (!body) {
          if (!follows.size) return unreadable;
          complete = false;
          break;
        }
      }
      add(body);
      next = body["next"];
    }
    return { list: { ok: true, follows: [...follows] }, complete };
  }

  private async readAt(did: string): Promise<Read> {
    const follows = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_AT_PAGES; page++) {
      const body = record(await this.deps.appView("app.bsky.graph.getFollows", { actor: did, limit: "100", ...(cursor ? { cursor } : {}) }));
      const subject = record(body?.["subject"]);
      if (!body || subject?.["did"] !== did) throw new Error("the AppView did not answer with the account's follows");
      if (asArray(subject["labels"]).some((label) => record(label)?.["val"] === NO_UNAUTHENTICATED)) {
        return { list: { ok: false, reason: "hidden" }, complete: true };
      }
      for (const entry of asArray(body["follows"])) {
        const followed = record(entry)?.["did"];
        if (typeof followed === "string" && DID_PATTERN.test(followed) && followed !== did && follows.size < MAX_FOLLOWS) follows.add(followed);
      }
      cursor = typeof body["cursor"] === "string" && body["cursor"] ? body["cursor"] : null;
      if (!cursor) break;
    }
    return { list: { ok: true, follows: [...follows] }, complete: true };
  }
}
