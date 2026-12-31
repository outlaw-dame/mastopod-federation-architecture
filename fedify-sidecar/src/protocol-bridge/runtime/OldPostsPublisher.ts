/**
 * Puts the posts that an account brought along when it moved here on its fediverse profile too.
 *
 * The move takes in the account's ATProto repository as it is and announces nothing. When it is finished, this goes
 * through the posts in it, oldest first and one at a time, and hands each to the account's Pod marked `quiet`: the Pod
 * stores it under the day it was written, and neither delivers it nor notifies anyone. The account's profile (name,
 * bio, pictures) goes first, as a normal profile change. Likes and reposts are not repeated. Pictures that reach this
 * server only after the move (`mediaArrived`) are sent to the profile once more: other servers found none before.
 *
 * Where it stands is kept in Redis after every post, so that a restart goes on from there. A post is never added twice:
 * the Pod answers a repeat with the first answer, and a post with a PostLink is passed over. What the account writes
 * after the move goes the normal way (OwnPostPublisher), so posts dated after it are left to that.
 *
 * On when own accounts' ATProto posts are published at all. OLD_POSTS_TO_FEDIVERSE=false turns it off; what waits then
 * goes on once it is back on.
 */
import { randomUUID } from "node:crypto";
import type { AtCommitV1 } from "../../at-adapter/events/AtRepoEvents.js";
import type { PodRepoClient } from "../../at-adapter/repo/PodRepoClient.js";
import { ProtocolBridgeAdapterError } from "../adapters/ProtocolBridgeAdapterError.js";
import type { OwnActionPublisher } from "./OwnActionPublisher.js";
import { OwnPostPublisher, type OwnPostPublisherDeps } from "./OwnPostPublisher.js";

const POST = "app.bsky.feed.post";
const PROFILE = "app.bsky.actor.profile";
const PAGE = 50;
const LOCK_MS = 5 * 60_000;
/** How often a failure is tried again at once. */
const ATTEMPTS = 3;
const TID = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;
const TID_ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";

export interface OldPostsState {
  canonicalAccountId: string;
  movedAt: string;
  profileDone: boolean;
  /** The record key of the last post that was dealt with. */
  cursor: string | null;
  added: number;
  /** Left out: the Pod refused them, or they can't be put into words for the fediverse. */
  failed: number;
}

interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  set(key: string, value: string, mode: "NX"): Promise<unknown>;
  set(key: string, value: string, mode: "PX", ms: number): Promise<unknown>;
  set(key: string, value: string, mode: "PX", ms: number, condition: "NX"): Promise<unknown>;
  del(key: string): Promise<unknown>;
  sadd(key: string, ...members: string[]): Promise<unknown>;
  srem(key: string, ...members: string[]): Promise<unknown>;
  smembers(key: string): Promise<string[]>;
}

export interface OldPostsPublisherDeps {
  redis: RedisLike;
  repo: Pick<PodRepoClient, "listRecords" | "getRepoStatus">;
  /** What OwnPostPublisher works with; this marks what it hands over as quiet. */
  publishing: OwnPostPublisherDeps;
  profile?: Pick<OwnActionPublisher, "publish" | "publishPictures">;
  didOf(canonicalAccountId: string): Promise<string | null>;
  logger: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
  /** Between two posts, so that the Pod's other work goes first. */
  pauseMs?: number;
  retryMs?: number;
  /** How often to look for accounts that wait. */
  everyMs?: number;
  now?: () => number;
  prefix?: string;
}

export class OldPostsPublisher {
  private readonly posts: Pick<OwnPostPublisher, "publish">;
  private readonly token = randomUUID();
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private added = 0;

  constructor(private readonly deps: OldPostsPublisherDeps) {
    const { pod } = deps.publishing;
    this.posts = new OwnPostPublisher({
      ...deps.publishing,
      pod: {
        deliver: async (event) => {
          const receipt = await pod.deliver({ ...event, bridge: { ...event.bridge, quiet: true } });
          this.added += 1;
          return receipt;
        },
      },
    });
  }

  /** The account has moved here: its old posts are next. May be said again, also when pictures came later. */
  async add(canonicalAccountId: string, { mediaArrived = false }: { mediaArrived?: boolean } = {}): Promise<void> {
    const did = await this.deps.didOf(canonicalAccountId);
    if (!did) throw new Error("The account that moved here has no identity binding yet");
    const state: OldPostsState = {
      canonicalAccountId,
      movedAt: new Date(this.now()).toISOString(),
      profileDone: false,
      cursor: null,
      added: 0,
      failed: 0,
    };
    // Kept when it is done too, so that hearing of the move again starts nothing over.
    const first = (await this.deps.redis.set(this.key(did), JSON.stringify(state), "NX")) === "OK";
    if (!first && !mediaArrived) return;
    if (!first) await this.deps.redis.set(this.key(`${did}:pictures`), new Date(this.now()).toISOString());
    await this.deps.redis.sadd(this.key("waiting"), did);
    this.schedule(0);
  }

  start(): void {
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.running = (this.running ?? Promise.resolve())
        .then(() => this.run())
        .catch((error: unknown) => this.deps.logger.warn("Old posts could not be looked at", { error: message(error) }))
        .finally(() => {
          if (!this.timer) this.schedule(this.deps.everyMs ?? 60_000);
        });
    }, ms);
    this.timer.unref();
  }

  /** Goes through the accounts that wait. Public for tests. */
  async run(): Promise<void> {
    for (const did of await this.deps.redis.smembers(this.key("waiting"))) {
      if (this.stopped || !(await this.holdLock(true))) return;
      try {
        await this.account(did);
      } catch (error) {
        this.deps.logger.warn("An account's old posts wait for their next turn", { did, error: message(error) });
      } finally {
        await this.releaseLock();
      }
    }
  }

  private async account(did: string): Promise<void> {
    const raw = await this.deps.redis.get(this.key(did));
    const status = raw ? await this.deps.repo.getRepoStatus(did).catch(goneIsNull) : null;
    if (!raw || !status) {
      await this.deps.redis.srem(this.key("waiting"), did);
      await this.deps.redis.del(this.key(`${did}:pictures`));
      return;
    }
    // Turned off by the person for now: the posts wait with it.
    if (!status.active) return;
    const state = JSON.parse(raw) as OldPostsState;

    if (!state.profileDone) {
      await this.withProfile(state, did, (profile, op) => profile.publish(this.commitOf(did, state, op), op));
      state.profileDone = true;
      await this.save(did, state);
    }
    const arrived = await this.deps.redis.get(this.key(`${did}:pictures`));
    if (arrived) {
      await this.withProfile(state, did, (profile, op) =>
        profile.publishPictures({ ...this.commitOf(did, state, op), rev: `pictures-${arrived}`, emittedAt: arrived }, op),
      );
      await this.deps.redis.del(this.key(`${did}:pictures`));
    }

    for (;;) {
      const page = await this.deps.repo.listRecords({
        did,
        collection: POST,
        limit: PAGE,
        reverse: true,
        ...(state.cursor ? { cursor: state.cursor } : {}),
      });
      for (const record of page.records) {
        if (this.stopped) return;
        if (!(await this.holdLock(false))) return;
        const op = this.opOf(record);
        if (!writtenAfter(op.rkey, record.value, state.movedAt)) {
          this.added = 0;
          await this.dealWith(state, did, record.uri, () => this.posts.publish(this.commitOf(did, state, op), op));
          state.added += this.added;
          if (this.added > 0) await pause(this.deps.pauseMs ?? 250);
        }
        state.cursor = op.rkey;
        await this.save(did, state);
      }
      if (!page.cursor) break;
    }
    await this.deps.redis.srem(this.key("waiting"), did);
    // Said while the posts were being added: the next turn sees to it.
    if (await this.deps.redis.get(this.key(`${did}:pictures`))) await this.deps.redis.sadd(this.key("waiting"), did);
    this.deps.logger.info("An account's old posts are on its fediverse profile", {
      did,
      added: state.added,
      failed: state.failed,
    });
  }

  private async withProfile(
    state: OldPostsState,
    did: string,
    send: (publisher: NonNullable<OldPostsPublisherDeps["profile"]>, op: AtCommitV1["ops"][number]) => Promise<void>,
  ): Promise<void> {
    const { profile } = this.deps;
    const { records } = await this.deps.repo.listRecords({ did, collection: PROFILE, limit: 1 });
    const record = records[0];
    if (!record || !profile) return;
    await this.dealWith(state, did, record.uri, () => send(profile, this.opOf(record)));
  }

  /** One record. When the Pod can't take it now, the account waits; any other failure is the post's own: it is left out. */
  private async dealWith(state: OldPostsState, did: string, uri: string, publish: () => Promise<void>): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await publish();
        return;
      } catch (error) {
        const wait = error instanceof ProtocolBridgeAdapterError
          ? error.transient
          // Network errors carry a code (ECONNREFUSED, UND_ERR_HEADERS_TIMEOUT).
          : typeof (error as { code?: unknown } | null)?.code === "string";
        if (!wait) {
          state.failed += 1;
          this.deps.logger.warn("An old post was left out", { did, uri, error: message(error) });
          return;
        }
        if (attempt >= ATTEMPTS || this.stopped) throw error;
        await pause((this.deps.retryMs ?? 5_000) * attempt);
      }
    }
  }

  private opOf(record: { uri: string; cid: string; value: Record<string, unknown> }): AtCommitV1["ops"][number] {
    const [collection = "", rkey = ""] = record.uri.split("/").slice(3);
    return {
      action: "create",
      collection,
      rkey,
      uri: record.uri,
      cid: record.cid,
      canonicalRefId: record.uri,
      record: record.value,
    } as AtCommitV1["ops"][number];
  }

  /** The same for every try, so that the Pod knows a repeat. */
  private commitOf(did: string, state: OldPostsState, op: AtCommitV1["ops"][number]): AtCommitV1 {
    return {
      did,
      canonicalAccountId: state.canonicalAccountId,
      rev: "moved-in",
      commitCid: op.cid ?? "",
      prevCommitCid: null,
      repoVersion: 3,
      emittedAt: state.movedAt,
      ops: [op],
    };
  }

  private save(did: string, state: OldPostsState): Promise<unknown> {
    return this.deps.redis.set(this.key(did), JSON.stringify(state));
  }

  /** One account at a time, on one instance. False when another instance is at it. */
  private async holdLock(take: boolean): Promise<boolean> {
    const key = this.key("lock");
    if (take) return (await this.deps.redis.set(key, this.token, "PX", LOCK_MS, "NX")) === "OK";
    if ((await this.deps.redis.get(key)) !== this.token) return false;
    await this.deps.redis.set(key, this.token, "PX", LOCK_MS);
    return true;
  }

  private async releaseLock(): Promise<void> {
    const key = this.key("lock");
    if ((await this.deps.redis.get(key)) === this.token) await this.deps.redis.del(key);
  }

  private key(name: string): string {
    return `${this.deps.prefix ?? "protocol-bridge:old-posts"}:${name}`;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

/** Written here, after the move: by the time in the record key, or for another kind of key by the post's own date. */
function writtenAfter(rkey: string, record: Record<string, unknown>, movedAt: string): boolean {
  const moved = Date.parse(movedAt);
  if (TID.test(rkey)) {
    let value = 0n;
    for (const char of rkey) value = value * 32n + BigInt(TID_ALPHABET.indexOf(char));
    return Number(value >> 10n) / 1_000 > moved;
  }
  return Date.parse(String(record["createdAt"])) > moved;
}

const goneIsNull = (error: unknown): null => {
  if ((error as { status?: unknown } | null)?.status === 404) return null;
  throw error;
};
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
