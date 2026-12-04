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
 * Internal Pod routes used (ACTIVITYPODS_URL, bearer ACTIVITYPODS_TOKEN):
 *   POST /api/internal/atproto-moderation/mutes         { canonicalAccountId }      -> { dids: string[] }
 *   POST /api/internal/atproto-moderation/mutes/add     { canonicalAccountId, did } -> { created }
 *   POST /api/internal/atproto-moderation/mutes/remove  { canonicalAccountId, did } -> { deleted }
 */

import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import { isSecureOrTrustedInternalUrl } from '../../utils/internalAuthority.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';
import { isLocallyHostedBinding } from './AtBlockRelationService.js';

export const AT_POD_MUTES_PATH = '/api/internal/atproto-moderation/mutes';
const MAX_MUTES = 10_000;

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

  private async post(path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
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
    if (!response.ok) {
      throw new AtMuteError(502, 'UpstreamFailure', `ActivityPods refused the mutes request (${response.status})`);
    }
    return body;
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

export interface AtMuteServiceDeps {
  pod: AtPodMuteClient;
  identityRepo: { getByAtprotoDid(did: string): Promise<IdentityBinding | null> };
  /** A DID as given, or the DID of a handle that resolves both ways (AtBlockWriteService.resolveSubjectDid). */
  resolveActor: (actor: string) => Promise<string>;
  /** The verified handle of a DID, or null. */
  handleOf?: (did: string) => Promise<string | null>;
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
