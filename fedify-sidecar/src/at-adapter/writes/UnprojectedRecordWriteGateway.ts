/**
 * Records in collections this server does not translate, kept in the account's ATProto repo as they are.
 *
 * A PDS stores whatever records an account's apps write, in any collection, and only checks the ones whose lexicon it
 * knows (com.atproto.repo.createRecord's `validate`, answered `validationStatus: unknown` otherwise). Apps rely on
 * that: Germ publishes `com.germnetwork.declaration` so others can find how to message the account, and the Bluesky
 * app keeps who may message the account in `chat.bsky.actor.declaration`. Refusing those breaks the app's sign-up.
 *
 * So the collections this server translates (SUPPORTED_COLLECTIONS) go through the canonical write path as before,
 * with their ActivityPub side; every other well-formed NSID is written straight to the account's repo on its Pod
 * shard, with no ActivityPub copy, as the reference PDS does. The shard still checks the record: its `$type` must be
 * its collection, it must be valid ATProto data, within the size limit, with a valid record key. The commit reaches
 * relays from the shard's outbox like any other.
 *
 * A feed's record (app.bsky.feed.generator) is also checked against its lexicon, as the reference PDS does, unless
 * the app says `validate: false`.
 *
 * A story (Spark's and Flashes' formats, which the Pod's Stories write) and a comment in an ATProto community (Coves)
 * get the same content terms as a post before they are committed: their words and alt text are as public.
 */

import type { AtSessionContext } from "../auth/AtSessionTypes.js";
import type { IdentityBindingRepository } from "../../core-domain/identity/IdentityBindingRepository.js";
import type { AtBlobLifecycle } from "../blob/AtBlobLifecycle.js";
import {
  PodRepoError,
  type PodRepoClient,
  type PodRepoWrite,
} from "../repo/PodRepoClient.js";
import { nextTid } from "../repo/AtRkeyService.js";
import { XrpcError, XrpcErrors } from "../xrpc/middleware/XrpcErrorMapper.js";
import { FEED_COLLECTION, feedRecordProblem } from "./feedRecord.js";
import type { ContentTermScreen } from "../../content-terms/ContentTermScreen.js";
import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import {
  SUPPORTED_COLLECTIONS,
  type AtCreateRecordInput,
  type AtDeleteRecordInput,
  type AtDeleteResult,
  type AtPutRecordInput,
  type AtWriteGateway,
  type AtWriteResult,
} from "./AtWriteTypes.js";

/** An NSID as the atproto spec allows it: a reversed domain of two or more segments, then a name. */
const NSID_RE =
  /^[a-zA-Z](?:[a-zA-Z0-9-]{0,62}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,62}[a-zA-Z0-9])?)+\.[a-zA-Z][a-zA-Z0-9]{0,62}$/;

/** What people write for others to see, and what it is called when it is refused. */
const PUBLIC_WORDS: ReadonlyMap<string, string> = new Map([
  ["so.sprk.story.post", "story"],
  ["blue.flashes.story.post", "story"],
  ["social.coves.community.comment", "comment"],
]);

const LOCK_PREFIX = "at:unprojected:lock:";
/** A lock left by a crashed instance clears after this; a live one is renewed while it works. */
const LOCK_TTL_MS = 30_000;
/** Renewed well inside its life, so a slow shard call (30 s per attempt, retried) keeps it. */
const LOCK_RENEW_MS = 10_000;
const RENEW_LOCK = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end return 0`;
const LOCK_LOST = () =>
  new XrpcError(503, "WriteTimeout", "Lost the lock on this record; try again");

/** Whether the record's lock is still held, as its renewals find. */
interface Lease {
  lost: boolean;
}
const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 50;
const RELEASE_LOCK = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

/** Whether a record key is one the atproto spec allows (the shard checks the same). */
export function isValidRecordKey(rkey: string): boolean {
  return (
    /^[A-Za-z0-9._:~-]{1,512}$/.test(rkey) && rkey !== "." && rkey !== ".."
  );
}

/** Whether a collection is a well-formed NSID. */
export function isValidCollection(collection: string): boolean {
  return collection.length <= 317 && NSID_RE.test(collection);
}

/** Whether a collection is one this server keeps as it is, rather than translating it. */
export function isUnprojectedCollection(collection: string): boolean {
  return !SUPPORTED_COLLECTIONS.has(collection);
}

export class UnprojectedRecordWriteGateway implements AtWriteGateway {
  public constructor(
    private readonly inner: AtWriteGateway,
    private readonly podRepo: Pick<PodRepoClient, "applyWrites">,
    private readonly identityRepo: Pick<
      IdentityBindingRepository,
      "getByCanonicalAccountId"
    >,
    /** As the canonical path: blobs a record references are kept, and released when no record references them. */
    private readonly blobLifecycle?: Pick<
      AtBlobLifecycle,
      "prepareWrites" | "linkWrites" | "releaseWrites"
    >,
    /**
     * Serializes writes to one record across sidecar instances: the blob lifecycle reads and prunes a record's links
     * around the commit, so two writes to the same record at once could release each other's blobs.
     */
    private readonly locks?: Pick<Redis, "set" | "eval">,
    /** Told after an account's feed was published, changed or deleted. */
    private readonly onFeed?: (
      uri: string,
      change: "written" | "deleted",
    ) => Promise<void>,
    /** The operator's content terms: a story that matches an enforced term is refused before it is committed. */
    private readonly contentTerms?: () => Pick<
      ContentTermScreen,
      "screenLocalAtproto"
    > | null,
  ) {}

  public async createRecord(
    input: AtCreateRecordInput,
    auth: AtSessionContext,
  ): Promise<AtWriteResult> {
    if (!isUnprojectedCollection(input.collection))
      return this.inner.createRecord(input, auth);
    const collection = this.collection(input.collection);
    this.assertCanValidate(collection, input.validate);
    this.checkFeed(collection, input);
    await this.assertActive(auth);
    const rkey = input.rkey ?? nextTid();
    await this.screenWords(auth, collection, rkey, input.record);
    return this.write(
      auth,
      {
        action: "create",
        collection,
        rkey,
        value: this.value(input.record, collection),
      },
      input.swapCommit,
    );
  }

  public async putRecord(
    input: AtPutRecordInput,
    auth: AtSessionContext,
  ): Promise<AtWriteResult> {
    if (!isUnprojectedCollection(input.collection))
      return this.inner.putRecord(input, auth);
    const collection = this.collection(input.collection);
    this.assertCanValidate(collection, input.validate);
    this.checkFeed(collection, input);
    await this.assertActive(auth);
    await this.screenWords(auth, collection, input.rkey, input.record);
    const value = this.value(input.record, collection);
    // putRecord makes the record when it isn't there, as the reference PDS does; the shard's update needs one there.
    // A swapRecord naming a CID says the record must exist, so only an unconditioned put falls back to a create.
    // One lock covers both tries, so two first puts of a record don't both miss it and then collide on the create.
    return this.locked(
      `${auth.did} ${collection}/${input.rkey}`,
      async (lease) => {
        try {
          return await this.write(
            auth,
            {
              action: "update",
              collection,
              rkey: input.rkey,
              value,
              ...(input.swapRecord !== undefined
                ? { swapRecord: input.swapRecord }
                : {}),
            },
            input.swapCommit,
            lease,
          );
        } catch (error) {
          if (
            !(error instanceof PodRepoError) ||
            error.error !== "RecordNotFound" ||
            input.swapRecord !== undefined ||
            input.mustExist === true
          ) {
            throw error;
          }
          return this.write(
            auth,
            { action: "create", collection, rkey: input.rkey, value },
            input.swapCommit,
            lease,
          );
        }
      },
    );
  }

  public async deleteRecord(
    input: AtDeleteRecordInput,
    auth: AtSessionContext,
  ): Promise<AtDeleteResult> {
    if (!isUnprojectedCollection(input.collection))
      return this.inner.deleteRecord(input, auth);
    const collection = this.collection(input.collection);
    await this.assertActive(auth);
    const write: PodRepoWrite = {
      action: "delete",
      collection,
      rkey: input.rkey,
      ...(input.swapRecord !== undefined
        ? { swapRecord: input.swapRecord }
        : {}),
    };
    const result = await this.commit(auth, write, input.swapCommit);
    return { commit: result.commit };
  }

  private collection(collection: string): string {
    if (!isValidCollection(collection))
      throw XrpcErrors.invalidCollection(collection);
    return collection;
  }

  private value(
    record: Record<string, unknown>,
    collection: string,
  ): Record<string, unknown> {
    return { ...record, $type: record["$type"] ?? collection };
  }

  /** As the canonical path's policy gate: an account taken down or deactivated writes nothing, its session or not. */
  private async assertActive(auth: AtSessionContext): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(
      auth.canonicalAccountId,
    );
    if (!binding) throw XrpcErrors.forbidden("Account not found");
    if (binding.status !== "active")
      throw XrpcErrors.forbidden(
        `Account is ${binding.status} and cannot write`,
      );
  }

  /**
   * This server has no lexicon for these, so it cannot check a record against one, as the reference PDS answers for
   * a lexicon it lacks. Bluesky's own namespaces are let through as unchecked: the reference PDS bundles their
   * lexicons, so the Bluesky app may ask to validate them.
   */
  private assertCanValidate(
    collection: string,
    validate: boolean | undefined,
  ): void {
    if (
      validate === true &&
      !/^(app\.bsky|chat\.bsky|com\.atproto)\./.test(collection)
    ) {
      throw XrpcErrors.invalidRequest(
        `Lexicon not found for ${collection}; cannot validate the record`,
      );
    }
  }

  private checkFeed(
    collection: string,
    input: { record: Record<string, unknown>; validate?: boolean },
  ): void {
    if (collection !== FEED_COLLECTION || input.validate === false) return;
    const problem = feedRecordProblem(input.record);
    if (problem)
      throw XrpcErrors.invalidRequest(`Invalid ${FEED_COLLECTION} record: ${problem}`);
  }

  private async screenWords(
    auth: AtSessionContext,
    collection: string,
    rkey: string,
    record: Record<string, unknown>,
  ): Promise<void> {
    const kind = PUBLIC_WORDS.get(collection);
    if (!kind) return;
    const decision = await this.contentTerms?.()?.screenLocalAtproto(
      record,
      null,
      [],
      `at://${auth.did}/${collection}/${rkey}`,
    );
    if (decision?.appliedAction === "reject") {
      throw XrpcErrors.invalidRequest(
        `This ${kind} contains a word or hashtag this server doesn't allow`,
      );
    }
  }

  private async write(
    auth: AtSessionContext,
    write: {
      action: "create" | "update";
      collection: string;
      rkey: string;
      value: Record<string, unknown>;
      swapRecord?: string;
    },
    swapCommit: string | undefined,
    lease?: Lease,
  ): Promise<AtWriteResult> {
    const result = lease
      ? await this.commitUnlocked(auth, write, swapCommit, lease)
      : await this.commit(auth, write, swapCommit);
    const written = result.results[0];
    return {
      uri: written?.uri ?? `at://${auth.did}/${write.collection}/${write.rkey}`,
      cid: written?.cid ?? "",
      commit: result.commit,
      validationStatus: "unknown",
    };
  }

  /** One shard commit, with the blob lifecycle around it as AtProjectionWorker.commitOps does. */
  private async commit(
    auth: AtSessionContext,
    write: PodRepoWrite,
    swapCommit: string | undefined,
  ) {
    return this.locked(
      `${auth.did} ${write.collection}/${write.rkey}`,
      (lease) => this.commitUnlocked(auth, write, swapCommit, lease),
    );
  }

  /**
   * Runs `fn` holding the record's lock, renewed while it runs; refuses after a short wait rather than racing another
   * write. Should the lock be lost all the same (Redis lost the key), `lease.lost` tells `fn` to stop.
   */
  private async locked<T>(
    record: string,
    fn: (lease: Lease) => Promise<T>,
  ): Promise<T> {
    const lease: Lease = { lost: false };
    const locks = this.locks;
    if (!locks) return fn(lease);
    const key = `${LOCK_PREFIX}${record}`;
    const token = randomUUID();
    const deadline = Date.now() + LOCK_WAIT_MS;
    while ((await locks.set(key, token, "PX", LOCK_TTL_MS, "NX")) !== "OK") {
      if (Date.now() >= deadline) {
        throw new XrpcError(
          503,
          "WriteTimeout",
          "Another write to this record is in progress; try again",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
    const renew = setInterval(() => {
      void Promise.resolve(
        locks.eval(RENEW_LOCK, 1, key, token, String(LOCK_TTL_MS)),
      )
        .then((held) => {
          if (Number(held) !== 1) lease.lost = true;
        })
        .catch(() => undefined);
    }, LOCK_RENEW_MS);
    renew.unref?.();
    try {
      return await fn(lease);
    } finally {
      clearInterval(renew);
      await Promise.resolve(locks.eval(RELEASE_LOCK, 1, key, token)).catch(
        () => undefined,
      );
    }
  }

  private async commitUnlocked(
    auth: AtSessionContext,
    write: PodRepoWrite,
    swapCommit: string | undefined,
    lease: Lease,
  ) {
    const lifecycle = this.blobLifecycle;
    const plan = lifecycle
      ? await lifecycle.prepareWrites(auth.did, [
          {
            action: write.action,
            uri: `at://${auth.did}/${write.collection}/${write.rkey}`,
            collection: write.collection,
            ...(write.value ? { record: write.value } : {}),
          },
        ])
      : null;
    if (lifecycle && plan) await lifecycle.linkWrites(plan);
    if (lease.lost) throw LOCK_LOST();
    const result = await this.podRepo.applyWrites({
      did: auth.did,
      writes: [write],
      ...(swapCommit ? { swapCommit } : {}),
    });
    // Lost the lock mid-write: another write may now own the record's links, so prune none (bytes stay a while longer).
    if (lifecycle && plan && !lease.lost) {
      // The commit is saved; a failure here only keeps bytes longer than needed.
      await lifecycle.releaseWrites(plan).catch(() => undefined);
    }
    if (write.collection === FEED_COLLECTION) {
      // The feed is saved whatever happens to our own list of feeds.
      await this.onFeed?.(
        `at://${auth.did}/${write.collection}/${write.rkey}`,
        write.action === "delete" ? "deleted" : "written",
      ).catch(() => undefined);
    }
    return result;
  }
}
