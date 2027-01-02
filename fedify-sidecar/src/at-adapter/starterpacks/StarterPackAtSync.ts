/**
 * A curator's starter pack, written in its ATProto form to the curator's own ATProto repository.
 *
 * The pack lives in the curator's Pod on the ActivityPods provider; the Pod calls this (PUT
 * /internal/starter-packs/atproto) whenever the pack changes, and this keeps three Bluesky-compatible record kinds in
 * the curator's repo in step with it:
 *  - one `app.bsky.graph.list` (purpose `app.bsky.graph.defs#referencelist`) with the pack's name and description;
 *  - one `app.bsky.graph.listitem` per member with an ATProto account (subject: the member's DID);
 *  - one `app.bsky.graph.starterpack` naming that list and up to three feed generators.
 * All three use TID record keys.
 *
 * Members arrive already consent- and block-checked by the Pod. A member is listed by DID: a DID as given, an account
 * on this provider by its binding's DID, a remote ActivityPub actor only by the ATProto account Bridgy Fed keeps for
 * it (BridgedActorDidResolver, verified both ways). A member with none of these is left out of the ATProto form
 * (`leftOut`); a DID is never guessed.
 *
 * Writes go straight to the repository through AtRepoCommitService (one commit per ≤ 200 writes, the shard's limit),
 * list first, then items, then the starterpack record, so the pack never names a list that does not exist; removal
 * runs the other way round. Per-pack state is kept in Redis (`at:starterpack:v1:<sha256(packUri)>`): the record keys,
 * the members' item keys and a hash of the last synced content, so a re-sync of an unchanged pack is one Redis read
 * and no commit. Before each commit the planned writes are saved with the state (`pending`); a sync that finds a
 * pending commit replays it with the same idempotency key first, so a commit whose answer was lost is never made
 * twice. A per-pack Redis lock keeps two syncs of one pack from interleaving; it is renewed while a sync runs, and a
 * sync that loses it stops before its next write.
 *
 * The starterpack record's key is derived from the pack's URI (packRkeyFor), so it belongs to that pack alone. If the
 * state is lost, a publish reads the record at that key and, if it names a list in the same repo, adopts the list and
 * its items, so no second pack appears; the item scan is bounded (see ADOPT_* below), and items past the bound may be
 * listed twice.
 *
 * The pack's avatar goes on the list record (the starterpack record has no avatar of its own), made into a PNG or
 * JPEG blob of at most 1,000,000 bytes in the curator's repo (StarterPackAvatarResolver).
 *
 * The same machinery keeps an owner's moderation lists (at-adapter/moderationlists) in their repo: a profile
 * (AtListSyncProfile) says what differs. A moderation list is the list record (purpose `app.bsky.graph.defs#modlist`)
 * and its items alone, with no starterpack record; its list record's key is derived from the Pod list's URI, so that
 * is where a lost state is found again. Each kind keeps its own Redis state, locks and idempotency keys. Without a
 * profile this is the starter pack sync, unchanged.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import type { IdentityBindingRepository } from '../../core-domain/identity/IdentityBindingRepository.js';
import type { AtRepoBridgeMetadata, AtRepoOpV1, AtStarterPackCollection } from '../events/AtRepoEvents.js';
import type { AtBlobLifecycle } from '../blob/AtBlobLifecycle.js';
import type { AtRepoCommitWriter } from '../repo/AtRepoCommitService.js';
import { nextTid, tidFromHash } from '../repo/AtRkeyService.js';
import { isRepoDid, PodRepoError, type PodRepoClient } from '../repo/PodRepoClient.js';
import type { BridgedActorDidResult } from './BridgedActorDidResolver.js';
import { descriptionFacets } from './descriptionFacets.js';

export const LIST_COLLECTION = 'app.bsky.graph.list' as const;
export const LISTITEM_COLLECTION = 'app.bsky.graph.listitem' as const;
export const STARTERPACK_COLLECTION = 'app.bsky.graph.starterpack' as const;
const REFERENCE_LIST_PURPOSE = 'app.bsky.graph.defs#referencelist';

/** The shard takes at most 200 writes per applyWrites. */
export const MAX_WRITES_PER_COMMIT = 200;
export const MAX_MEMBERS = 150;
export const MAX_FEEDS = 3;
const MAX_NAME_INPUT_CHARS = 1_000;
const MAX_DESCRIPTION_INPUT_CHARS = 10_000;
const MAX_URI_CHARS = 2_048;

const STATE_PREFIX = 'at:starterpack:v1:';
const LOCK_PREFIX = 'at:starterpack:v1:lock:';
/** Which pack a list was written for, so that a member who asks Bluesky to leave the list leaves the pack. */
const PACK_OF_LIST_PREFIX = 'at:starterpack:v1:of-list:';
const ADOPT_ITEM_PAGES = 50;
const PAGE_SIZE = 100;

/**
 * What sets one kind of synced list apart. The list, its items, the state, the lock, the pending-commit replay and the
 * content hash are the same for every kind.
 */
export interface AtListSyncProfile {
  /** Prefix of the idempotency keys and the canonical intent of each commit: `starterpack`, `modlist`. */
  kind: string;
  /** In messages: "starter pack", "moderation list". */
  label: string;
  /** In messages: who keeps the list ("curator", "owner"). */
  ownerLabel: string;
  /** The list record's purpose. */
  purpose: string;
  /** Redis key prefixes of the state and of the lock (distinct per kind). */
  statePrefix: string;
  lockPrefix: string;
  /**
   * Whether an `app.bsky.graph.starterpack` record names the list (written last, removed first). Its key is derived
   * from the source URI (packRkeyFor), and a lost state is found again through it.
   */
  starterPackRecord: boolean;
  /**
   * The list record's key for a source URI, for a kind with no starterpack record: derived, so a lost state is found
   * again at it. Without one the list gets a fresh TID.
   */
  listRkeyFor?: (sourceUri: string) => string;
}

export const STARTER_PACK_PROFILE: AtListSyncProfile = {
  kind: 'starterpack',
  label: 'starter pack',
  ownerLabel: 'curator',
  purpose: REFERENCE_LIST_PURPOSE,
  statePrefix: STATE_PREFIX,
  lockPrefix: LOCK_PREFIX,
  starterPackRecord: true,
};

const FEED_URI_RE = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253}))\/app\.bsky\.feed\.generator\/([A-Za-z0-9._~:-]{1,512})$/;

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

export interface StarterPackPublishRequest {
  curatorWebId: string;
  packUri: string;
  deleted: false;
  name: string;
  description?: string;
  members: string[];
  feeds: string[];
  createdAt: string;
  /** The pack's avatar: an image in the curator's own Pod, set as the list record's `avatar` on ATProto. */
  avatar?: string;
}

export interface StarterPackRemoveRequest {
  curatorWebId: string;
  packUri: string;
  deleted: true;
}

export type StarterPackSyncRequest = StarterPackPublishRequest | StarterPackRemoveRequest;

/** What names a pack: its URI and its curator. */
type PackRef = Pick<StarterPackPublishRequest, 'curatorWebId' | 'packUri'>;

export interface StarterPackSyncResult {
  state: 'published' | 'removed' | 'skipped';
  reason?: string;
  listUri?: string;
  starterPackUri?: string;
  included?: number;
  leftOut?: number;
}

/** Malformed request (400). */
export class StarterPackInputError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'StarterPackInputError';
  }
}

/** The curator's repository is managed here but cannot take writes right now (503; the state is kept). */
export class StarterPackRepoUnwritableError extends Error {
  public constructor() {
    super('the curator\'s ATProto repository cannot take writes right now');
    this.name = 'StarterPackRepoUnwritableError';
  }
}

/** Another sync of the same pack holds its lock, or this sync lost it partway (503, retryable). */
export class StarterPackSyncBusyError extends Error {
  public constructor(message = 'Another sync of this starter pack is running') {
    super(message);
    this.name = 'StarterPackSyncBusyError';
  }
}

const httpsUrl = z.string().max(MAX_URI_CHARS).refine(isHttpsUrl, 'must be an https URL');
const publishSchema = z.object({
  curatorWebId: httpsUrl,
  packUri: httpsUrl,
  deleted: z.literal(false),
  name: z.string().max(MAX_NAME_INPUT_CHARS),
  description: z.string().max(MAX_DESCRIPTION_INPUT_CHARS).optional(),
  members: z.array(z.string().max(MAX_URI_CHARS)).max(MAX_MEMBERS),
  feeds: z.array(z.string().max(MAX_URI_CHARS)).max(MAX_FEEDS).optional(),
  createdAt: z.string().max(64),
  avatar: httpsUrl.optional(),
}).strict();
const removeSchema = z.object({
  curatorWebId: httpsUrl,
  packUri: httpsUrl,
  deleted: z.literal(true),
}).strict();

/** Strict parse of the Pod's request; throws StarterPackInputError. */
export function parseStarterPackSyncRequest(body: unknown): StarterPackSyncRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new StarterPackInputError('body must be a JSON object');
  const deleted = (body as Record<string, unknown>)['deleted'];
  if (deleted === true) {
    const parsed = removeSchema.safeParse(body);
    if (!parsed.success) throw new StarterPackInputError(describeZodError(parsed.error));
    checkSameOrigin(parsed.data.curatorWebId, parsed.data.packUri);
    return { curatorWebId: parsed.data.curatorWebId, packUri: parsed.data.packUri, deleted: true };
  }
  if (deleted !== false) throw new StarterPackInputError('deleted must be true or false');
  const parsed = publishSchema.safeParse(body);
  if (!parsed.success) throw new StarterPackInputError(describeZodError(parsed.error));
  const data = parsed.data;
  checkSameOrigin(data.curatorWebId, data.packUri);
  // The avatar is an image in the curator's own Pod: never a URL elsewhere for the Pod to fetch on our behalf.
  if (data.avatar && new URL(data.avatar).origin !== new URL(data.curatorWebId).origin) {
    throw new StarterPackInputError('avatar must be an image in the curator\'s own Pod');
  }

  const name = data.name.trim();
  if (!name) throw new StarterPackInputError('name must not be empty');
  const description = data.description?.trim() || undefined;
  const createdMs = Date.parse(data.createdAt);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(data.createdAt) || !Number.isFinite(createdMs)) {
    throw new StarterPackInputError('createdAt must be an ISO 8601 date-time');
  }

  const members = parseListMembers(data.members);

  // Feeds of the wrong shape are dropped (the pack still syncs); duplicates once.
  const feeds = [...new Set((data.feeds ?? []).map((feed) => feed.trim()).filter((feed) => FEED_URI_RE.test(feed)))];

  return {
    curatorWebId: data.curatorWebId,
    packUri: data.packUri,
    deleted: false,
    name,
    ...(description ? { description } : {}),
    members,
    feeds,
    createdAt: new Date(createdMs).toISOString(),
    ...(data.avatar ? { avatar: data.avatar } : {}),
  };
}

/**
 * Members as the Pod names them: a did:plc or did:web, or an https URL (a WebID or an ActivityPub actor), trimmed,
 * duplicates once. Throws StarterPackInputError.
 */
export function parseListMembers(raw: string[]): string[] {
  const members: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const member = entry.trim();
    if (member.startsWith('did:')) {
      if (!isRepoDid(member)) throw new StarterPackInputError('members: a DID must be a did:plc or did:web');
    } else if (!isHttpsUrl(member)) {
      throw new StarterPackInputError('members: each member must be an https URL or a DID');
    }
    if (seen.has(member)) continue;
    seen.add(member);
    members.push(member);
  }
  return members;
}

function checkSameOrigin(curatorWebId: string, packUri: string): void {
  if (new URL(curatorWebId).origin !== new URL(packUri).origin) {
    throw new StarterPackInputError('packUri must be on the curator\'s own Pod provider');
  }
}

export function describeZodError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'invalid request';
  const path = issue.path.join('.');
  return issue.code === 'unrecognized_keys' ? `unknown field(s): ${issue.keys.join(', ')}` : `${path || 'body'}: ${issue.message}`;
}

export function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.hostname.length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface PlannedOp {
  action: 'create' | 'update' | 'delete';
  collection: AtStarterPackCollection;
  rkey: string;
  record?: Record<string, unknown>;
  canonicalRefId: string;
  /** What the op does to the stored state once it lands. */
  effect:
    | { kind: 'list'; rkey: string | null; hash: string | null }
    | { kind: 'pack'; rkey: string | null; hash: string | null }
    | { kind: 'item'; memberDid: string; rkey: string | null }
    | { kind: 'none' };
}

interface PackStateCore {
  v: 1;
  curatorWebId: string;
  packUri: string;
  did: string;
  listRkey: string | null;
  listHash: string | null;
  packRkey: string | null;
  packHash: string | null;
  /** memberDid -> listitem rkey */
  items: Record<string, string>;
  contentHash: string | null;
  included: number;
  leftOut: number;
  checkedAt: string | null;
  /** The avatar last made into a blob, so an unchanged avatar is not fetched and converted again. */
  avatar?: { url: string; blob: unknown } | null;
}

interface PackState extends PackStateCore {
  pending?: { idempotencyKey: string; ops: PlannedOp[]; next: PackStateCore } | null;
}

export interface StarterPackSyncRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  set(key: string, value: string, px: 'PX', milliseconds: number, nx: 'NX'): Promise<string | null>;
  del(key: string): Promise<number>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

export interface StarterPackAtSyncDeps {
  redis: StarterPackSyncRedis;
  identityRepo: Pick<IdentityBindingRepository, 'getByWebId' | 'getByActivityPubActorUri' | 'getByAtprotoDid'>;
  commitWriter: Pick<AtRepoCommitWriter, 'commit' | 'recordExists'>;
  /** For adopting a pack's records when its state was lost; without it a lost state starts fresh. */
  podRepo?: Pick<PodRepoClient, 'listRecords' | 'getRecord'>;
  /** Remote ActivityPub members' Bridgy Fed accounts; without it such members are left out. */
  bridgedResolver?: { resolve(actorUrl: string): Promise<BridgedActorDidResult> };
  /**
   * The blob side of each commit (as the projection worker does it): a blob a record now uses becomes permanent and
   * served, and one no record uses any more is released. Required in production whenever `avatars` is set.
   */
  blobLifecycle?: Pick<AtBlobLifecycle, 'prepareWrites' | 'linkWrites' | 'releaseWrites'>;
  /** Makes the pack's avatar a blob in the curator's repo; without it the list record has no avatar. */
  avatars?: { resolve(did: string, avatarUrl: string): Promise<unknown | null> };
  /** The DID of a handle mentioned in a description; without it mentions stay plain text. */
  resolveHandle?: (handle: string) => Promise<string | null>;
  now?: () => Date;
  /** Default 120 s: longer than a full sync of 150 members with remote lookups. */
  lockTtlMs?: number;
  /** Members resolved at once. Default 10. */
  memberConcurrency?: number;
  /** While members are left out, an unchanged pack is looked at again after this long. Default 1 h. */
  leftOutRecheckMs?: number;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  /** Which kind of list this keeps; default STARTER_PACK_PROFILE. */
  profile?: AtListSyncProfile;
}

const RELEASE_LOCK_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
const RENEW_LOCK_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";

/**
 * One sync request's hold on a pack's lock: renewed while it runs, and checked before every write. It travels with
 * the request (AsyncLocalStorage), so a request that lost its lock never checks or renews another request's.
 */
interface PackLease {
  packKey: string;
  key: string;
  token: string;
  lost: boolean;
}

export class StarterPackAtSync {
  private readonly now: () => Date;
  private readonly lockTtlMs: number;
  private readonly memberConcurrency: number;
  private readonly leftOutRecheckMs: number;
  private readonly currentLease = new AsyncLocalStorage<PackLease>();
  private readonly profile: AtListSyncProfile;

  public constructor(private readonly deps: StarterPackAtSyncDeps) {
    this.profile = deps.profile ?? STARTER_PACK_PROFILE;
    if (!this.profile.starterPackRecord && !this.profile.listRkeyFor) {
      throw new Error('a list sync with no starterpack record needs listRkeyFor');
    }
    this.now = deps.now ?? (() => new Date());
    this.lockTtlMs = deps.lockTtlMs ?? 120_000;
    this.memberConcurrency = Math.max(1, deps.memberConcurrency ?? 10);
    this.leftOutRecheckMs = deps.leftOutRecheckMs ?? 60 * 60 * 1000;
  }

  /**
   * Bring the pack's ATProto records in line with the request. Throws StarterPackInputError (400),
   * StarterPackSyncBusyError (503) and anything a store or the repository throws (503); never answers success for a
   * write that did not land.
   */
  public async sync(request: StarterPackSyncRequest): Promise<StarterPackSyncResult> {
    const packKey = sha256(request.packUri);
    const lockKey = `${this.profile.lockPrefix}${packKey}`;
    const token = randomUUID();
    const locked = await this.deps.redis.set(lockKey, token, 'PX', this.lockTtlMs, 'NX');
    if (locked !== 'OK') throw new StarterPackSyncBusyError(`Another sync of this ${this.profile.label} is running`);
    const lease: PackLease = { packKey, key: lockKey, token, lost: false };
    // Keep the lock while a slow commit runs; once it is lost, no further write is made (ensureLease).
    const renewal = setInterval(() => {
      void this.renewLease(lease).catch(() => undefined);
    }, Math.max(1_000, Math.floor(this.lockTtlMs / 3)));
    renewal.unref?.();
    try {
      const state = await this.readState(packKey);
      if (state && state.curatorWebId !== request.curatorWebId) {
        throw new StarterPackInputError(`this ${this.profile.label} is synced for another ${this.profile.ownerLabel}`);
      }
      return await this.currentLease.run(lease, () => (request.deleted
        ? this.remove(packKey, state, request)
        : this.publish(packKey, state, request)));
    } finally {
      clearInterval(renewal);
      if (!lease.lost) await this.deps.redis.eval(RELEASE_LOCK_SCRIPT, 1, lockKey, token).catch((error: unknown) => {
        this.deps.logger?.warn(`${capitalize(this.profile.label)} sync lock could not be released (it expires on its own)`, {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  // ---- remove -------------------------------------------------------------

  private async remove(packKey: string, stored: PackState | null, request: PackRef): Promise<StarterPackSyncResult> {
    if (!stored) return this.removeWithoutState(packKey, request);
    const state = await this.settlePending(packKey, stored);
    const target = await this.managedTarget(state.did);
    // A curator suspended or deactivated for now: their records stay, and so does the state that finds them, so a
    // later attempt removes them (503: the Pod tries again).
    if (!target && (await this.inactiveHere(state.did))) throw new StarterPackRepoUnwritableError();
    if (target) await this.removeRecords(packKey, state, target);
    await this.ensureLease(packKey);
    await this.deps.redis.del(this.stateKey(packKey));
    return { state: 'removed' };
  }

  /**
   * A removal with no state (it was lost, or the pack was never published): the pack's records, if any, are at their
   * own key in the curator's repo (packRkeyFor), so look there before answering that it is gone.
   */
  private async removeWithoutState(packKey: string, request: PackRef): Promise<StarterPackSyncResult> {
    const curator = await this.bindingForActor(request.curatorWebId);
    if (!curator || !isManagedHere(curator) || !curator.atprotoDid) return { state: 'removed' };
    let adopted: { state: PackState; strays: PlannedOp[] } | null;
    try {
      adopted = await this.adopt(request, curator.atprotoDid);
    } catch (error) {
      if (isRepoNotFound(error)) return { state: 'removed' };
      throw error;
    }
    if (!adopted) return { state: 'removed' };
    // Records found but the account cannot take writes now: nothing is acknowledged, the Pod tries again (503).
    if (curator.status !== 'active') throw new StarterPackRepoUnwritableError();
    await this.removeRecords(packKey, adopted.state, curator, adopted.strays);
    await this.ensureLease(packKey);
    await this.deps.redis.del(this.stateKey(packKey));
    return { state: 'removed' };
  }

  /** Deletes the pack, its items and its list (in that order) from the repo the state names. */
  private async removeRecords(packKey: string, state: PackState, target: IdentityBinding, extra: PlannedOp[] = []): Promise<void> {
    const ops: PlannedOp[] = [];
    if (state.packRkey) {
      ops.push({ action: 'delete', collection: STARTERPACK_COLLECTION, rkey: state.packRkey, canonicalRefId: packRef(state.packUri), effect: { kind: 'pack', rkey: null, hash: null } });
    }
    ops.push(...extra);
    for (const [memberDid, rkey] of Object.entries(state.items)) {
      ops.push({ action: 'delete', collection: LISTITEM_COLLECTION, rkey, canonicalRefId: itemRef(state.packUri, memberDid), effect: { kind: 'item', memberDid, rkey: null } });
    }
    if (state.listRkey) {
      ops.push({ action: 'delete', collection: LIST_COLLECTION, rkey: state.listRkey, canonicalRefId: listRef(state.packUri), effect: { kind: 'list', rkey: null, hash: null } });
    }
    try {
      await this.commitAll(packKey, state, ops, target);
    } catch (error) {
      // No repository any more: nothing left to delete.
      if (!isRepoNotFound(error)) throw error;
    }
  }

  // ---- publish ------------------------------------------------------------

  private async publish(packKey: string, stored: PackState | null, request: StarterPackPublishRequest): Promise<StarterPackSyncResult> {
    const curator = await this.bindingForActor(request.curatorWebId);
    let state = stored;

    if (!curator || !isManagedHere(curator)) {
      // The curator has no ATProto identity managed here (any more): take the pack out of the repo it was written
      // to, if that repo is still ours, and forget it.
      if (state) await this.remove(packKey, state, request);
      return { state: 'skipped', reason: 'no ATProto identity' };
    }
    if (curator.status !== 'active') {
      // Suspended or deactivated: leave the records and the state as they are until the account is back.
      return { state: 'skipped', reason: 'account not active' };
    }
    const did = curator.atprotoDid!;

    if (state) state = await this.settlePending(packKey, state);
    if (state && state.did !== did) {
      // The curator's DID changed (a migrated account): clear the old repo if it is still ours, then start over.
      const old = await this.managedTarget(state.did);
      if (old) await this.removeRecords(packKey, state, old);
      await this.ensureLease(packKey);
      await this.deps.redis.del(this.stateKey(packKey));
      state = null;
    }

    const contentHash = sha256(JSON.stringify({
      did,
      name: request.name,
      description: request.description ?? null,
      members: [...request.members].sort(),
      feeds: request.feeds,
      createdAt: request.createdAt,
      avatar: request.avatar ?? null,
      // Descriptions written before their links and hashtags could be opened are written again.
      ...(request.description ? { facets: 1 } : {}),
    }));
    const nowMs = this.now().getTime();
    if (
      state && state.contentHash === contentHash && state.listRkey && (state.packRkey || !this.profile.starterPackRecord)
      && (state.leftOut === 0 || (state.checkedAt !== null && nowMs - Date.parse(state.checkedAt) < this.leftOutRecheckMs))
    ) {
      await this.rememberList(state);
      return publishedResult(state);
    }

    const strays: PlannedOp[] = [];
    if (!state) {
      const adopted = await this.adopt(request, did);
      state = adopted?.state ?? emptyState(request, did);
      if (adopted) strays.push(...adopted.strays);
    }

    const members = await this.resolveMembers(request);
    const avatar = await this.resolveAvatar(state, request, did);
    const facets = request.description ? await descriptionFacets(recordDescription(request.description), this.deps.resolveHandle) : [];
    const ops = this.plan(state, request, did, members.dids, strays, avatar?.blob ?? null, facets);
    try {
      state = await this.commitAll(packKey, state, ops, curator);
    } catch (error) {
      if (isRepoNotFound(error)) return { state: 'skipped', reason: 'no ATProto repository' };
      throw error;
    }

    const final: PackState = {
      ...stripPending(state),
      contentHash,
      included: Object.keys(state.items).length,
      leftOut: members.leftOut,
      checkedAt: new Date(nowMs).toISOString(),
      avatar,
    };
    await this.writeState(packKey, final);
    await this.rememberList(final);
    return publishedResult(final);
  }

  private async rememberList(state: PackStateCore): Promise<void> {
    if (!this.profile.starterPackRecord || !state.listRkey) return;
    const listUri = `at://${state.did}/${LIST_COLLECTION}/${state.listRkey}`;
    await this.deps.redis.set(`${PACK_OF_LIST_PREFIX}${sha256(listUri)}`, JSON.stringify({ packUri: state.packUri, curatorWebId: state.curatorWebId }));
  }

  /** The pack a list in one of our repos was written for, or null. */
  public async packOfList(listUri: string): Promise<{ packUri: string; curatorWebId: string } | null> {
    const kept = await this.deps.redis.get(`${PACK_OF_LIST_PREFIX}${sha256(listUri)}`);
    return kept ? JSON.parse(kept) as { packUri: string; curatorWebId: string } : null;
  }

  /** The writes that take the repo from `state` to the request: list, item deletes, item creates, then the pack. */
  /** The avatar's blob: the one made last time if the avatar is the same, otherwise made now (null: none). */
  private async resolveAvatar(state: PackState, request: StarterPackPublishRequest, did: string): Promise<{ url: string; blob: unknown } | null> {
    if (!request.avatar || !this.deps.avatars) return null;
    if (state.avatar && state.avatar.url === request.avatar && state.did === did) return state.avatar;
    const blob = await this.deps.avatars.resolve(did, request.avatar);
    return blob ? { url: request.avatar, blob } : null;
  }

  private plan(state: PackState, request: StarterPackPublishRequest, did: string, memberDids: string[], strays: PlannedOp[], avatarBlob: unknown | null, facets: unknown[]): PlannedOp[] {
    const ops: PlannedOp[] = [];
    const createdAt = request.createdAt;

    const listRkey = state.listRkey ?? this.profile.listRkeyFor?.(request.packUri) ?? nextTid(this.now().getTime());
    const listUri = `at://${did}/${LIST_COLLECTION}/${listRkey}`;
    const list = listRecord(request, avatarBlob, this.profile.purpose, facets);
    const listHash = sha256(JSON.stringify(list));
    if (!state.listRkey || state.listHash !== listHash) {
      ops.push({
        action: state.listRkey ? 'update' : 'create',
        collection: LIST_COLLECTION,
        rkey: listRkey,
        record: list,
        canonicalRefId: listRef(request.packUri),
        effect: { kind: 'list', rkey: listRkey, hash: listHash },
      });
    }

    ops.push(...strays);
    const wanted = new Set(memberDids);
    for (const [memberDid, rkey] of Object.entries(state.items)) {
      if (wanted.has(memberDid)) continue;
      ops.push({ action: 'delete', collection: LISTITEM_COLLECTION, rkey, canonicalRefId: itemRef(request.packUri, memberDid), effect: { kind: 'item', memberDid, rkey: null } });
    }
    const itemCreatedAt = this.now().toISOString();
    for (const memberDid of memberDids) {
      if (state.items[memberDid]) continue;
      const rkey = nextTid(this.now().getTime());
      ops.push({
        action: 'create',
        collection: LISTITEM_COLLECTION,
        rkey,
        record: { $type: LISTITEM_COLLECTION, subject: memberDid, list: listUri, createdAt: itemCreatedAt },
        canonicalRefId: itemRef(request.packUri, memberDid),
        effect: { kind: 'item', memberDid, rkey },
      });
    }

    if (!this.profile.starterPackRecord) return ops;
    const packRkey = state.packRkey ?? packRkeyFor(request.packUri);
    const pack = starterPackRecord(request, listUri, createdAt, facets);
    const packHash = sha256(JSON.stringify(pack));
    if (!state.packRkey || state.packHash !== packHash) {
      ops.push({
        action: state.packRkey ? 'update' : 'create',
        collection: STARTERPACK_COLLECTION,
        rkey: packRkey,
        record: pack,
        canonicalRefId: packRef(request.packUri),
        effect: { kind: 'pack', rkey: packRkey, hash: packHash },
      });
    }
    return ops;
  }

  // ---- members ------------------------------------------------------------

  private async resolveMembers(request: StarterPackPublishRequest): Promise<{ dids: string[]; leftOut: number }> {
    const curatorOrigin = new URL(request.curatorWebId).origin;
    const resolved: Array<string | null> = new Array(request.members.length).fill(null);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < request.members.length) {
        const index = next++;
        resolved[index] = await this.resolveMember(request.members[index]!, curatorOrigin);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.memberConcurrency, request.members.length) }, worker));

    const dids: string[] = [];
    const seen = new Set<string>();
    let leftOut = 0;
    for (const did of resolved) {
      if (!did) {
        leftOut += 1;
        continue;
      }
      if (seen.has(did)) continue;
      seen.add(did);
      dids.push(did);
    }
    return { dids, leftOut };
  }

  /** The member's DID, or null to leave them out. Store errors propagate (503). */
  private async resolveMember(member: string, curatorOrigin: string): Promise<string | null> {
    if (member.startsWith('did:')) return isRepoDid(member) ? member : null;
    const binding = await this.bindingForActor(member);
    if (binding) {
      const did = binding.atprotoDid;
      return did && isRepoDid(did) && binding.status === 'active' ? did : null;
    }
    // An address on the curator's own provider with no account binding has no ATProto account to list.
    if (new URL(member).origin === curatorOrigin) return null;
    if (!this.deps.bridgedResolver) return null;
    const bridged = await this.deps.bridgedResolver.resolve(member);
    return bridged.did;
  }

  private async bindingForActor(uri: string): Promise<IdentityBinding | null> {
    return (await this.deps.identityRepo.getByWebId(uri)) ?? (await this.deps.identityRepo.getByActivityPubActorUri(uri));
  }

  /** Whether `did`'s repository is managed here but cannot take writes for now (the account is not active). */
  private async inactiveHere(did: string): Promise<boolean> {
    const binding = await this.deps.identityRepo.getByAtprotoDid(did);
    return Boolean(binding && isManagedHere(binding) && binding.atprotoDid === did && binding.status !== 'active');
  }

  /** The binding that owns `did`, when its repository is managed here and can take writes. */
  private async managedTarget(did: string): Promise<IdentityBinding | null> {
    const binding = await this.deps.identityRepo.getByAtprotoDid(did);
    return binding && isManagedHere(binding) && binding.atprotoDid === did && binding.status === 'active' ? binding : null;
  }

  // ---- adopt (lost state) -------------------------------------------------

  private async adopt(request: PackRef, did: string): Promise<{ state: PackState; strays: PlannedOp[] } | null> {
    const podRepo = this.deps.podRepo;
    if (!podRepo) return null;

    // The pack's record has a key of its own (packRkeyFor): it is this pack's, or there is none. A kind with no
    // starterpack record derives its list record's key instead (listRkeyFor), with the same guarantee.
    const packRkey = this.profile.starterPackRecord ? packRkeyFor(request.packUri) : null;
    let listRkey: string | null = null;
    try {
      if (packRkey) {
        const record = await podRepo.getRecord(did, STARTERPACK_COLLECTION, packRkey);
        const value = record.value && typeof record.value === 'object' ? (record.value as Record<string, unknown>) : {};
        listRkey = typeof value['list'] === 'string' ? parseOwnRecordUri(value['list'], did, LIST_COLLECTION) : null;
      } else {
        const derived = this.profile.listRkeyFor!(request.packUri);
        await podRepo.getRecord(did, LIST_COLLECTION, derived);
        listRkey = derived;
      }
    } catch (error) {
      if (error instanceof PodRepoError && error.status === 404) return null;
      throw error;
    }
    if (!listRkey) return null;
    let cursor: string | undefined;

    const listUri = `at://${did}/${LIST_COLLECTION}/${listRkey}`;
    const items: Record<string, string> = {};
    const strays: PlannedOp[] = [];
    cursor = undefined;
    for (let page = 0; page < ADOPT_ITEM_PAGES; page += 1) {
      const result = await podRepo.listRecords({ did, collection: LISTITEM_COLLECTION, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
      for (const record of result.records) {
        if (record.value['list'] !== listUri) continue;
        const rkey = parseOwnRecordUri(record.uri, did, LISTITEM_COLLECTION);
        const subject = record.value['subject'];
        if (!rkey) continue;
        if (typeof subject === 'string' && isRepoDid(subject) && !items[subject]) {
          items[subject] = rkey;
        } else {
          // A second item for the same member (or an unreadable one) in our list: take it out.
          strays.push({ action: 'delete', collection: LISTITEM_COLLECTION, rkey, canonicalRefId: `${itemRef(request.packUri, 'stray')}:${rkey}`, effect: { kind: 'none' } });
        }
      }
      if (!result.cursor || result.records.length === 0) break;
      cursor = result.cursor;
    }

    this.deps.logger?.warn(`${capitalize(this.profile.label)} state was missing; adopted the records already in the repository`, {
      did,
      packRkey,
      listRkey,
      items: Object.keys(items).length,
    });
    return {
      state: { ...emptyState(request, did), listRkey, packRkey, items },
      strays,
    };
  }

  // ---- commits ------------------------------------------------------------

  /** A pending commit from an earlier sync is replayed (same idempotency key) before anything else. */
  private async settlePending(packKey: string, state: PackState): Promise<PackState> {
    const pending = state.pending;
    if (!pending) return state;
    const base = stripPending(state);
    const target = await this.managedTarget(state.did);
    if (!target && (await this.inactiveHere(state.did))) throw new StarterPackRepoUnwritableError();
    if (!target) {
      await this.writeState(packKey, base);
      return base;
    }
    try {
      await this.commitOps(target, pending.ops, pending.idempotencyKey, state.packUri);
    } catch (error) {
      if (isNotLanded(error)) {
        // It never landed: the state before it still holds (a conflict is put right by the next plan).
        await this.writeState(packKey, base);
        return base;
      }
      throw error;
    }
    await this.writeState(packKey, pending.next);
    return { ...pending.next };
  }

  /** Commit `ops` in chunks of ≤ 200, in order; the state is saved after each chunk. Returns the final state. */
  private async commitAll(packKey: string, initial: PackState, ops: PlannedOp[], target: IdentityBinding): Promise<PackState> {
    let state = stripPending(initial);
    for (let start = 0; start < ops.length; start += MAX_WRITES_PER_COMMIT) {
      const chunk = ops.slice(start, start + MAX_WRITES_PER_COMMIT);
      const next = applyEffects(state, chunk);
      await this.commitChunk(packKey, state, chunk, next, target);
      state = next;
    }
    return state;
  }

  private async commitChunk(packKey: string, state: PackStateCore, chunk: PlannedOp[], next: PackStateCore, target: IdentityBinding): Promise<void> {
    let ops = chunk;
    for (let attempt = 0; ; attempt += 1) {
      const idempotencyKey = newIdempotencyKey(this.profile.kind);
      await this.writeState(packKey, { ...state, pending: { idempotencyKey, ops, next } });
      try {
        await this.commitOps(target, ops, idempotencyKey, state.packUri);
        break;
      } catch (error) {
        if (!isNotLanded(error)) throw error; // may have landed: the pending commit is replayed next time
        await this.writeState(packKey, state);
        if (attempt > 0 || !isRecordConflict(error)) throw error;
        // The repo differs from the state (a record deleted elsewhere, say): check each record and write again.
        ops = await this.reconcile(state.did, ops);
        if (ops.length === 0) break;
      }
    }
    await this.writeState(packKey, next);
  }

  /** Drop deletes of records that are gone, create what an update would miss, update what a create would clash with. */
  private async reconcile(did: string, ops: PlannedOp[]): Promise<PlannedOp[]> {
    const exists: boolean[] = [];
    for (let start = 0; start < ops.length; start += 20) {
      const slice = ops.slice(start, start + 20);
      exists.push(...await Promise.all(slice.map((op) => this.deps.commitWriter.recordExists(did, op.collection, op.rkey))));
    }
    const fixed: PlannedOp[] = [];
    ops.forEach((op, index) => {
      const present = exists[index]!;
      if (op.action === 'delete') {
        if (present) fixed.push(op);
      } else if (op.action === 'update' && !present) {
        fixed.push({ ...op, action: 'create' });
      } else if (op.action === 'create' && present) {
        fixed.push({ ...op, action: 'update' });
      } else {
        fixed.push(op);
      }
    });
    return fixed;
  }

  private async commitOps(target: IdentityBinding, ops: PlannedOp[], idempotencyKey: string, packUri: string): Promise<void> {
    await this.ensureLease(sha256(packUri));
    const did = target.atprotoDid!;
    const emittedAt = this.now().toISOString();
    // Origin metadata: the pack (or list) is the Pod's (it is federated over ActivityPub by the Pod itself), so nothing
    // reading these commits turns them back into ActivityPub. Deterministic, so a replayed commit is byte-for-byte the
    // same.
    const bridge: AtRepoBridgeMetadata = {
      canonicalIntentId: `${this.profile.kind}:${sha256(packUri)}`,
      sourceProtocol: 'activitypub',
      provenance: {
        originProtocol: 'activitypub',
        originEventId: packUri,
        originAccountId: target.canonicalAccountId,
        projectionMode: 'mirrored',
      },
    };
    const repoOps: AtRepoOpV1[] = ops.map((op, index) => ({
      did,
      canonicalAccountId: target.canonicalAccountId,
      opId: `${idempotencyKey}:${index}`,
      opType: op.action,
      collection: op.collection,
      rkey: op.rkey,
      canonicalRefId: op.canonicalRefId,
      record: op.action === 'delete' ? null : op.record ?? null,
      bridge,
      emittedAt,
    }));
    const lifecycle = this.deps.blobLifecycle;
    // Validate and link the blobs before the commit, so the record is never saved pointing at a blob that is still
    // temporary (and would be swept); release what the commit stopped using after it.
    const blobPlan = lifecycle
      ? await lifecycle.prepareWrites(did, ops.map((op) => ({
          action: op.action,
          uri: `at://${did}/${op.collection}/${op.rkey}`,
          collection: op.collection,
          ...(op.action !== 'delete' && op.record ? { record: op.record } : {}),
        })))
      : null;
    if (lifecycle && blobPlan) await lifecycle.linkWrites(blobPlan);
    await this.deps.commitWriter.commit(repoOps, { idempotencyKey });
    if (lifecycle && blobPlan) {
      await lifecycle.releaseWrites(blobPlan).catch((error: unknown) => {
        // The commit is saved; this only keeps bytes longer than needed. Do not fail a sync that landed.
        this.deps.logger?.warn(`${capitalize(this.profile.label)} sync could not release blobs no record uses any more`, {
          did,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  // ---- lease ---------------------------------------------------------------

  /** Extend the lock if this sync still holds it; mark it lost if not. */
  private async renewLease(lease: PackLease): Promise<boolean> {
    if (lease.lost) return false;
    const renewed = await this.deps.redis.eval(RENEW_LOCK_SCRIPT, 1, lease.key, lease.token, String(this.lockTtlMs));
    if (Number(renewed) !== 1) lease.lost = true;
    return !lease.lost;
  }

  /**
   * Before any write: confirm this sync still holds the pack's lock (and extend it). A sync that lost it stops, so it
   * never commits or overwrites state after another sync has taken the pack over (503: the Pod tries again).
   */
  private async ensureLease(packKey: string): Promise<void> {
    const lease = this.currentLease.getStore();
    if (!lease || lease.packKey !== packKey) throw new Error(`${this.profile.label} write outside its own sync`);
    let held = false;
    try {
      held = await this.renewLease(lease);
    } catch {
      lease.lost = true; // cannot tell: treat as lost rather than risk a write another sync does not expect
    }
    if (!held) throw new StarterPackSyncBusyError(`This sync lost the ${this.profile.label} lock partway; it stopped writing`);
  }

  // ---- state io -----------------------------------------------------------

  private async readState(packKey: string): Promise<PackState | null> {
    const raw = await this.deps.redis.get(this.stateKey(packKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PackState;
    if (!parsed || parsed.v !== 1 || typeof parsed.did !== 'string') {
      throw new Error(`${capitalize(this.profile.label)} state is unreadable`);
    }
    return parsed;
  }

  private async writeState(packKey: string, state: PackState): Promise<void> {
    await this.ensureLease(packKey);
    await this.deps.redis.set(this.stateKey(packKey), JSON.stringify(state));
  }

  private stateKey(packKey: string): string {
    return `${this.profile.statePrefix}${packKey}`;
  }
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/**
 * The list record. Its name is held to 64 characters and 64 bytes (the list lexicon's `name` maxLength is 64), its
 * description to 300 graphemes / 3000 bytes. The pack's avatar, as a blob in the curator's repo, is its `avatar`.
 * A starter pack's list is a reference list; a moderation list passes its own purpose.
 */
export function listRecord(
  request: Pick<StarterPackPublishRequest, 'name' | 'description' | 'createdAt'>,
  avatarBlob: unknown | null = null,
  purpose: string = REFERENCE_LIST_PURPOSE,
  facets: unknown[] = [],
): Record<string, unknown> {
  const description = recordDescription(request.description);
  return {
    $type: LIST_COLLECTION,
    purpose,
    name: truncateText(request.name, 64, 64),
    ...(description ? { description } : {}),
    ...(description && facets.length ? { descriptionFacets: facets } : {}),
    ...(avatarBlob ? { avatar: avatarBlob } : {}),
    createdAt: request.createdAt,
  };
}

/** The starterpack record: name 50 graphemes / 500 bytes, description 300 / 3000, up to three feeds (lexicon limits). */
export function starterPackRecord(
  request: Pick<StarterPackPublishRequest, 'name' | 'description' | 'feeds'>,
  listUri: string,
  createdAt: string,
  facets: unknown[] = [],
): Record<string, unknown> {
  const description = recordDescription(request.description);
  const feeds = request.feeds.slice(0, MAX_FEEDS);
  return {
    $type: STARTERPACK_COLLECTION,
    name: truncateText(request.name, 50, 500),
    ...(description ? { description } : {}),
    ...(description && facets.length ? { descriptionFacets: facets } : {}),
    list: listUri,
    ...(feeds.length ? { feeds: feeds.map((uri) => ({ uri })) } : {}),
    createdAt,
  };
}

/** A description as both records hold it (the facets count its bytes). */
const recordDescription = (description: string | undefined): string => (description ? truncateText(description, 300, 3000) : '');

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The longest prefix of whole graphemes within both limits. */
export function truncateText(text: string, maxGraphemes: number, maxBytes: number): string {
  let out = '';
  let count = 0;
  let bytes = 0;
  for (const { segment } of graphemes.segment(text)) {
    const size = Buffer.byteLength(segment);
    if (count + 1 > maxGraphemes || bytes + size > maxBytes) break;
    out += segment;
    count += 1;
    bytes += size;
  }
  return out.trim();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function emptyState(request: PackRef, did: string): PackState {
  return {
    v: 1,
    curatorWebId: request.curatorWebId,
    packUri: request.packUri,
    did,
    listRkey: null,
    listHash: null,
    packRkey: null,
    packHash: null,
    items: {},
    contentHash: null,
    included: 0,
    leftOut: 0,
    checkedAt: null,
  };
}

function applyEffects(state: PackStateCore, ops: PlannedOp[]): PackStateCore {
  const next: PackStateCore = { ...state, items: { ...state.items }, contentHash: null };
  for (const op of ops) {
    const effect = op.effect;
    if (effect.kind === 'list') {
      next.listRkey = effect.rkey;
      next.listHash = effect.hash;
    } else if (effect.kind === 'pack') {
      next.packRkey = effect.rkey;
      next.packHash = effect.hash;
    } else if (effect.kind === 'item') {
      if (effect.rkey) next.items[effect.memberDid] = effect.rkey;
      else delete next.items[effect.memberDid];
    }
  }
  return next;
}

function stripPending(state: PackState): PackStateCore {
  const { pending: _pending, ...core } = state;
  return core;
}

function publishedResult(state: PackStateCore): StarterPackSyncResult {
  return {
    state: 'published',
    listUri: `at://${state.did}/${LIST_COLLECTION}/${state.listRkey}`,
    ...(state.packRkey ? { starterPackUri: `at://${state.did}/${STARTERPACK_COLLECTION}/${state.packRkey}` } : {}),
    included: state.included,
    leftOut: state.leftOut,
  };
}

function isManagedHere(binding: IdentityBinding): boolean {
  return Boolean(binding.atprotoDid)
    && isRepoDid(binding.atprotoDid)
    && (binding.atprotoSource ?? 'local') === 'local'
    && binding.atprotoManaged !== false;
}

/** A 4xx from the repository: the commit was refused and did not land. */
function isNotLanded(error: unknown): boolean {
  return error instanceof PodRepoError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

function isRecordConflict(error: unknown): boolean {
  return error instanceof PodRepoError
    && error.status === 400
    && (error.error === 'RecordNotFound' || error.error === 'InvalidSwap' || /already exists/i.test(error.message));
}

function isRepoNotFound(error: unknown): boolean {
  return error instanceof PodRepoError && error.status === 404 && error.error === 'RepoNotFound';
}

function parseOwnRecordUri(uri: string, did: string, collection: string): string | null {
  const prefix = `at://${did}/${collection}/`;
  if (!uri.startsWith(prefix)) return null;
  const rkey = uri.slice(prefix.length);
  return /^[A-Za-z0-9._~:-]{1,512}$/.test(rkey) ? rkey : null;
}

/**
 * A fresh key for each new commit: the same writes made again later (a name changed back, say) are a new commit, not
 * a replay of an old receipt. Only a replay of a pending commit reuses its saved key.
 */
function newIdempotencyKey(kind: string): string {
  return `${kind}:${randomUUID()}`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The starter pack record's key: the same for the same pack, always. It is how a pack's records are found again when
 * the state that names them was lost, and two packs can never share one (unlike a timestamp).
 */
export function packRkeyFor(packUri: string): string {
  return tidFromHash(sha256(`starterpack:${packUri}`));
}

function listRef(packUri: string): string {
  return `${packUri}#atproto-list`;
}

function packRef(packUri: string): string {
  return `${packUri}#atproto-starterpack`;
}

function itemRef(packUri: string, memberDid: string): string {
  return `${packUri}#atproto-listitem:${memberDid}`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
