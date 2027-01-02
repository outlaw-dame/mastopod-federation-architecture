/**
 * An owner's moderation list (a named mute or block list kept in their Pod), written in its ATProto form to the
 * owner's own ATProto repository, so Bluesky apps and other people can see it and subscribe to it.
 *
 * The list lives in the owner's Pod on the ActivityPods provider; the Pod calls this (PUT
 * /internal/moderation-lists/atproto) whenever the list changes, and this keeps in the owner's repo:
 *  - one `app.bsky.graph.list` (purpose `app.bsky.graph.defs#modlist`) with the list's name and description;
 *  - one `app.bsky.graph.listitem` per member with an ATProto account (subject: the member's DID).
 * Whether subscribers mute or block its members is their choice (app.bsky.graph.muteActorList or a listblock
 * record), not the list's: one list serves both.
 *
 * The writing is the starter pack sync's (StarterPackAtSync with MODERATION_LIST_PROFILE): the same DID rules for
 * members (a DID as given, a local account by its binding's DID, a remote ActivityPub actor only by its Bridgy Fed
 * account verified both ways, never a guess), the same Redis state with an idempotent pending-commit replay, a
 * per-list lock, a content hash so an unchanged list costs no commit, and ≤ 200 writes per commit (list first, then
 * items; removal the other way round). Its own Redis keys (`at:modlist:v1:`). The list record's key is derived from
 * the Pod list's URI (moderationListRkeyFor), so a lost state finds its records again instead of making a second list.
 *
 * A public list of people to read (purpose `app.bsky.graph.defs#curatelist`), which is not about moderation, comes the
 * same way with `purpose: "curatelist"`; it has its own profile, so keys and state are never shared.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { tidFromHash } from '../repo/AtRkeyService.js';
import {
  StarterPackAtSync,
  StarterPackInputError,
  describeZodError,
  isHttpsUrl,
  parseListMembers,
  type AtListSyncProfile,
  type StarterPackAtSyncDeps,
  type StarterPackPublishRequest,
  type StarterPackSyncRequest,
} from '../starterpacks/StarterPackAtSync.js';

export const MODLIST_PURPOSE = 'app.bsky.graph.defs#modlist';
export const CURATELIST_PURPOSE = 'app.bsky.graph.defs#curatelist';
/**
 * Members per list. Bluesky sets no limit; this one keeps a publish (one commit per 200 writes, remote members looked
 * up ten at a time) within what one request of the Pod can wait for.
 */
export const MAX_MODERATION_LIST_MEMBERS = 1_000;
const MAX_NAME_INPUT_CHARS = 1_000;
const MAX_DESCRIPTION_INPUT_CHARS = 10_000;
const MAX_URI_CHARS = 2_048;

/** The list record's key: the same for the same Pod list, always, and no other list's. */
export function moderationListRkeyFor(listUri: string): string {
  return tidFromHash(createHash('sha256').update(`modlist:${listUri}`).digest('hex'));
}

export const MODERATION_LIST_PROFILE: AtListSyncProfile = {
  kind: 'modlist',
  label: 'moderation list',
  ownerLabel: 'owner',
  purpose: MODLIST_PURPOSE,
  statePrefix: 'at:modlist:v1:',
  lockPrefix: 'at:modlist:v1:lock:',
  starterPackRecord: false,
  listRkeyFor: moderationListRkeyFor,
};

/** A list of people to read, public in the Pod of whoever made it. */
export const CURATION_LIST_PROFILE: AtListSyncProfile = {
  kind: 'curatelist',
  label: 'list',
  ownerLabel: 'owner',
  purpose: CURATELIST_PURPOSE,
  statePrefix: 'at:curatelist:v1:',
  lockPrefix: 'at:curatelist:v1:lock:',
  starterPackRecord: false,
  listRkeyFor: (listUri) => tidFromHash(createHash('sha256').update(`curatelist:${listUri}`).digest('hex')),
};

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/** What a list is for: whom to mute or block (left out), or whom to read. */
export type ListPurpose = 'modlist' | 'curatelist';

export interface ModerationListPublishRequest {
  purpose?: ListPurpose;
  ownerWebId: string;
  /** The list's URI in the owner's Pod. */
  listUri: string;
  deleted: false;
  name: string;
  description?: string;
  /** DIDs, WebIDs of accounts on this provider, or remote ActivityPub actor URIs. */
  members: string[];
  createdAt: string;
}

export interface ModerationListRemoveRequest {
  purpose?: ListPurpose;
  ownerWebId: string;
  listUri: string;
  deleted: true;
}

export type ModerationListSyncRequest = ModerationListPublishRequest | ModerationListRemoveRequest;

export interface ModerationListSyncResult {
  state: 'published' | 'removed' | 'skipped';
  reason?: string;
  /** The at:// URI of the list record. */
  listUri?: string;
  included?: number;
  leftOut?: number;
}

const httpsUrl = z.string().max(MAX_URI_CHARS).refine(isHttpsUrl, 'must be an https URL');
const purpose = z.enum(['modlist', 'curatelist']).optional();
const publishSchema = z.object({
  purpose,
  ownerWebId: httpsUrl,
  listUri: httpsUrl,
  deleted: z.literal(false),
  name: z.string().max(MAX_NAME_INPUT_CHARS),
  description: z.string().max(MAX_DESCRIPTION_INPUT_CHARS).optional(),
  members: z.array(z.string().max(MAX_URI_CHARS)).max(MAX_MODERATION_LIST_MEMBERS),
  createdAt: z.string().max(64),
}).strict();
const removeSchema = z.object({
  purpose,
  ownerWebId: httpsUrl,
  listUri: httpsUrl,
  deleted: z.literal(true),
}).strict();

/** Strict parse of the Pod's request; throws StarterPackInputError (400). */
export function parseModerationListSyncRequest(body: unknown): ModerationListSyncRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new StarterPackInputError('body must be a JSON object');
  const deleted = (body as Record<string, unknown>)['deleted'];
  if (deleted === true) {
    const parsed = removeSchema.safeParse(body);
    if (!parsed.success) throw new StarterPackInputError(describeZodError(parsed.error));
    checkSameOrigin(parsed.data.ownerWebId, parsed.data.listUri);
    const { ownerWebId, listUri, purpose: of } = parsed.data;
    return { ownerWebId, listUri, deleted: true, ...(of ? { purpose: of } : {}) };
  }
  if (deleted !== false) throw new StarterPackInputError('deleted must be true or false');
  const parsed = publishSchema.safeParse(body);
  if (!parsed.success) throw new StarterPackInputError(describeZodError(parsed.error));
  const data = parsed.data;
  checkSameOrigin(data.ownerWebId, data.listUri);

  const name = data.name.trim();
  if (!name) throw new StarterPackInputError('name must not be empty');
  const description = data.description?.trim() || undefined;
  const createdMs = Date.parse(data.createdAt);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(data.createdAt) || !Number.isFinite(createdMs)) {
    throw new StarterPackInputError('createdAt must be an ISO 8601 date-time');
  }

  return {
    ...(data.purpose ? { purpose: data.purpose } : {}),
    ownerWebId: data.ownerWebId,
    listUri: data.listUri,
    deleted: false,
    name,
    ...(description ? { description } : {}),
    members: parseListMembers(data.members),
    createdAt: new Date(createdMs).toISOString(),
  };
}

function checkSameOrigin(ownerWebId: string, listUri: string): void {
  if (new URL(ownerWebId).origin !== new URL(listUri).origin) {
    throw new StarterPackInputError('listUri must be on the owner\'s own Pod provider');
  }
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

/** Starter pack deps without an avatar (a moderation list has none) or a profile (it is this one's). */
export type ModerationListAtSyncDeps = Omit<StarterPackAtSyncDeps, 'avatars' | 'profile'>;

export class ModerationListAtSync {
  private readonly lists: Record<ListPurpose, StarterPackAtSync>;

  public constructor(deps: ModerationListAtSyncDeps) {
    this.lists = {
      modlist: new StarterPackAtSync({ ...deps, profile: MODERATION_LIST_PROFILE }),
      curatelist: new StarterPackAtSync({ ...deps, profile: CURATION_LIST_PROFILE }),
    };
  }

  /**
   * Bring the list's ATProto records in line with the request. Throws StarterPackInputError (400),
   * StarterPackSyncBusyError (503) and anything a store or the repository throws (503); never answers success for a
   * write that did not land.
   */
  public async sync(request: ModerationListSyncRequest): Promise<ModerationListSyncResult> {
    const result = await this.lists[request.purpose ?? 'modlist'].sync(toListSyncRequest(request));
    const { starterPackUri: _none, ...rest } = result;
    return rest;
  }
}

/** The shared sync's request: the list's URI stands where a pack's would, with no feeds and no avatar. */
function toListSyncRequest(request: ModerationListSyncRequest): StarterPackSyncRequest {
  if (request.deleted) return { curatorWebId: request.ownerWebId, packUri: request.listUri, deleted: true };
  const shared: StarterPackPublishRequest = {
    curatorWebId: request.ownerWebId,
    packUri: request.listUri,
    deleted: false,
    name: request.name,
    ...(request.description ? { description: request.description } : {}),
    members: request.members,
    feeds: [],
    createdAt: request.createdAt,
  };
  return shared;
}
