/**
 * Permissioned spaces, authority side (spaces step 3): our accounts governing spaces of their own, as the reference
 * PDS serves them (pds/src/api/com/atproto/space, pds/src/space-policy). The state lives in each Pod's own file
 * (activity-pods lib/atproto-repo/space-authority.mts), reached through the repository service; this is the protocol:
 *
 *  - The authority, with its own session: createSpace, getSpace, updateSpace, deleteSpace, removeWriter, and for a
 *    memberspace putMembers, removeMembers, listMembers. A change that publishes the policy or member list is a commit
 *    to the authority's own repo in the space; the authority is its own space host, so its writer set records it
 *    directly.
 *  - A member's host, after a write (com.atproto.space.notifyRepoUpdate, under a service token from the member):
 *    iss must be the repo, aud the authority or its #atproto_pds; the write is authorized by the policy (the authority
 *    always; a memberspace member with write, or anyone under publicWrite unless a member without write; a managed
 *    space's managing app decides) before the writer set records it.
 *  - A syncing service (com.atproto.space.authorizeSpaceSync, no account session): a delegation token from the
 *    account it reads for (single use), the account and the app checked against the policy, then a credential bound
 *    to its P-256 key, signed in the Pod by the authority. A refusal answers SpaceNotFound, so a refusal discloses
 *    nothing. A notify registration is confirmed by the endpoint echoing a challenge before it is kept, renewed by
 *    each authorization, and withdrawn by a refusal. A deleted space answers SpaceDeleted to anyone.
 *  - listWriters, under a credential whose audience is the authority.
 *  - Writer-set changes and deletions go to the registered syncers (SpaceSyncers).
 *
 * A memberspace that names allowedApps admits an app only with its client attestation (ClientAttestationVerifier):
 * a JWT signed with the app's own OAuth client key, which shows which app is asking.
 */

import { spaceHostAud, verifySpaceToken } from '@atproto/space';
import type { Redis } from 'ioredis';
import { ClientAttestationError, type ClientAttestationVerifier } from './ClientAttestationVerifier.js';
import { randomBytes } from 'node:crypto';
import { fetch as undiciFetch } from 'undici';
import { parsePublicHttpUrl, publicDispatcher } from '../../utils/safeHttp.js';
import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import type { IdentityBindingRepository } from '../../core-domain/identity/IdentityBindingRepository.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import { isExternalAtprotoBinding } from '../identity/ExternalAccountMode.js';
import { PodRepoError, type PodRepoClient, type PodSpaceMethod } from '../repo/PodRepoClient.js';
import type { SpaceCredentialRevoker } from './SpaceCredentialRevoker.js';
import { SpaceAuthError, atprotoDidKey, type SpaceCredentials, type VerifiedSpaceCredential } from './SpaceCredentials.js';
import { DeliveryError, postXrpc, type SpaceSyncers, type SyncerRegistration, type WriterSetUpdate } from './SpaceSyncers.js';

export const NOTIFY_REPO_UPDATE_LXM = 'com.atproto.space.notifyRepoUpdate';
export const MANAGEDSPACE_CHECK_LXM = 'com.atproto.managedspace.checkAccess';
const DELEGATION_JTI_PREFIX = 'at:space:deljti:';
const NOTIFY_RATE_PREFIX = 'at:space:notifyrate:';
/** Per writer, as the reference PDS limits notifyRepoUpdate: only a repo writing heavily is refused; its host retries. */
const NOTIFY_RATE_PER_HOUR = 1500;
const DID_RE = /^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?:%3A[0-9]{1,5})?)$/;
const SPACE_RE = /^at:space\/(did:[a-z]+:[a-zA-Z0-9._:%-]{1,2000})\/[^/\s]+\/[^/\s]+$/;
const P256_DID_KEY_RE = /^did:key:zDn[1-9A-HJ-NP-Za-km-z]{44,46}$/;
const TID_RE = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;
const BASE64_DIGEST_RE = /^[A-Za-z0-9+/]{43}=$/;

export const AT_SPACE_AUTHORITY_POST_ROUTES = [
  '/xrpc/com.atproto.space.createSpace',
  '/xrpc/com.atproto.space.updateSpace',
  '/xrpc/com.atproto.space.deleteSpace',
  '/xrpc/com.atproto.space.removeWriter',
  '/xrpc/com.atproto.memberspace.putMembers',
  '/xrpc/com.atproto.memberspace.removeMembers',
] as const;
export const AT_SPACE_AUTHORITY_GET_ROUTES = ['/xrpc/com.atproto.space.getSpace', '/xrpc/com.atproto.memberspace.listMembers'] as const;

type Policy =
  | { $type: 'com.atproto.personalspace.policy' }
  | { $type: 'com.atproto.memberspace.policy'; publicRead?: boolean; publicWrite?: boolean; allowedApps?: string[] }
  | { $type: 'com.atproto.managedspace.policy'; managingApp: string };

export interface SpaceAuthorityResult {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface SpaceAuthorityOptions {
  podRepo: Pick<PodRepoClient, 'spaceCall'>;
  identityRepo: Pick<IdentityBindingRepository, 'getByAtprotoDid'>;
  credentials: Pick<SpaceCredentials, 'verifyServiceToken'>;
  syncers: Pick<SpaceSyncers, 'forward' | 'notifySyncers'>;
  redis: Pick<Redis, 'set' | 'incr' | 'pexpire'>;
  /** The DID document of a DID, or null; `fresh` asks past any cache. */
  resolveDidDocument(did: string, fresh: boolean): Promise<Record<string, unknown> | null>;
  /** Signs a space credential for one of the authority's own spaces (in the Pod). */
  signCredential(req: { canonicalAccountId: string; did: string; space: string; keyId: string }): Promise<{ token: string; exp: number }>;
  /** Signs a service token (in the Pod), here for a managed space's checkAccess. */
  signServiceAuth(req: { canonicalAccountId: string; did: string; aud: string; lxm: string }): Promise<{ token: string }>;
  /** Which app is asking, for a memberspace that names allowedApps. Omitted: such a space admits no app. */
  attestations?: Pick<ClientAttestationVerifier, 'verify'>;
  /** Lets go of the blobs a deleted space's records held (AtSpaceXrpc.applyBlobs). */
  releaseBlobs?(did: string, change: unknown): Promise<void>;
  /** Takes back credentials early when a member loses read or the space's rules change. */
  revoker?: Pick<SpaceCredentialRevoker, 'recordIssued' | 'revoke'>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

export class SpaceHostError extends Error {
  public constructor(
    public readonly status: number,
    public readonly error: string,
    message: string,
  ) {
    super(message);
    this.name = 'SpaceHostError';
  }
}

const invalid = (message: string, error = 'InvalidRequest') => new SpaceHostError(400, error, message);
const spaceNotFound = () => invalid('Space not found', 'SpaceNotFound');

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function json(status: number, body: unknown): SpaceAuthorityResult {
  return { status, headers: { 'content-type': 'application/json' }, body };
}

function authorityOf(space: unknown): string {
  const authority = typeof space === 'string' ? SPACE_RE.exec(space)?.[1] : undefined;
  if (!authority) throw invalid('space must be a space reference', 'InvalidSpaceUri');
  return authority;
}

function bytesField(value: unknown): string | undefined {
  if (value && typeof value === 'object' && typeof (value as { $bytes?: unknown }).$bytes === 'string') {
    return (value as { $bytes: string }).$bytes;
  }
  return undefined;
}

export class SpaceAuthority {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  public constructor(private readonly options: SpaceAuthorityOptions) {
    this.fetchImpl = options.fetchImpl ?? (undiciFetch as unknown as typeof fetch);
    this.now = options.now ?? Date.now;
  }

  public static handles(route: string): boolean {
    return (
      (AT_SPACE_AUTHORITY_POST_ROUTES as readonly string[]).includes(route) ||
      (AT_SPACE_AUTHORITY_GET_ROUTES as readonly string[]).includes(route)
    );
  }

  public failure(route: string, error: unknown): SpaceAuthorityResult {
    if (error instanceof SpaceHostError || error instanceof SpaceAuthError) {
      return json(error.status, { error: error.error, message: error.message });
    }
    if (error instanceof PodRepoError) {
      const status = error.status >= 500 ? (error.status === 503 ? 503 : 502) : error.status === 404 ? 400 : error.status;
      const name = error.status >= 500 ? 'InternalServerError' : error.error;
      return json(status, { error: name, message: error.status >= 500 ? 'The repository is not available' : error.message });
    }
    this.options.logger?.warn('Space host request failed', { route, reason: (error as Error).message });
    return json(500, { error: 'InternalServerError', message: 'Internal server error' });
  }

  /** The binding of a space authority hosted here, or SpaceNotFound. `active`: also refuse taken down or deactivated. */
  private async hostedAuthority(did: string, active: boolean): Promise<IdentityBinding> {
    const binding = await this.options.identityRepo.getByAtprotoDid(did);
    if (!binding || isExternalAtprotoBinding(binding) || !binding.canonicalAccountId) throw spaceNotFound();
    if (active && binding.status === 'suspended') throw invalid(`Repo has been takendown: ${did}`, 'RepoTakendown');
    if (active && binding.status === 'deactivated') throw invalid(`Repo has been deactivated: ${did}`, 'RepoDeactivated');
    return binding;
  }

  private async suspended(did: string): Promise<boolean> {
    const binding = await this.options.identityRepo.getByAtprotoDid(did);
    return !binding || binding.status === 'suspended' || binding.status === 'deactivated';
  }

  // -------------------------------------------------------------------------
  // The authority's own methods, with its session (binding checked by the caller)
  // -------------------------------------------------------------------------

  public async owner(route: string, input: Record<string, unknown>, session: AtSessionContext): Promise<SpaceAuthorityResult> {
    const did = session.did;
    const call = (method: PodSpaceMethod, body: Record<string, unknown>) =>
      this.options.podRepo.spaceCall(did, method, body);

    if (route === '/xrpc/com.atproto.space.createSpace') {
      const result = await call('spaceCreate', {
        spaceType: input['spaceType'],
        ...(input['skey'] !== undefined ? { skey: input['skey'] } : {}),
        policy: input['policy'],
      });
      await this.recordOwnCommit(did, result['commit']);
      return json(200, { space: result['space'] });
    }

    const space = str(input['space']);
    if (!space) throw invalid('space is required', 'InvalidSpaceUri');
    if (authorityOf(space) !== did) throw invalid('Not the space authority', 'NotAuthorized');

    switch (route) {
      case '/xrpc/com.atproto.space.getSpace': {
        const result = await call('spaceGet', { space });
        return json(200, { space: result['space'], policy: result['policy'] });
      }
      case '/xrpc/com.atproto.space.updateSpace': {
        const result = await call('spaceUpdate', { space, policy: input['policy'] });
        await this.recordOwnCommit(did, result['commit']);
        // New rules: every outstanding credential was issued under the old ones, so holders authorize again.
        await this.revokeCredentials(session, space);
        return json(200, {});
      }
      case '/xrpc/com.atproto.space.deleteSpace': {
        const result = await call('spaceDelete', { space });
        await this.options.releaseBlobs?.(did, result['blobs']);
        await this.revokeCredentials(session, space);
        const registrations = Array.isArray(result['registrations'])
          ? (result['registrations'] as SyncerRegistration[])
          : [];
        if (result['deleted'] === true && registrations.length > 0) {
          void this.options.syncers.notifySyncers(space, registrations, { kind: 'spaceDeleted' });
        }
        return json(200, {});
      }
      case '/xrpc/com.atproto.space.removeWriter': {
        const repo = str(input['repo']);
        if (!repo || !DID_RE.test(repo)) throw invalid('repo must be a DID');
        const result = await call('spaceRemoveWriter', { space, repo });
        await this.fanOut(did, space, result['entry']);
        await this.revokeCredentials(session, space, [repo]);
        return json(200, {});
      }
      case '/xrpc/com.atproto.memberspace.putMembers':
      case '/xrpc/com.atproto.memberspace.removeMembers': {
        const result =
          route === '/xrpc/com.atproto.memberspace.putMembers'
            ? await call('spacePutMembers', { space, members: input['members'] })
            : await call('spaceRemoveMembers', { space, dids: input['dids'] });
        for (const removed of Array.isArray(result['removedWriters']) ? (result['removedWriters'] as unknown[]) : []) {
          await this.fanOut(did, space, removed);
        }
        await this.recordOwnCommit(did, result['commit']);
        // A removed member, or one put without read, keeps no credential it was issued.
        const lostRead =
          route === '/xrpc/com.atproto.memberspace.removeMembers'
            ? (Array.isArray(input['dids']) ? (input['dids'] as unknown[]) : []).filter((d): d is string => typeof d === 'string')
            : (Array.isArray(input['members']) ? (input['members'] as { did?: unknown; read?: unknown }[]) : [])
                .filter((m) => m && m.read !== true && typeof m.did === 'string')
                .map((m) => m.did as string);
        if (lostRead.length > 0) await this.revokeCredentials(session, space, lostRead);
        return json(200, {});
      }
      case '/xrpc/com.atproto.memberspace.listMembers': {
        const result = await call('spaceListMembers', {
          space,
          ...(str(input['limit']) ? { limit: str(input['limit']) } : {}),
          ...(str(input['cursor']) ? { cursor: str(input['cursor']) } : {}),
        });
        return json(200, {
          ...(typeof result['cursor'] === 'string' ? { cursor: result['cursor'] } : {}),
          members: Array.isArray(result['members']) ? result['members'] : [],
        });
      }
      default:
        throw new SpaceHostError(404, 'MethodNotImplemented', 'Method not implemented');
    }
  }

  /** Take back outstanding credentials (for `members`, or all); a failure is logged, never fails the change. */
  public async revokeCredentials(
    authority: { did: string; canonicalAccountId: string },
    space: string,
    members?: readonly string[],
  ): Promise<void> {
    if (!this.options.revoker) return;
    try {
      await this.options.revoker.revoke({ did: authority.did, canonicalAccountId: authority.canonicalAccountId }, space, members);
    } catch (error) {
      this.options.logger?.warn('Space credential revocation failed', { space, reason: (error as Error).message });
    }
  }

  /**
   * A commit to the authority's own repo in its space (published policy or members): the authority is its own space
   * host, so its writer set records it at once, and the syncers are told.
   */
  public async recordOwnCommit(did: string, commit: unknown): Promise<void> {
    if (!commit || typeof commit !== 'object') return;
    const { space, repo, rev, data } = commit as { space?: unknown; repo?: unknown; rev?: unknown; data?: unknown };
    if (typeof space !== 'string' || repo !== did || typeof rev !== 'string' || typeof data !== 'string') return;
    await this.recordWrite(did, { space, repo: did, repoRev: rev, data });
  }

  /** Record an authorized write in the writer set and tell the syncers. */
  private async recordWrite(authority: string, write: { space: string; repo: string; repoRev: string; data: string }) {
    const result = await this.options.podRepo.spaceCall(authority, 'spaceRecordWriter', write);
    await this.fanOut(authority, write.space, result['entry']);
  }

  /** Tell the space's registered syncers about a writer-set change (in the background; never throws). */
  private async fanOut(authority: string, space: string, entry: unknown): Promise<void> {
    if (!entry || typeof entry !== 'object') return;
    const update = entry as WriterSetUpdate;
    if (typeof update.repo !== 'string' || typeof update.spaceRev !== 'string') return;
    const run = async () => {
      if (await this.suspended(authority)) return;
      const targets = await this.options.podRepo.spaceCall(authority, 'spaceClaimNotifyTargets', { space });
      const active = Array.isArray(targets['active']) ? (targets['active'] as SyncerRegistration[]) : [];
      const lapsed = Array.isArray(targets['lapsed']) ? (targets['lapsed'] as SyncerRegistration[]) : [];
      if (active.length === 0 && lapsed.length === 0) return;
      await this.options.syncers.forward(space, update, { active, lapsed });
    };
    void run().catch((error: unknown) =>
      this.options.logger?.warn('Space update fan-out failed', { space, reason: (error as Error).message }),
    );
  }

  // -------------------------------------------------------------------------
  // com.atproto.space.notifyRepoUpdate, from a member's host (or, for a member hosted here, the notifier)
  // -------------------------------------------------------------------------

  public async notifyRepoUpdate(
    body: Record<string, unknown>,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<SpaceAuthorityResult> {
    const auth = (Array.isArray(headers['authorization']) ? headers['authorization'][0] : headers['authorization'])?.trim() ?? '';
    const token = /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
    if (!token) throw new SpaceAuthError(401, 'AuthMissing', 'A service token is required');
    const { iss, aud } = await this.options.credentials.verifyServiceToken(token, NOTIFY_REPO_UPDATE_LXM);
    const space = str(body['space']);
    const authority = authorityOf(space);
    // iss is the signer: a host cannot notify for another account.
    if (iss !== body['repo']) throw new SpaceHostError(403, 'Forbidden', 'Notification iss does not match the repo');
    const hour = Math.floor(this.now() / 3_600_000);
    const rateKey = `${NOTIFY_RATE_PREFIX}${iss} ${hour}`;
    const count = await this.options.redis.incr(rateKey);
    if (count === 1) await this.options.redis.pexpire(rateKey, 3_600_000);
    if (count > NOTIFY_RATE_PER_HOUR) throw new SpaceHostError(429, 'RateLimitExceeded', 'Too many notifications from this repo');
    if (aud !== authority && aud !== `${authority}#atproto_pds`) {
      throw new SpaceHostError(403, 'Forbidden', 'Notification aud does not match the space authority');
    }
    await this.processRepoUpdate({
      space: space as string,
      repo: iss,
      repoRev: body['repoRev'],
      data: bytesField(body['data']),
    });
    return json(200, {});
  }

  /** Authorize and record a member's newer repo state; used for members hosted here without a network hop. */
  public async processRepoUpdate(input: { space: string; repo: string; repoRev: unknown; data: unknown }): Promise<void> {
    const authority = authorityOf(input.space);
    // The writer state stays current while the authority is suspended, as the reference PDS keeps it.
    const binding = await this.hostedAuthority(authority, false);
    if (typeof input.repoRev !== 'string' || !TID_RE.test(input.repoRev)) throw invalid('repoRev must be a TID');
    if (typeof input.data !== 'string' || !BASE64_DIGEST_RE.test(input.data)) throw invalid('data must be a SHA-256 digest');
    const { policy } = await this.spaceState(authority, input.space);
    const authorized = await this.authorizeRepo({
      binding,
      space: input.space,
      policy,
      repo: input.repo,
      access: 'write',
    });
    if (!authorized) throw new SpaceHostError(403, 'Forbidden', 'Repo is not authorized to write to the space');
    await this.recordWrite(authority, {
      space: input.space,
      repo: input.repo,
      repoRev: input.repoRev,
      data: input.data,
    });
  }

  private async spaceState(authority: string, space: string): Promise<{ policy: Policy }> {
    const result = await this.options.podRepo.spaceCall(authority, 'spaceGet', { space });
    const policy = result['policy'] as Policy | undefined;
    if (!policy || typeof policy !== 'object') throw spaceNotFound();
    return { policy };
  }

  /** Whether the policy authorizes an account (absent: no delegation token) to read or write. */
  private async authorizeRepo(opts: {
    binding: IdentityBinding;
    space: string;
    policy: Policy;
    repo?: string;
    access: 'read' | 'write';
    clientId?: string;
  }): Promise<boolean> {
    const { space, policy, repo, access } = opts;
    const authority = authorityOf(space);
    // The authority is always authorized: it alone can reconfigure the space, so it cannot lock itself out.
    if (repo === authority) return true;
    switch (policy.$type) {
      case 'com.atproto.personalspace.policy':
        return false;
      case 'com.atproto.memberspace.policy': {
        if (access === 'read' && policy.publicRead === true) return true;
        if (!repo) return false;
        const { member } = (await this.options.podRepo.spaceCall(authority, 'spaceGetMember', {
          space,
          member: repo,
        })) as { member?: { read: boolean; write: boolean } | null };
        if (access === 'read') return member?.read === true;
        // A member without write access stays excluded even under publicWrite.
        if (member) return member.write === true;
        return policy.publicWrite === true;
      }
      case 'com.atproto.managedspace.policy': {
        const managed = await this.checkManagedAccess(opts.binding, space, policy.managingApp, repo, opts.clientId);
        return managed[access];
      }
      default:
        return false;
    }
  }

  /**
   * Ask a managed space's managing app (com.atproto.managedspace.checkAccess). Without an answer this fails rather
   * than deciding: failing open would hand out access to the spaces that asked for the strictest gate, and denying
   * would be taken as a loss of access.
   */
  private async checkManagedAccess(
    binding: IdentityBinding,
    space: string,
    managingApp: string,
    repo: string | undefined,
    clientId: string | undefined,
  ): Promise<{ read: boolean; write: boolean }> {
    try {
      const [did, serviceId] = managingApp.split('#');
      const doc = did && serviceId ? await this.options.resolveDidDocument(did, false) : null;
      const endpoint = serviceEndpoint(doc, `#${serviceId}`);
      if (!endpoint) throw new Error('Could not resolve managing app');
      const { token } = await this.options.signServiceAuth({
        canonicalAccountId: binding.canonicalAccountId,
        did: binding.atprotoDid as string,
        aud: managingApp,
        lxm: MANAGEDSPACE_CHECK_LXM,
      });
      const url = new URL('/xrpc/com.atproto.managedspace.checkAccess', endpoint);
      url.searchParams.set('space', space);
      if (repo) url.searchParams.set('repo', repo);
      if (clientId) url.searchParams.set('clientId', clientId);
      const answer = await getJson(this.fetchImpl, url, { authorization: `Bearer ${token}` }, !!this.options.fetchImpl);
      const read = (answer as { read?: unknown } | null)?.read;
      const write = (answer as { write?: unknown } | null)?.write;
      if (typeof read !== 'boolean' || typeof write !== 'boolean') throw new Error('Malformed checkAccess answer');
      return { read, write };
    } catch (error) {
      this.options.logger?.warn('Managing app check failed', { space, managingApp, reason: (error as Error).message });
      throw new SpaceHostError(502, 'UpstreamFailure', 'Managing app did not answer');
    }
  }

  // -------------------------------------------------------------------------
  // com.atproto.space.authorizeSpaceSync, from a syncing service
  // -------------------------------------------------------------------------

  public async authorizeSpaceSync(body: Record<string, unknown>): Promise<SpaceAuthorityResult> {
    const space = str(body['space']);
    const authority = authorityOf(space);
    const credentialKey = body['credentialKey'];
    if (typeof credentialKey !== 'string' || !P256_DID_KEY_RE.test(credentialKey)) {
      throw invalid('credentialKey must be a P-256 did:key');
    }
    const binding = await this.hostedAuthority(authority, true);
    const notify = this.notifyInput(body['notify']);
    const state = (await this.options.podRepo.spaceCall(authority, 'spaceSyncState', {
      space,
      ...(notify ? notify : {}),
    })) as { deleted?: boolean; policy?: Policy; spaceRev?: string; registered?: boolean };
    // The durable signal that a space is gone, answered whatever the request's authorization.
    if (state.deleted === true) throw invalid('Space has been deleted', 'SpaceDeleted');
    if (!state.policy) throw spaceNotFound();

    let repo: string | undefined;
    const delegationToken = body['delegationToken'];
    if (delegationToken !== undefined) {
      if (typeof delegationToken !== 'string') throw invalid('delegationToken must be a string', 'InvalidDelegationToken');
      const delegation = await this.verifyDelegation(delegationToken);
      if (delegation.space !== space) {
        throw invalid('Delegation token subject does not match requested space', 'InvalidDelegationToken');
      }
      repo = delegation.repo;
    }
    // Which app is asking: checked whatever the policy, as the reference PDS does, so a bad attestation is refused.
    let clientId: string | undefined;
    const attestation = body['clientAttestation'];
    if (attestation !== undefined) {
      if (typeof attestation !== 'string') throw invalid('clientAttestation must be a string', 'InvalidClientAttestation');
      if (!this.options.attestations) {
        throw invalid('Client attestations are not accepted here', 'InvalidClientAttestation');
      }
      try {
        clientId = await this.options.attestations.verify(attestation, spaceHostAud(authority as `did:${string}:${string}`));
      } catch (error) {
        if (error instanceof ClientAttestationError) throw invalid(error.message, 'InvalidClientAttestation');
        throw error;
      }
    }

    try {
      // A managed space's managing app is told which app is asking, as the reference PDS does (authorizeCredential).
      const authorized = await this.authorizeRepo({
        binding,
        space: space as string,
        policy: state.policy,
        repo,
        access: 'read',
        ...(clientId ? { clientId } : {}),
      });
      // An account the policy refuses is answered as though the space does not exist.
      if (!authorized) throw spaceNotFound();
      const policy = state.policy;
      // A memberspace that names allowedApps admits only those apps, each shown by its attestation.
      if (
        policy.$type === 'com.atproto.memberspace.policy' &&
        Array.isArray(policy.allowedApps) &&
        (clientId === undefined || !policy.allowedApps.includes(clientId))
      ) {
        throw invalid('Application not authorized for this space', 'AppNotAuthorized');
      }
    } catch (error) {
      // A refusal withdraws the registration it carries; a failure to decide leaves it in place.
      if (notify && error instanceof SpaceHostError && error.status === 400) {
        await this.options.podRepo
          .spaceCall(authority, 'spacePutNotifyRegistration', { space, ...notify, remove: true })
          .catch(() => undefined);
      }
      throw error;
    }

    if (notify && state.registered !== true) await this.confirmRegistration(space as string, notify);
    const { token: credential, exp } = await this.options.signCredential({
      canonicalAccountId: binding.canonicalAccountId,
      did: authority,
      space: space as string,
      keyId: credentialKey,
    });
    await this.options.revoker?.recordIssued(space as string, repo, credential, exp).catch((error: unknown) =>
      this.options.logger?.warn('Space credential not recorded for revocation', { space, reason: (error as Error).message }),
    );
    if (notify) {
      // Renewed by each authorization, so a syncer that keeps reauthorizing stays registered.
      await this.options.podRepo.spaceCall(authority, 'spacePutNotifyRegistration', {
        space,
        ...notify,
        expiresAt: new Date(exp * 1000).toISOString(),
      });
    }
    // Read after registering, so any update past this revision is notified.
    const after = (await this.options.podRepo.spaceCall(authority, 'spaceSyncState', { space })) as {
      spaceRev?: string;
    };
    return json(200, { credential, ...(typeof after.spaceRev === 'string' ? { spaceRev: after.spaceRev } : {}) });
  }

  private notifyInput(value: unknown): SyncerRegistration | null {
    if (value === undefined) return null;
    const notify = (value ?? {}) as Record<string, unknown>;
    const endpoint = notify['endpoint'];
    const token = notify['token'];
    if (typeof endpoint !== 'string' || endpoint.length > 2048 || !/^https:\/\/\S+$/.test(endpoint)) {
      throw invalid('notify.endpoint must be an https URL');
    }
    if (typeof token !== 'string' || token.length < 1 || token.length > 512) throw invalid('notify.token is required');
    return { endpoint, token };
  }

  /** The endpoint must recognize the token as one it issued for this space, and echo back a random challenge. */
  private async confirmRegistration(space: string, notify: SyncerRegistration): Promise<void> {
    const challenge = randomBytes(16).toString('hex');
    try {
      const answer = await postXrpc(
        this.fetchImpl,
        notify.endpoint,
        'com.atproto.space.confirmRegistration',
        { space, token: notify.token, challenge },
        !!this.options.fetchImpl,
      );
      if ((answer as { challenge?: unknown } | null)?.challenge === challenge) return;
    } catch (error) {
      this.options.logger?.warn('Space sync registration not confirmed', {
        space,
        endpoint: notify.endpoint,
        reason: (error as Error).message,
      });
    }
    throw invalid('Notify endpoint did not confirm the registration', 'RegistrationNotConfirmed');
  }

  /** A delegation token (com.atproto.space.getDelegationToken from the account's host), used once. */
  private async verifyDelegation(token: string): Promise<{ repo: string; space: string }> {
    const bad = (message: string) => invalid(message, 'InvalidDelegationToken');
    if (token.length > 8192) throw bad('Malformed delegation token');
    let payload: { iss: string; sub: string; aud?: string; jti: string; exp: number };
    try {
      ({ payload } = await verifySpaceToken('delegation', token, {
        getSigningKey: async (iss: string, fresh: boolean) => {
          const bare = iss.split('#', 1)[0] as string;
          if (!DID_RE.test(bare)) throw new Error('delegation token issuer is not a DID');
          const key = atprotoDidKey(await this.options.resolveDidDocument(bare, fresh));
          if (!key) throw new Error(`Missing or bad key (#atproto) in DID document: ${bare}`);
          return key;
        },
      }));
    } catch (error) {
      throw bad((error as Error).message);
    }
    const authority = SPACE_RE.exec(payload.sub)?.[1];
    if (!authority) throw bad('delegation token subject is not a space');
    // We answer for many authorities: the audience is derived from the subject.
    if (payload.aud !== `${authority}#atproto_pds`) throw bad('delegation token audience does not match the space authority');
    if (!DID_RE.test(payload.iss)) throw bad('delegation token issuer is not a DID');
    const ttlMs = Math.max(1, payload.exp * 1000 + 5_000 - this.now());
    const fresh = await this.options.redis.set(`${DELEGATION_JTI_PREFIX}${payload.iss} ${payload.jti}`, '1', 'PX', ttlMs, 'NX');
    if (fresh !== 'OK') throw bad('delegation token has already been used');
    return { repo: payload.iss, space: payload.sub };
  }

  // -------------------------------------------------------------------------
  // com.atproto.space.listWriters, under a credential whose audience is the authority
  // -------------------------------------------------------------------------

  public async listWriters(query: Record<string, unknown>, credential: VerifiedSpaceCredential): Promise<SpaceAuthorityResult> {
    const space = str(query['space']);
    const authority = authorityOf(space);
    if (credential.audience !== authority) {
      throw new SpaceAuthError(401, 'BadSpaceAudience', 'space audience does not match the request');
    }
    if (credential.space !== space) throw invalid('Credential is not scoped to this space', 'InvalidCredential');
    await this.hostedAuthority(authority, true);
    const result = await this.options.podRepo.spaceCall(authority, 'spaceListWriters', {
      space,
      ...(str(query['limit']) ? { limit: str(query['limit']) } : {}),
      ...(str(query['cursor']) ? { cursor: str(query['cursor']) } : {}),
    });
    const repos = Array.isArray(result['repos']) ? (result['repos'] as WriterSetUpdate[]) : [];
    return json(200, {
      ...(typeof result['cursor'] === 'string' ? { cursor: result['cursor'] } : {}),
      repos: repos.map((entry) =>
        entry.removed
          ? { $type: 'com.atproto.space.defs#repoRemoved', repo: entry.repo, spaceRev: entry.spaceRev }
          : {
              $type: 'com.atproto.space.defs#repoWrite',
              repo: entry.repo,
              repoRev: entry.repoRev,
              data: { $bytes: entry.data },
              spaceRev: entry.spaceRev,
            },
      ),
    });
  }
}

/** A DID document's service endpoint by id (#serviceId), or null. */
function serviceEndpoint(doc: Record<string, unknown> | null, id: string): string | null {
  const services = Array.isArray(doc?.['service']) ? (doc['service'] as unknown[]) : [];
  const docId = typeof doc?.['id'] === 'string' ? (doc['id'] as string) : '';
  for (const service of services) {
    if (!service || typeof service !== 'object') continue;
    const entry = service as Record<string, unknown>;
    if (entry['id'] !== id && entry['id'] !== `${docId}${id}`) continue;
    return typeof entry['serviceEndpoint'] === 'string' ? entry['serviceEndpoint'] : null;
  }
  return null;
}

async function getJson(fetchImpl: typeof fetch, url: URL, headers: Record<string, string>, injected: boolean): Promise<unknown> {
  const base = parsePublicHttpUrl(url.toString());
  if (!base || base.protocol !== 'https:') throw new DeliveryError('The managing app is not a public HTTPS address', false);
  const privateAllowed = process.env['ALLOW_PRIVATE_PREVIEW_FETCHES'] === '1';
  const response = (await fetchImpl(url.toString(), {
    method: 'GET',
    headers: { accept: 'application/json', ...headers },
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
    ...(privateAllowed || injected ? {} : { dispatcher: publicDispatcher() }),
  } as RequestInit)) as Response;
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new DeliveryError(`The managing app answered ${response.status}`, response.status >= 500);
  }
  const length = Number(response.headers.get('content-length') ?? '0');
  if (length > 64 * 1024) {
    await response.body?.cancel().catch(() => undefined);
    throw new DeliveryError('The managing app answered too much', false);
  }
  const text = await response.text();
  if (text.length > 64 * 1024) throw new DeliveryError('The managing app answered too much', false);
  return JSON.parse(text) as unknown;
}
