/**
 * Keeps the app (Memory) told of what posts made on our Pods collected, whichever app made them or reacted to them.
 *
 * Other servers state a post's likes, boosts and replies in the post itself, and the sidecar passes those on with it. A
 * Pod lists them beside the post, so nothing told the app of a like from another app on a Pod, or from another server.
 * Here, a reaction to one of our posts (or its undoing, or a reply) has the post read from its Pod a moment later, and
 * its counts passed on. The app takes them for a post it has, and leaves others alone.
 *
 * Several reactions within DELAY_MS cost one read, a post that keeps getting them is read every GAP_MS, and at most
 * MAX_READING posts are read at once, so that nobody can keep the Pods busy with likes. Only public posts are passed on. To know which post an undone like
 * was about, the like's address (hashed) is kept with the post's for a while.
 */
import { createHash } from "node:crypto";
import { type ApReader, asArray, httpsUrl, record } from "./AccountConsent.js";
import type { OldPostOriginals } from "./OldPostOriginals.js";
import { type PodCounts, readPodCounts } from "./CountsRefresh.js";
import { reactionTarget } from "./ReactedPosts.js";

/** The Pod files a reaction with the post just after it lets us know of it. */
const DELAY_MS = 5000;
const GAP_MS = 30_000;
/** One that couldn't be read is tried once more: a like taken back would else show until the next one. */
const RETRY_MS = 60_000;
const MAX_READING = 4;
const MAX_WAITING = 1000;
const REMEMBER_SECONDS = 30 * 24 * 60 * 60;

export interface OwnPostsRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ex: "EX", seconds: number): Promise<unknown>;
}

const reactionKey = (id: string) => `discovery:own-reactions:v1:${createHash("sha256").update(id).digest("base64url")}`;

export class OwnPosts {
  private readonly waiting = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly readAt = new Map<string, number>();
  private reading = 0;

  constructor(private readonly deps: {
    ap: ApReader;
    /** For posts brought along from another server. */
    originals?: Pick<OldPostOriginals, "withOriginal">;
    redis: OwnPostsRedis;
    /** Whether an address is on a Pod here. */
    isOurs: (uri: string) => boolean;
    /** Sends a public post with its counts to the app; `onlyIfKnown`: just the counts, of a post it has; `original`: where it was before its author moved here. False when it didn't arrive. */
    pass: (post: Record<string, unknown>, counts: PodCounts, options: { onlyIfKnown: boolean; original?: string }) => Promise<boolean>;
    logger?: { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /** Looks at an activity that passes through here. Never throws, and nothing need wait for it. */
  async observe(raw: unknown): Promise<void> {
    try {
      const uri = await this.postOf(raw);
      if (uri && this.deps.isOurs(uri)) this.readSoon(uri, Math.max(DELAY_MS, (this.readAt.get(uri) ?? 0) + GAP_MS - Date.now()));
    } catch (error) {
      this.warn(error);
    }
  }

  /** Has the app take in one of our posts, with its counts; whether it was passed on. */
  async bring(uri: string): Promise<boolean> {
    return this.read(uri, false);
  }

  stop(): void {
    for (const timer of this.waiting.values()) clearTimeout(timer);
    this.waiting.clear();
  }

  /** The post whose counts an activity changes. */
  private async postOf(raw: unknown): Promise<string | null> {
    const activity = record(raw);
    const target = reactionTarget(activity);
    if (target) {
      const id = httpsUrl(activity!["id"]);
      // Other servers send the whole like when they undo it.
      if (id && this.deps.isOurs(id) && this.deps.isOurs(target)) await this.deps.redis.set(reactionKey(id), target, "EX", REMEMBER_SECONDS);
      return target;
    }
    const type = asArray(activity?.["type"])[0];
    const object = asArray(activity?.["object"])[0];
    if (type === "Undo") {
      const undone = reactionTarget(object);
      if (undone) return undone;
      const id = httpsUrl(typeof object === "string" ? object : record(object)?.["id"]);
      return id ? this.deps.redis.get(reactionKey(id)) : null;
    }
    if (type === "Create") {
      const parent = asArray(record(object)?.["inReplyTo"])[0];
      return httpsUrl(typeof parent === "string" ? parent : record(parent)?.["id"]);
    }
    return null;
  }

  private readSoon(uri: string, delay: number, again = false): void {
    if (this.waiting.has(uri) || this.waiting.size >= MAX_WAITING) return;
    const timer = setTimeout(() => {
      this.waiting.delete(uri);
      if (this.reading >= MAX_READING) return this.readSoon(uri, DELAY_MS, again);
      this.readAt.delete(uri);
      this.readAt.set(uri, Date.now());
      if (this.readAt.size > MAX_WAITING) this.readAt.delete(this.readAt.keys().next().value!);
      this.reading += 1;
      void this.read(uri, true).then((passed) => {
        this.reading -= 1;
        if (!passed && !again) this.readSoon(uri, RETRY_MS, true);
      });
    }, delay);
    timer.unref?.();
    this.waiting.set(uri, timer);
  }

  private async read(uri: string, onlyIfKnown: boolean): Promise<boolean> {
    try {
      const found = await readPodCounts(this.deps.ap, uri, this.deps.originals);
      const passed = found ? await this.deps.pass(found.post, found.counts, { onlyIfKnown, ...(found.original ? { original: found.original } : {}) }) : false;
      if (found) this.deps.logger?.info?.("own posts: counts read", { ...found.counts, passed });
      return passed;
    } catch (error) {
      this.warn(error);
      return false;
    }
  }

  private warn(error: unknown): void {
    this.deps.logger?.warn("own posts: counts could not be passed on", { error: error instanceof Error ? error.message : String(error) });
  }
}
