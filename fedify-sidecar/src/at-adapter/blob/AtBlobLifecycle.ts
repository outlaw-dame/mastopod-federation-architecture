/**
 * ATProto blob lifecycle, following the blob spec (https://atproto.com/specs/blob)
 * and the reference PDS (@atproto/pds actor-store/blob):
 *
 *   uploadBlob        -> temporary: held for this DID, not served, not listed
 *   record write      -> permanent: the record is linked; MIME type and size
 *                        must match what was stored, and the lexicon limits
 *                        for that position in the record must hold
 *   record update/del -> unlinked; when no record in this repo links the blob,
 *                        the DID's reference is dropped
 *   unreferenced temp -> dropped after a grace period (spec: several hours,
 *                        never under one hour)
 *   takedown          -> not served for that DID; the same CID cannot be
 *                        uploaded again by that DID
 *   space record      -> held for spaces: kept, never published, never served
 *                        by sync.getBlob; served only by com.atproto.space.getBlob
 *                        to readers of a space whose records reference it (the
 *                        Pod keeps which). A blob also linked from a public
 *                        record is published as usual.
 *
 * Bytes are stored once by content (see AtBlobStore). They are deleted only
 * when no DID holds the blob and the byte store says nothing else (such as an
 * ActivityPub media asset) uses them.
 */

import type { AtBlobRef, AtBlobStore, PutBlobOptions, StoredBlobMetadata } from './AtBlobStore.js';
import { rawBlobCidFromBytes, rawBlobCidFromSha256Hex, sha256HexFromRawBlobCid } from './BlobCid.js';
import { isSpooledBlob, type BlobSource } from './SpooledBlob.js';
import { checkBlobConstraints, findBlobRefs } from './AtBlobConstraints.js';

/** The Redis commands the lifecycle needs; ioredis satisfies it. */
export interface BlobLifecycleIndex {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  sadd(key: string, ...members: string[]): Promise<unknown>;
  srem(key: string, ...members: string[]): Promise<unknown>;
  smembers(key: string): Promise<string[]>;
  scard(key: string): Promise<number>;
  zadd(key: string, score: number, member: string): Promise<unknown>;
  zrem(key: string, ...members: string[]): Promise<unknown>;
  zrangebyscore(key: string, min: number | string, max: number | string, ...args: Array<string | number>): Promise<string[]>;
}

export interface BlobBytesJanitor {
  /** Delete stored bytes if nothing else (for example an ActivityPub asset) uses them. */
  deleteIfUnused(sha256: string, mimeType: string): Promise<void>;
  /**
   * Take the bytes out of public serving (CDN included) and put them back.
   * Bytes are stored once per SHA-256, so a takedown hides identical bytes
   * for every account: the judgement is about the content.
   */
  /** Make an upload's bytes public once a record references it. */
  publish?(sha256: string, mimeType: string): Promise<void>;
  quarantine?(sha256: string, mimeType: string, reason?: string): Promise<void>;
  unquarantine?(sha256: string, mimeType: string, reason?: string): Promise<void>;
}

export interface BlobRecordWrite {
  action: 'create' | 'update' | 'delete';
  /** at://did/collection/rkey */
  uri: string;
  collection: string;
  record?: unknown;
}

export type BlobAccess = 'ok' | 'not-found' | 'takendown';

/** The validated blob side of one commit (see AtBlobLifecycle.prepareWrites). */
export interface BlobCommitPlan {
  readonly did: string;
  readonly writes: readonly BlobRecordWrite[];
  readonly additions: ReadonlyArray<{ uri: string; cid: string }>;
}

export class BlobLifecycleError extends Error {
  constructor(
    message: string,
    readonly code: 'BlobNotFound' | 'InvalidMimeType' | 'InvalidSize' | 'BlobTakendown' | 'BlobTooLarge' | 'BlobMismatch'
  ) {
    super(message);
    this.name = 'BlobLifecycleError';
  }
}

export interface AtBlobLifecycleOptions {
  keyPrefix?: string;
  /** Grace period for unreferenced uploads. Spec floor is one hour. */
  temporaryTtlSeconds?: number;
  janitor?: BlobBytesJanitor;
  now?: () => number;
}

const MIN_TEMP_TTL_SECONDS = 3_600;
/** Blobs of a repository that moved here, linked side by side. */
const LINKED_AT_ONCE = 25;

export class AtBlobLifecycle {
  private readonly prefix: string;
  private readonly tempTtlMs: number;
  private readonly now: () => number;

  constructor(
    private readonly store: AtBlobStore,
    private readonly index: BlobLifecycleIndex,
    private readonly options: AtBlobLifecycleOptions = {}
  ) {
    this.prefix = options.keyPrefix ?? 'at:blob:lc';
    this.tempTtlMs = Math.max(MIN_TEMP_TTL_SECONDS, options.temporaryTtlSeconds ?? 6 * 3_600) * 1_000;
    this.now = options.now ?? Date.now;
  }

  /**
   * Stores bytes for this DID as a temporary blob and returns its ref. Used by
   * uploadBlob and by the protocol bridge before it writes the record.
   */
  async putTemporary(did: string, source: BlobSource, mimeType: string, options: PutBlobOptions = {}): Promise<AtBlobRef> {
    // Check before storing: storing taken-down bytes would publish them again.
    // A takedown hides the content for every account (bytes are stored once
    // per hash), so a takedown by any account refuses the upload.
    const cid = isSpooledBlob(source) ? rawBlobCidFromSha256Hex(source.sha256) : rawBlobCidFromBytes(source);
    if (
      (await this.isTakendown(did, cid)) ||
      (await this.index.scard(this.key('takendown-by', cid))) > 0 ||
      (await this.isAccountTakendown(did))
    ) {
      throw new BlobLifecycleError('Blob has been taken down, cannot re-upload', 'BlobTakendown');
    }
    const meta = await this.store.putBlob(did, source, mimeType, { ...options, temporary: true });
    await this.trackTemporary(meta);
    return toBlobRef(meta);
  }

  /** Records a blob the byte store already holds for this DID as temporary. */
  async trackTemporary(meta: StoredBlobMetadata): Promise<void> {
    if (await this.isPermanent(meta.did, meta.cid)) return;
    // Uploaded again while a space record holds it: it stays held, out of the sweep.
    if ((await this.index.get(this.key('state', meta.did, meta.cid))) === 'space') return;
    // A space record imported before its blob was uploaded already holds it.
    if (await this.index.get(this.key('space-pending', meta.did, meta.cid))) {
      await this.index.del(this.key('space-pending', meta.did, meta.cid));
      await this.markSpace(meta.did, meta.cid);
      return;
    }
    await this.index.set(this.key('state', meta.did, meta.cid), 'temporary');
    await this.index.sadd(this.key('holders', meta.cid), meta.did);
    await this.index.zadd(this.key('temporary'), this.now() + this.tempTtlMs, member(meta.did, meta.cid));
  }

  /**
   * Validates and applies the blob side of one commit in a single step. A
   * caller that stores the commit should use prepareWrites, linkWrites and
   * releaseWrites around its own write instead, so that no bytes are released
   * before the commit that stops using them is saved.
   */
  async applyWrites(did: string, writes: readonly BlobRecordWrite[]): Promise<void> {
    const plan = await this.prepareWrites(did, writes);
    await this.linkWrites(plan);
    await this.releaseWrites(plan);
  }

  /**
   * Validates the blob side of one commit and changes nothing. Throws if a
   * created or updated record references a blob this DID does not hold, with a
   * different MIME type or size, or outside lexicon limits.
   */
  async prepareWrites(did: string, writes: readonly BlobRecordWrite[]): Promise<BlobCommitPlan> {
    const additions: Array<{ uri: string; cid: string }> = [];
    for (const write of writes) {
      if (write.action === 'delete' || write.record === undefined) continue;
      const refs = findBlobRefs(write.collection, write.record);
      const violations = checkBlobConstraints(refs);
      if (violations.length > 0) {
        const first = violations[0]!;
        throw new BlobLifecycleError(first.message, first.reason === 'mime' ? 'InvalidMimeType' : 'InvalidSize');
      }
      for (const ref of refs) {
        const meta = await this.store.getBlobMetadata(did, ref.cid);
        if (!meta || (await this.isTakendown(did, ref.cid))) {
          throw new BlobLifecycleError(`Could not find blob: ${ref.cid}`, 'BlobNotFound');
        }
        if (meta.mimeType !== ref.mimeType) {
          throw new BlobLifecycleError(
            `Referenced Mimetype does not match stored blob. Expected: ${meta.mimeType}, Got: ${ref.mimeType}`,
            'InvalidMimeType'
          );
        }
        if (meta.size !== ref.size) {
          throw new BlobLifecycleError(
            `Referenced Size does not match stored blob. Expected: ${meta.size}, Got: ${ref.size}`,
            'InvalidSize'
          );
        }
        additions.push({ uri: write.uri, cid: ref.cid });
      }
    }
    return { did, writes: [...writes], additions };
  }

  /**
   * Before the commit is saved: links the blobs its records reference and makes
   * them permanent. Releases nothing, so if saving the commit fails the stored
   * records still have every blob they reference.
   */
  async linkWrites(plan: BlobCommitPlan): Promise<void> {
    // Publish every referenced blob before linking any, so a failure leaves
    // nothing half-linked and the record is not saved (see AtProjectionWorker).
    const janitor = this.options.janitor;
    if (janitor?.publish) {
      for (const cid of new Set(plan.additions.map((addition) => addition.cid))) {
        const sha256 = sha256HexFromRawBlobCid(cid);
        const meta = await this.store.getBlobMetadata(plan.did, cid);
        if (sha256 && meta) await janitor.publish(sha256, meta.mimeType);
      }
    }
    for (const { uri, cid } of plan.additions) {
      await this.index.sadd(this.key('records', plan.did, cid), uri);
      await this.index.sadd(this.key('recblobs', plan.did, uri), cid);
      await this.makePermanent(plan.did, cid);
    }
  }

  /**
   * After the commit is saved: unlinks blobs that updated or deleted records no
   * longer reference, and releases each one no record of this repo links.
   */
  async releaseWrites(plan: BlobCommitPlan): Promise<void> {
    for (const write of plan.writes) {
      if (write.action === 'create') continue;
      const keep = new Set(plan.additions.filter((addition) => addition.uri === write.uri).map((addition) => addition.cid));
      const linked = await this.index.smembers(this.key('recblobs', plan.did, write.uri));
      for (const cid of linked) {
        if (keep.has(cid)) continue;
        await this.index.srem(this.key('recblobs', plan.did, write.uri), cid);
        await this.index.srem(this.key('records', plan.did, cid), write.uri);
        // Blobs this commit links from another record still have that record.
        await this.dropIfUnlinked(plan.did, cid);
      }
    }
  }

  /**
   * This account's space records reference these blobs (the Pod answers which, after each space write): they are
   * kept, unpublished, until no space record of the account does. A blob not uploaded yet (an imported space repo,
   * whose blobs follow it) is held once it arrives.
   */
  async holdForSpace(did: string, cids: readonly string[]): Promise<void> {
    for (const cid of cids) {
      await this.index.sadd(this.key('space-held', did), cid);
      await this.index.set(this.key('space-ref', did, cid), '1');
      const state = await this.index.get(this.key('state', did, cid));
      if (state === 'permanent' || state === 'space') continue;
      if (state !== 'temporary' || !(await this.store.getBlobMetadata(did, cid))) {
        await this.index.set(this.key('space-pending', did, cid), '1');
        continue;
      }
      await this.markSpace(did, cid);
    }
  }

  /** Kept for spaces: out of the temporary sweep, still unpublished. */
  private async markSpace(did: string, cid: string): Promise<void> {
    await this.index.set(this.key('state', did, cid), 'space');
    await this.index.zrem(this.key('temporary'), member(did, cid));
    await this.index.sadd(this.key('holders', cid), did);
  }

  /** No space record of this account references these blobs any more; a blob no public record links is let go. */
  async releaseFromSpace(did: string, cids: readonly string[]): Promise<void> {
    for (const cid of cids) {
      await this.index.srem(this.key('space-held', did), cid);
      await this.index.del(this.key('space-pending', did, cid), this.key('space-ref', did, cid));
      if ((await this.index.get(this.key('state', did, cid))) !== 'space') continue;
      await this.release(did, cid);
    }
  }

  /** Whether com.atproto.space.getBlob may serve this blob of this account (the space check is the Pod's). */
  async spaceAccess(did: string, cid: string): Promise<BlobAccess> {
    if ((await this.isTakendown(did, cid)) || (await this.isAccountTakendown(did))) return 'takendown';
    const state = await this.index.get(this.key('state', did, cid));
    if (state !== 'space' && state !== 'permanent') return 'not-found';
    return (await this.isSpaceHeld(did, cid)) ? 'ok' : 'not-found';
  }

  /** Whether getBlob may serve this blob for this DID. Temporary blobs are not served. */
  async access(did: string, cid: string): Promise<BlobAccess> {
    if ((await this.isTakendown(did, cid)) || (await this.isAccountTakendown(did))) return 'takendown';
    return (await this.isPermanent(did, cid)) ? 'ok' : 'not-found';
  }

  /** sync.listBlobs: permanent blobs of a repo, in CID order, with a cursor. */
  async listBlobs(did: string, options: { cursor?: string; limit?: number } = {}): Promise<{ cids: string[]; cursor?: string }> {
    const limit = Math.min(1_000, Math.max(1, options.limit ?? 500));
    const all = (await this.index.smembers(this.key('permanent', did))).sort();
    const start = options.cursor ? all.findIndex((cid) => cid > options.cursor!) : 0;
    const page = start < 0 ? [] : all.slice(start, start + limit);
    return { cids: page, ...(page.length === limit ? { cursor: page[page.length - 1] } : {}) };
  }

  /** The accounts that hold a blob: as an upload not used yet, in a record, or in a space. */
  async holders(cid: string): Promise<string[]> {
    return this.index.smembers(this.key('holders', cid));
  }

  /** repo.listMissingBlobs: blobs records link that this DID does not hold (after an import). */
  async listMissingBlobs(did: string, options: { cursor?: string; limit?: number } = {}): Promise<{ blobs: Array<{ cid: string; recordUri: string }>; cursor?: string }> {
    const limit = Math.min(1_000, Math.max(1, options.limit ?? 500));
    const linked = (await this.index.smembers(this.key('linked', did))).sort();
    const missing: Array<{ cid: string; recordUri: string }> = [];
    for (const cid of linked) {
      if (options.cursor && cid <= options.cursor) continue;
      if (await this.store.getBlobMetadata(did, cid)) continue;
      const records = await this.index.smembers(this.key('records', did, cid));
      if (records[0]) missing.push({ cid, recordUri: records.sort()[0]! });
      if (missing.length === limit) break;
    }
    return { blobs: missing, ...(missing.length === limit ? { cursor: missing[missing.length - 1]!.cid } : {}) };
  }

  /**
   * The blobs that the records of a repository taken in from another server name (an account that moves here). Its
   * records did not pass prepareWrites and linkWrites, so they are linked here. Answers the blobs still to be fetched
   * (putImported), which listMissingBlobs names too. Repeating it changes nothing.
   *
   * With `live` the account is active here, and its own writes keep the links: nothing is linked any more, since a
   * record named here may have been deleted meanwhile. Blobs that no record links any more are then not missing.
   */
  async linkImported(
    did: string,
    blobs: ReadonlyArray<{ cid: string; recordUris: readonly string[] }>,
    { live = false }: { live?: boolean } = {}
  ): Promise<string[]> {
    const missing = new Set<string>();
    const link = async ({ cid, recordUris }: (typeof blobs)[number]): Promise<void> => {
      if (recordUris.length === 0) return;
      if (live) {
        if ((await this.index.scard(this.key('records', did, cid))) === 0) return;
      } else {
        await Promise.all([
          this.index.sadd(this.key('records', did, cid), ...recordUris),
          ...recordUris.map((uri) => this.index.sadd(this.key('recblobs', did, uri), cid)),
          this.index.sadd(this.key('linked', did), cid),
        ]);
      }
      const meta = await this.store.getBlobMetadata(did, cid);
      if (meta) await this.keepImported(did, meta);
      else missing.add(cid);
    };
    // Side by side: a large account names tens of thousands, and each takes several trips to the index.
    for (let start = 0; start < blobs.length; start += LINKED_AT_ONCE) {
      await Promise.all(blobs.slice(start, start + LINKED_AT_ONCE).map(link));
    }
    return blobs.map(({ cid }) => cid).filter((cid) => missing.has(cid));
  }

  /** The bytes of a blob that linkImported named, exactly as the old server had them. */
  async putImported(did: string, cid: string, source: BlobSource, mimeType: string): Promise<void> {
    const actual = isSpooledBlob(source) ? rawBlobCidFromSha256Hex(source.sha256) : rawBlobCidFromBytes(source);
    if (actual !== cid) throw new BlobLifecycleError('The bytes are not those of the blob', 'BlobMismatch');
    if ((await this.index.scard(this.key('records', did, cid))) === 0) {
      throw new BlobLifecycleError(`No record names blob ${cid}`, 'BlobNotFound');
    }
    await this.putTemporary(did, source, mimeType);
    const meta = await this.store.getBlobMetadata(did, cid);
    if (!meta) throw new Error(`Blob ${cid} was not stored`);
    await this.keepImported(did, meta);
  }

  private async keepImported(did: string, meta: StoredBlobMetadata): Promise<void> {
    if (await this.isPermanent(did, meta.cid)) return;
    const sha256 = sha256HexFromRawBlobCid(meta.cid);
    if (sha256) await this.options.janitor?.publish?.(sha256, meta.mimeType);
    await this.makePermanent(did, meta.cid);
  }

  /** Applies or lifts a takedown of one blob for one DID. */
  async setTakedown(did: string, cid: string, takedownRef: string | null): Promise<void> {
    const sha256 = sha256HexFromRawBlobCid(cid);
    const meta = await this.store.getBlobMetadata(did, cid);
    const janitor = this.options.janitor;
    if (takedownRef) {
      await this.index.set(this.key('takedown', did, cid), takedownRef);
      await this.index.sadd(this.key('takendown-by', cid), did);
      if (sha256 && meta && janitor?.quarantine) await janitor.quarantine(sha256, meta.mimeType);
      return;
    }
    await this.index.del(this.key('takedown', did, cid));
    await this.index.srem(this.key('takendown-by', cid), did);
    // Restore public serving only when no other takedown covers the same bytes.
    if ((await this.index.scard(this.key('takendown-by', cid))) > 0) return;
    if (sha256 && meta && janitor?.unquarantine) await janitor.unquarantine(sha256, meta.mimeType);
  }

  /**
   * Applies or lifts an account takedown for its blobs: no link is made to
   * them (access() answers 'takendown') and their public copies are pulled
   * from the bucket and CDN, under a hold of their own so a blob takedown of
   * the same bytes stays in force when the account comes back.
   */
  async setAccountTakedown(did: string, applied: boolean): Promise<void> {
    const flag = this.key('account-takedown', did);
    if (applied) await this.index.set(flag, '1');
    const janitor = this.options.janitor;
    const reason = `account:${did}`;
    for (const cid of await this.index.smembers(this.key('permanent', did))) {
      const sha256 = sha256HexFromRawBlobCid(cid);
      const meta = await this.store.getBlobMetadata(did, cid);
      if (!sha256 || !meta) continue;
      if (applied && janitor?.quarantine) await janitor.quarantine(sha256, meta.mimeType, reason);
      if (!applied && janitor?.unquarantine) await janitor.unquarantine(sha256, meta.mimeType, reason);
    }
    if (!applied) await this.index.del(flag);
  }

  /** Drops every blob reference of a deleted account. */
  async dropAccount(did: string): Promise<void> {
    const spaceHeld = await this.index.smembers(this.key('space-held', did));
    const cids = new Set([
      ...(await this.index.smembers(this.key('permanent', did))),
      ...(await this.index.smembers(this.key('linked', did))),
      ...spaceHeld,
    ]);
    for (const cid of spaceHeld) {
      await this.index.del(this.key('space-pending', did, cid), this.key('space-ref', did, cid));
    }
    for (const cid of cids) {
      const records = await this.index.smembers(this.key('records', did, cid));
      for (const uri of records) await this.index.del(this.key('recblobs', did, uri));
      await this.index.del(this.key('records', did, cid));
      await this.release(did, cid);
    }
    await this.index.del(this.key('permanent', did), this.key('linked', did), this.key('space-held', did));
  }

  /** Releases temporary blobs whose grace period has passed. Returns how many were released. */
  async sweepExpiredTemporary(limit = 500): Promise<number> {
    const due = await this.index.zrangebyscore(this.key('temporary'), '-inf', this.now(), 'LIMIT', 0, limit);
    let released = 0;
    for (const entry of due) {
      await this.index.zrem(this.key('temporary'), entry);
      const [did, cid] = splitMember(entry);
      if (!did || !cid) continue;
      if ((await this.index.get(this.key('state', did, cid))) !== 'temporary') continue;
      await this.release(did, cid);
      released += 1;
    }
    return released;
  }

  private async makePermanent(did: string, cid: string): Promise<void> {
    await this.index.set(this.key('state', did, cid), 'permanent');
    await this.index.zrem(this.key('temporary'), member(did, cid));
    await this.index.sadd(this.key('permanent', did), cid);
    await this.index.sadd(this.key('linked', did), cid);
    await this.index.sadd(this.key('holders', cid), did);
  }

  private async dropIfUnlinked(did: string, cid: string): Promise<void> {
    if ((await this.index.scard(this.key('records', did, cid))) > 0) return;
    await this.index.srem(this.key('linked', did), cid);
    if (await this.isSpaceHeld(did, cid)) {
      // Its public copy stays (it was public), but sync.getBlob no longer serves it: only its spaces do.
      await this.index.set(this.key('state', did, cid), 'space');
      await this.index.srem(this.key('permanent', did), cid);
      return;
    }
    await this.release(did, cid);
  }

  /** Removes this DID's hold on a blob and deletes the bytes if nobody else holds them. */
  private async release(did: string, cid: string): Promise<void> {
    const meta = await this.store.getBlobMetadata(did, cid);
    await this.index.del(this.key('state', did, cid));
    await this.index.srem(this.key('permanent', did), cid);
    await this.index.srem(this.key('holders', cid), did);
    await this.store.forget?.(did, cid);
    if ((await this.index.scard(this.key('holders', cid))) > 0) return;
    const sha256 = sha256HexFromRawBlobCid(cid);
    if (sha256 && meta && this.options.janitor) {
      await this.options.janitor.deleteIfUnused(sha256, meta.mimeType);
    }
  }

  private async isSpaceHeld(did: string, cid: string): Promise<boolean> {
    return (await this.index.get(this.key('space-ref', did, cid))) !== null;
  }

  private async isPermanent(did: string, cid: string): Promise<boolean> {
    return (await this.index.get(this.key('state', did, cid))) === 'permanent';
  }

  private async isAccountTakendown(did: string): Promise<boolean> {
    return (await this.index.get(this.key('account-takedown', did))) !== null;
  }

  private async isTakendown(did: string, cid: string): Promise<boolean> {
    return (await this.index.get(this.key('takedown', did, cid))) !== null;
  }

  private key(...parts: string[]): string {
    return [this.prefix, ...parts].join(':');
  }
}

function member(did: string, cid: string): string {
  return `${did}|${cid}`;
}

function splitMember(entry: string): [string | undefined, string | undefined] {
  const index = entry.lastIndexOf('|');
  return index < 0 ? [undefined, undefined] : [entry.slice(0, index), entry.slice(index + 1)];
}

export function toBlobRef(meta: StoredBlobMetadata): AtBlobRef {
  return { $type: 'blob', ref: { $link: meta.cid }, mimeType: meta.mimeType, size: meta.size };
}

/** In-memory index for tests and single-process development. */
export class MemoryBlobLifecycleIndex implements BlobLifecycleIndex {
  private readonly strings = new Map<string, string>();
  private readonly sets = new Map<string, Set<string>>();
  private readonly zsets = new Map<string, Map<string, number>>();

  async get(key: string) { return this.strings.get(key) ?? null; }
  async set(key: string, value: string) { this.strings.set(key, value); return 'OK'; }
  async del(...keys: string[]) {
    for (const key of keys) { this.strings.delete(key); this.sets.delete(key); this.zsets.delete(key); }
    return keys.length;
  }
  async sadd(key: string, ...members: string[]) {
    const set = this.sets.get(key) ?? new Set<string>();
    members.forEach((value) => set.add(value));
    this.sets.set(key, set);
    return members.length;
  }
  async srem(key: string, ...members: string[]) {
    const set = this.sets.get(key);
    members.forEach((value) => set?.delete(value));
    if (set && set.size === 0) this.sets.delete(key);
    return members.length;
  }
  async smembers(key: string) { return [...(this.sets.get(key) ?? [])]; }
  async scard(key: string) { return this.sets.get(key)?.size ?? 0; }
  async zadd(key: string, score: number, value: string) {
    const zset = this.zsets.get(key) ?? new Map<string, number>();
    zset.set(value, score);
    this.zsets.set(key, zset);
    return 1;
  }
  async zrem(key: string, ...members: string[]) {
    const zset = this.zsets.get(key);
    members.forEach((value) => zset?.delete(value));
    return members.length;
  }
  async zrangebyscore(key: string, min: number | string, max: number | string, ...args: Array<string | number>) {
    const lower = min === '-inf' ? -Infinity : Number(min);
    const upper = max === '+inf' ? Infinity : Number(max);
    const limitIndex = args.indexOf('LIMIT');
    const offset = limitIndex >= 0 ? Number(args[limitIndex + 1]) : 0;
    const count = limitIndex >= 0 ? Number(args[limitIndex + 2]) : Infinity;
    return [...(this.zsets.get(key) ?? new Map<string, number>()).entries()]
      .filter(([, score]) => score >= lower && score <= upper)
      .sort((a, b) => a[1] - b[1])
      .map(([value]) => value)
      .slice(offset, offset + count);
  }
}
