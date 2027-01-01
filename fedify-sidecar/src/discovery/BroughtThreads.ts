/**
 * The conversation around a post that someone brought along when they moved here, for an app (Memory) that opens it.
 *
 * Such a post was added to the Pod without telling anyone, so the app may have it and not the rest of its author's own
 * thread; and the answers of others are still with the post it was made from, on the old server. When the post is
 * opened, its author's thread is read from the Pod and passed on, then the original's conversation is read again from
 * its server as any other (conversation backfill). The app is told which two posts are one, and shows them as one.
 *
 * Only for posts the Pod confirms it brought along (OldPostOriginals): a post can state any address as its earlier one.
 */
import { createHash } from "node:crypto";
import { type ApReader, asArray, httpsUrl, record, sameOrigin } from "./AccountConsent.js";
import type { OldPostOriginals } from "./OldPostOriginals.js";
import { originCollection } from "./OriginCounts.js";

/** One post is opened by many; its thread is read this often at most. */
const CLAIM_SECONDS = 15 * 60;
/** When something could not be read, sooner. */
const RETRY_SECONDS = 60;
const MAX_UP = 40;
const MAX_POSTS = 100;
const MAX_PAGES = 10;
const AT_ONCE = 4;
const MAX_OPEN = 4;

export interface BroughtThreadsDeps {
  /** For our own Pods. */
  ap: ApReader;
  redis: {
    set(key: string, value: string, ex: "EX", seconds: number, nx: "NX"): Promise<unknown>;
    set(key: string, value: string, ex: "EX", seconds: number): Promise<unknown>;
  };
  isOurs: (uri: string) => boolean;
  originals: Pick<OldPostOriginals, "originalOf">;
  /** Has the app take in one of our posts, with its counts and where it was before. */
  bring: (uri: string) => Promise<boolean>;
  /** Has a post's conversation read again from its own server, in the background. */
  readOriginal: (uri: string) => void;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

export class BroughtThreads {
  private opening = 0;

  constructor(private readonly deps: BroughtThreadsDeps) {}

  /** Someone opened this post of ours. Never throws, and nothing need wait for it. */
  async open(address: string): Promise<void> {
    const uri = httpsUrl(address);
    if (!uri || !this.deps.isOurs(uri) || this.opening >= MAX_OPEN) return;
    this.opening += 1;
    const key = `discovery:brought-threads:v1:${createHash("sha256").update(uri).digest("base64url")}`;
    let complete = false;
    let claimed = false;
    try {
      claimed = (await this.deps.redis.set(key, "1", "EX", CLAIM_SECONDS, "NX")) === "OK";
      if (claimed) complete = await this.read(uri);
    } catch (error) {
      this.deps.logger?.warn("a brought thread could not be read", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.opening -= 1;
    }
    if (claimed && !complete) await this.deps.redis.set(key, "1", "EX", RETRY_SECONDS).catch(() => undefined);
  }

  /** Whether all of it could be read. */
  private async read(uri: string): Promise<boolean> {
    const opened = await this.post(uri);
    if (!opened) return false;
    const original = await this.deps.originals.originalOf(opened);
    if (!original) return true;

    // First, so that the app knows the two are one before the answers to the original arrive.
    let complete = await this.deps.bring(uri);
    this.deps.readOriginal(original.uri);

    // Up to the first post of the thread that is here, then down through what follows it.
    const posts = new Map([[uri, opened]]);
    let top = uri;
    for (let step = 0; step < MAX_UP; step += 1) {
      const parent = addressIn(asArray(posts.get(top)!["inReplyTo"])[0]);
      if (!parent || !this.deps.isOurs(parent) || posts.has(parent)) break;
      const post = await this.post(parent);
      if (!post) {
        complete = false;
        break;
      }
      posts.set(parent, post);
      top = parent;
    }
    const seen = new Set([top]);
    for (let level = [top]; level.length > 0;) {
      const below: string[] = [];
      for (let start = 0; start < level.length; start += AT_ONCE) {
        const answers = await Promise.all(level.slice(start, start + AT_ONCE).map(async (address) => {
          const post = posts.get(address) ?? (await this.post(address));
          const replies = post && (await this.repliesOf(address, post));
          if (!replies || (address !== uri && !(await this.deps.bring(address)))) complete = false;
          return replies ?? [];
        }));
        for (const answer of answers.flat()) {
          if (seen.has(answer) || seen.size >= MAX_POSTS) continue;
          seen.add(answer);
          below.push(answer);
        }
      }
      level = below;
    }
    return complete;
  }

  private async post(uri: string): Promise<Record<string, unknown> | null> {
    const fetched = await this.deps.ap.fetch({ url: uri });
    const post = fetched.ok && sameOrigin(fetched.finalUrl, uri) ? record(fetched.body) : null;
    return post?.["id"] === uri ? post : null;
  }

  /** The answers to a post that are on a Pod here, read page by page; null when some of them can't be read. */
  private async repliesOf(uri: string, post: Record<string, unknown>): Promise<string[] | null> {
    const found: string[] = [];
    const read = new Set<string>();
    for (let part: unknown = post["replies"]; part;) {
      let page = record(part);
      // By address alone, or an embedded one that holds nothing itself.
      if (!page || ["items", "orderedItems", "first"].every((name) => page![name] === undefined)) {
        const url = addressIn(part);
        if (!url || !sameOrigin(url, uri) || read.has(url)) break;
        if (read.size >= MAX_PAGES) return null;
        read.add(url);
        const answer = await this.deps.ap.fetch({ url });
        if (!answer.ok) return read.size === 1 && (answer.status === 404 || answer.status === 410) ? [] : null;
        page = originCollection(answer, url, uri);
        if (!page) return null;
      }
      found.push(...asArray(page["orderedItems"] ?? page["items"])
        .map(addressIn)
        .filter((item): item is string => item !== null && this.deps.isOurs(item)));
      if (found.length >= MAX_POSTS) break;
      part = page["first"] ?? page["next"];
    }
    return found;
  }
}

const addressIn = (value: unknown): string | null => httpsUrl(typeof value === "string" ? value : record(value)?.["id"]);
