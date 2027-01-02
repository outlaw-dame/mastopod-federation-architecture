/**
 * app.bsky.graph.muteActor / unmuteActor / getMutes for accounts hosted here,
 * backed by the owner's private Settings "mutes" list at ActivityPods.
 *
 * On Bluesky mutes are private AppView state, never repo records; they are
 * one-directional (the muted account is not told and is not stopped from
 * anything). This PDS does not proxy app.bsky.* to an AppView, so the mutes an
 * ATProto app makes here are the same mutes the owner sees in Settings: the
 * sidecar asks the Pod (internal token) to add, remove and list ATProto mute
 * entries. Nothing is ever written to a repo.
 *
 * Mute lists (app.bsky.graph.muteActorList / unmuteActorList / getListMutes) are Settings "mutes" entries too, with
 * subjectProtocol 'atproto-list' and the at:// list URI as subjectCanonicalId: the owner mutes every member of a
 * Bluesky moderation list (the list's own owner excepted), and the Pod reads those members through the sidecar
 * (POST /api/internal/atproto/lists/members). Only moderation lists can be muted, as on Bluesky.
 *
 * Internal Pod routes used (ACTIVITYPODS_URL, bearer ACTIVITYPODS_TOKEN):
 *   POST /api/internal/atproto-moderation/mutes         { canonicalAccountId }      -> { dids: string[], lists?: string[] }
 *   POST /api/internal/atproto-moderation/mutes/add     { canonicalAccountId, did } -> { created }
 *   POST /api/internal/atproto-moderation/mutes/remove  { canonicalAccountId, did } -> { deleted }
 *   POST /api/internal/atproto-moderation/mutes/lists/add     { canonicalAccountId, list } -> { created }
 *   POST /api/internal/atproto-moderation/mutes/lists/remove  { canonicalAccountId, list } -> { deleted }
 * `lists` are the at:// URIs of the owner's mute-list entries (absent: none). A Pod without the two list routes
 * (404) makes muteActorList and unmuteActorList answer 501 MethodNotImplemented; nothing else changes.
 */

import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import { isSecureOrTrustedInternalUrl } from '../../utils/internalAuthority.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';
import { AT_LIST_COLLECTION, isListUri, parseListUri } from './AtBlockListUris.js';
import { isLocallyHostedBinding } from './AtBlockRelationService.js';
import type { AtListMembership } from './AtListMembershipResolver.js';
import type { AtRemoteRepoReader } from './AtRemoteRepoReader.js';

export const AT_POD_MUTES_PATH = '/api/internal/atproto-moderation/mutes';
export const AT_POD_MUTE_LISTS_PATH = `${AT_POD_MUTES_PATH}/lists`;
const MAX_MUTES = 10_000;
const MAX_MUTE_LISTS = 1_000;
/** List records read at once for one page of getListMutes. */
const LIST_VIEW_CONCURRENCY = 5;

export class AtMuteError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AtMuteError';
  }
}

export interface AtPodMuteClient {
  list(canonicalAccountId: string): Promise<string[]>;
  add(canonicalAccountId: string, did: string): Promise<{ created: boolean }>;
  remove(canonicalAccountId: string, did: string): Promise<{ deleted: number }>;
  /** The at:// URIs of the owner's mute lists (Settings mutes entries with subjectProtocol 'atproto-list'). */
  listLists?(canonicalAccountId: string): Promise<string[]>;
  addList?(canonicalAccountId: string, listUri: string): Promise<{ created: boolean }>;
  removeList?(canonicalAccountId: string, listUri: string): Promise<{ deleted: number }>;
}

export interface HttpAtPodMuteClientConfig {
  activityPodsBaseUrl: string;
  bearerToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class HttpAtPodMuteClient implements AtPodMuteClient {
  private readonly base: URL;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  public constructor(private readonly config: HttpAtPodMuteClientConfig) {
    if (!config.bearerToken.trim()) throw new Error('HttpAtPodMuteClient requires a non-empty bearer token');
    this.base = new URL(config.activityPodsBaseUrl);
    if (!isSecureOrTrustedInternalUrl(this.base)) {
      throw new Error('HttpAtPodMuteClient requires https unless ActivityPods is a trusted internal host');
    }
    this.timeoutMs = config.timeoutMs ?? 5_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async list(canonicalAccountId: string): Promise<string[]> {
    const body = await this.post(AT_POD_MUTES_PATH, { canonicalAccountId });
    const dids = Array.isArray(body['dids']) ? (body['dids'] as unknown[]) : [];
    return dids.filter((did): did is string => typeof did === 'string' && isValidDid(did)).slice(0, MAX_MUTES);
  }

  async add(canonicalAccountId: string, did: string): Promise<{ created: boolean }> {
    const body = await this.post(`${AT_POD_MUTES_PATH}/add`, { canonicalAccountId, did });
    return { created: body['created'] === true };
  }

  async remove(canonicalAccountId: string, did: string): Promise<{ deleted: number }> {
    const body = await this.post(`${AT_POD_MUTES_PATH}/remove`, { canonicalAccountId, did });
    return { deleted: Number(body['deleted']) || 0 };
  }

  /** Read from the same answer as `list`: a Pod that names no lists there has none. */
  async listLists(canonicalAccountId: string): Promise<string[]> {
    const body = await this.post(AT_POD_MUTES_PATH, { canonicalAccountId });
    const lists = Array.isArray(body['lists']) ? (body['lists'] as unknown[]) : [];
    return [...new Set(lists.filter((uri): uri is string => isListUri(uri)))].slice(0, MAX_MUTE_LISTS);
  }

  async addList(canonicalAccountId: string, listUri: string): Promise<{ created: boolean }> {
    const body = await this.postListChange(`${AT_POD_MUTE_LISTS_PATH}/add`, { canonicalAccountId, list: listUri });
    return { created: body['created'] === true };
  }

  async removeList(canonicalAccountId: string, listUri: string): Promise<{ deleted: number }> {
    const body = await this.postListChange(`${AT_POD_MUTE_LISTS_PATH}/remove`, { canonicalAccountId, list: listUri });
    return { deleted: Number(body['deleted']) || 0 };
  }

  /** A Pod that does not have the mute-list routes yet answers 404 (or 405): not available here, not a failure. */
  private async postListChange(path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { status, ok, body } = await this.request(path, payload);
    if (status === 404 || status === 405) {
      throw new AtMuteError(501, 'MethodNotImplemented', 'Mute lists cannot be changed from ATProto apps on this server yet');
    }
    if (!ok) throw new AtMuteError(502, 'UpstreamFailure', `ActivityPods refused the mute list request (${status})`);
    return body;
  }

  private async post(path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { status, ok, body } = await this.request(path, payload);
    if (!ok) {
      throw new AtMuteError(502, 'UpstreamFailure', `ActivityPods refused the mutes request (${status})`);
    }
    return body;
  }

  private async request(
    path: string,
    payload: Record<string, unknown>,
  ): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
    const response = await this.fetchImpl(new URL(path, this.base).toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${this.config.bearerToken}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text().catch(() => '');
    let body: Record<string, unknown> = {};
    try {
      const parsed = text ? JSON.parse(text) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      body = {};
    }
    return { status: response.status, ok: response.ok, body };
  }
}

export interface AtMuteCaller {
  canonicalAccountId: string;
  did: string;
}

export interface AtProfileViewBasic {
  did: string;
  handle: string;
  viewer: { muted: true };
}

/** app.bsky.graph.defs#listView, as getListMutes answers it. */
export interface AtListView {
  uri: string;
  cid: string;
  creator: { did: string; handle: string };
  name: string;
  purpose: string;
  listItemCount?: number;
  indexedAt: string;
  viewer: { muted: true };
}

export interface AtMuteServiceDeps {
  pod: AtPodMuteClient;
  identityRepo: { getByAtprotoDid(did: string): Promise<IdentityBinding | null> };
  /** A DID as given, or the DID of a handle that resolves both ways (AtBlockWriteService.resolveSubjectDid). */
  resolveActor: (actor: string) => Promise<string>;
  /** The verified handle of a DID, or null. */
  handleOf?: (did: string) => Promise<string | null>;
  /**
   * Mute lists. resolveList is AtBlockWriteService.resolveListUri (an at:// URI with a DID authority); lists is
   * AtListMembershipResolver (the purpose check, and list views from what is cached); listRecords reads a list
   * record that is not cached (AtRemoteRepoReader). Without resolveList and lists the mute-list methods answer 501.
   */
  resolveList?: (list: string) => Promise<string>;
  lists?: {
    resolve(listUri: string): Promise<AtListMembership | null>;
    cached(listUri: string): AtListMembership | null;
  };
  listRecords?: Pick<AtRemoteRepoReader, 'getRecord'>;
  now?: () => Date;
}

export class AtMuteService {
  public constructor(private readonly deps: AtMuteServiceDeps) {}

  async muteActor(caller: AtMuteCaller, actor: unknown): Promise<void> {
    const binding = await this.requireCaller(caller);
    const did = await this.resolve(actor);
    if (did === binding.atprotoDid) throw new AtMuteError(400, 'InvalidRequest', 'Cannot mute oneself');
    await this.deps.pod.add(binding.canonicalAccountId, did);
  }

  async unmuteActor(caller: AtMuteCaller, actor: unknown): Promise<void> {
    const binding = await this.requireCaller(caller);
    const did = await this.resolve(actor);
    await this.deps.pod.remove(binding.canonicalAccountId, did);
  }

  /** app.bsky.graph.getMutes: pages of the caller's muted accounts, newest Settings order. */
  async getMutes(
    caller: AtMuteCaller,
    query: { limit?: unknown; cursor?: unknown },
  ): Promise<{ mutes: AtProfileViewBasic[]; cursor?: string }> {
    const binding = await this.requireCaller(caller);
    const limit = this.limit(query.limit);
    const offset = this.offset(query.cursor);
    const dids = await this.deps.pod.list(binding.canonicalAccountId);
    const page = dids.slice(offset, offset + limit);
    const mutes: AtProfileViewBasic[] = [];
    for (const did of page) mutes.push({ did, handle: await this.handle(did), viewer: { muted: true } });
    const next = offset + page.length;
    return next < dids.length ? { mutes, cursor: String(next) } : { mutes };
  }

  /**
   * app.bsky.graph.muteActorList: mute every member of a moderation list (one Settings mutes entry naming the list).
   * Private like any mute: nothing is written to a repo, and the list's owner is not told.
   */
  async muteActorList(caller: AtMuteCaller, list: unknown): Promise<void> {
    const binding = await this.requireCaller(caller);
    const { resolveList, lists } = this.requireLists();
    const listUri = await this.resolveListInput(resolveList, list);
    const membership = await lists.resolve(listUri);
    if (!membership) throw new AtMuteError(502, 'UpstreamFailure', `Could not read the list ${listUri} from its owner's repo`);
    if (!membership.exists) throw new AtMuteError(400, 'InvalidRequest', `There is no list at ${listUri}`);
    if (!membership.isModlist) {
      throw new AtMuteError(400, 'InvalidRequest', 'Only moderation lists can be muted');
    }
    if (!this.deps.pod.addList) throw new AtMuteError(501, 'MethodNotImplemented', 'Mute lists are not available on this server');
    await this.deps.pod.addList(binding.canonicalAccountId, listUri);
  }

  /** app.bsky.graph.unmuteActorList: stop muting a list (whatever it has become since). */
  async unmuteActorList(caller: AtMuteCaller, list: unknown): Promise<void> {
    const binding = await this.requireCaller(caller);
    const { resolveList } = this.requireLists();
    const listUri = await this.resolveListInput(resolveList, list);
    if (!this.deps.pod.removeList) throw new AtMuteError(501, 'MethodNotImplemented', 'Mute lists are not available on this server');
    await this.deps.pod.removeList(binding.canonicalAccountId, listUri);
  }

  /**
   * app.bsky.graph.getListMutes: pages of the caller's muted lists, Settings order. A list whose record cannot be
   * read now (or no longer exists) is left out of its page; the cursor still counts it, so no list is shown twice.
   */
  async getListMutes(
    caller: AtMuteCaller,
    query: { limit?: unknown; cursor?: unknown },
  ): Promise<{ lists: AtListView[]; cursor?: string }> {
    const binding = await this.requireCaller(caller);
    const limit = this.limit(query.limit);
    const offset = this.offset(query.cursor);
    const uris = this.deps.pod.listLists ? await this.deps.pod.listLists(binding.canonicalAccountId) : [];
    const page = uris.slice(offset, offset + limit);
    const views: Array<AtListView | null> = new Array(page.length).fill(null);
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < page.length) {
        const index = nextIndex++;
        views[index] = await this.listView(page[index]!).catch(() => null);
      }
    };
    await Promise.all(Array.from({ length: Math.min(LIST_VIEW_CONCURRENCY, page.length) }, worker));
    const lists = views.filter((view): view is AtListView => view !== null);
    const next = offset + page.length;
    return next < uris.length ? { lists, cursor: String(next) } : { lists };
  }

  /** A list view from the cached membership, or from the list record read from its owner's repo. */
  private async listView(listUri: string): Promise<AtListView | null> {
    const parsed = parseListUri(listUri);
    if (!parsed) return null;
    const cached = this.deps.lists?.cached(listUri) ?? null;
    let cid: string | null;
    let name: string | null;
    let purpose: string | null;
    let indexedAt: string;
    let listItemCount: number | undefined;
    if (cached) {
      if (!cached.exists) return null;
      ({ cid, name, purpose } = cached);
      indexedAt = cached.fetchedAt;
      if (cached.isModlist && cached.complete) listItemCount = cached.memberCounts.size;
    } else {
      if (!this.deps.listRecords) return null;
      const record = await this.deps.listRecords.getRecord(parsed.ownerDid, AT_LIST_COLLECTION, parsed.rkey);
      if (!record) return null;
      cid = record.cid;
      name = typeof record.value['name'] === 'string' ? (record.value['name'] as string).slice(0, 640) : null;
      purpose = typeof record.value['purpose'] === 'string' ? (record.value['purpose'] as string) : null;
      const createdAt = typeof record.value['createdAt'] === 'string' ? Date.parse(record.value['createdAt'] as string) : Number.NaN;
      indexedAt = new Date(Number.isFinite(createdAt) ? createdAt : this.now().getTime()).toISOString();
    }
    if (!cid || !name || !purpose) return null;
    return {
      uri: parsed.uri,
      cid,
      creator: { did: parsed.ownerDid, handle: await this.handle(parsed.ownerDid) },
      name,
      purpose,
      ...(listItemCount !== undefined ? { listItemCount } : {}),
      indexedAt,
      viewer: { muted: true },
    };
  }

  private async resolveListInput(resolveList: (list: string) => Promise<string>, list: unknown): Promise<string> {
    if (typeof list !== 'string' || !list.trim()) throw new AtMuteError(400, 'InvalidRequest', 'list is required');
    try {
      return await resolveList(list.trim());
    } catch (error) {
      const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 400;
      throw new AtMuteError(status >= 500 ? 502 : 400, 'InvalidRequest', error instanceof Error ? error.message : String(error));
    }
  }

  private requireLists(): { resolveList: (list: string) => Promise<string>; lists: NonNullable<AtMuteServiceDeps['lists']> } {
    if (!this.deps.resolveList || !this.deps.lists) {
      throw new AtMuteError(501, 'MethodNotImplemented', 'Mute lists are not available on this server');
    }
    return { resolveList: this.deps.resolveList, lists: this.deps.lists };
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private async handle(did: string): Promise<string> {
    const local = await this.deps.identityRepo.getByAtprotoDid(did).catch(() => null);
    if (local?.atprotoHandle) return local.atprotoHandle;
    const resolved = this.deps.handleOf ? await this.deps.handleOf(did).catch(() => null) : null;
    return resolved || 'handle.invalid';
  }

  private async resolve(actor: unknown): Promise<string> {
    if (typeof actor !== 'string' || !actor.trim()) throw new AtMuteError(400, 'InvalidRequest', 'actor is required');
    try {
      return await this.deps.resolveActor(actor.trim());
    } catch (error) {
      const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 400;
      throw new AtMuteError(status >= 500 ? 502 : 400, 'InvalidRequest', error instanceof Error ? error.message : String(error));
    }
  }

  private async requireCaller(caller: AtMuteCaller): Promise<IdentityBinding & { atprotoDid: string }> {
    const binding = isValidDid(caller.did) ? await this.deps.identityRepo.getByAtprotoDid(caller.did) : null;
    if (!binding?.atprotoDid || binding.atprotoDid !== caller.did) {
      throw new AtMuteError(404, 'AccountNotFound', 'No ATProto account is bound to this session');
    }
    if (!isLocallyHostedBinding(binding)) {
      // A binding left over from retired linking: refused, as everywhere else.
      throw new AtMuteError(400, 'InvalidRequest', 'Linked accounts are no longer supported; migrate the account into this server');
    }
    return binding as IdentityBinding & { atprotoDid: string };
  }

  private limit(value: unknown): number {
    const parsed = typeof value === 'string' ? Number.parseInt(value, 10) : typeof value === 'number' ? value : 50;
    if (!Number.isInteger(parsed) || parsed < 1) return 50;
    return Math.min(parsed, 100);
  }

  private offset(value: unknown): number {
    if (typeof value !== 'string' || value === '') return 0;
    if (!/^\d{1,6}$/u.test(value)) throw new AtMuteError(400, 'InvalidRequest', 'Invalid cursor');
    return Number.parseInt(value, 10);
  }
}
