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
 */

import type { AtSessionContext } from "../auth/AtSessionTypes.js";
import type { PodRepoClient } from "../repo/PodRepoClient.js";
import { nextTid } from "../repo/AtRkeyService.js";
import { XrpcErrors } from "../xrpc/middleware/XrpcErrorMapper.js";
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
  ) {}

  public async createRecord(
    input: AtCreateRecordInput,
    auth: AtSessionContext,
  ): Promise<AtWriteResult> {
    if (!isUnprojectedCollection(input.collection))
      return this.inner.createRecord(input, auth);
    const collection = this.collection(input.collection);
    const rkey = input.rkey ?? nextTid();
    return this.write(
      auth,
      {
        action: "create",
        collection,
        rkey,
        value: { ...input.record, $type: input.record["$type"] ?? collection },
      },
      input,
    );
  }

  public async putRecord(
    input: AtPutRecordInput,
    auth: AtSessionContext,
  ): Promise<AtWriteResult> {
    if (!isUnprojectedCollection(input.collection))
      return this.inner.putRecord(input, auth);
    const collection = this.collection(input.collection);
    // putRecord makes the record when it isn't there: the shard's update is an upsert.
    return this.write(
      auth,
      {
        action: "update",
        collection,
        rkey: input.rkey,
        value: { ...input.record, $type: input.record["$type"] ?? collection },
        ...(input.swapRecord !== undefined
          ? { swapRecord: input.swapRecord }
          : {}),
      },
      input,
    );
  }

  public async deleteRecord(
    input: AtDeleteRecordInput,
    auth: AtSessionContext,
  ): Promise<AtDeleteResult> {
    if (!isUnprojectedCollection(input.collection))
      return this.inner.deleteRecord(input, auth);
    const collection = this.collection(input.collection);
    const result = await this.podRepo.applyWrites({
      did: auth.did,
      writes: [
        {
          action: "delete",
          collection,
          rkey: input.rkey,
          ...(input.swapRecord !== undefined
            ? { swapRecord: input.swapRecord }
            : {}),
        },
      ],
      ...(input.swapCommit ? { swapCommit: input.swapCommit } : {}),
    });
    return { commit: result.commit };
  }

  private collection(collection: string): string {
    if (!isValidCollection(collection))
      throw XrpcErrors.invalidCollection(collection);
    return collection;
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
    input: { validate?: boolean; swapCommit?: string },
  ): Promise<AtWriteResult> {
    // This server has no lexicon for these, so it cannot check a record against one, as the reference PDS answers
    // for a lexicon it lacks. Bluesky's own namespaces are let through as unchecked: the reference PDS bundles their
    // lexicons, so the Bluesky app may ask to validate them.
    if (
      input.validate === true &&
      !/^(app\.bsky|chat\.bsky|com\.atproto)\./.test(write.collection)
    ) {
      throw XrpcErrors.invalidRequest(
        `Lexicon not found for ${write.collection}; cannot validate the record`,
      );
    }
    const result = await this.podRepo.applyWrites({
      did: auth.did,
      writes: [write],
      ...(input.swapCommit ? { swapCommit: input.swapCommit } : {}),
    });
    const written = result.results[0];
    return {
      uri: written?.uri ?? `at://${auth.did}/${write.collection}/${write.rkey}`,
      cid: written?.cid ?? "",
      commit: result.commit,
      validationStatus: "unknown",
    };
  }
}
