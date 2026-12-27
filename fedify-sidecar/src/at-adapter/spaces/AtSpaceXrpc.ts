/**
 * com.atproto.space.* for our own accounts as members of spaces (spaces step 2b), as the reference PDS serves them
 * (pds/src/api/com/atproto/space): the account writes and reads its own repo in a space. The repos live in each Pod
 * (activity-pods lib/atproto-repo/space-repo.mts), reached through the repository service; a write is followed by
 * com.atproto.space.notifyRepoUpdate to the space host (SpaceRepoNotifier).
 *
 * The account itself reaches its repo with its own session; other members read it with a space credential from the
 * authority. The spaces our accounts govern (createSpace and the rest, notifyRepoUpdate from members' hosts,
 * authorizeSpaceSync from syncing services, listWriters) are served by SpaceAuthority.
 */

import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import type { IdentityBindingRepository } from '../../core-domain/identity/IdentityBindingRepository.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import { isExternalAtprotoBinding } from '../identity/ExternalAccountMode.js';
import { PodRepoError, type PodRepoClient } from '../repo/PodRepoClient.js';
import { readRepoStar, readSpaceMetaStar } from '@atproto/space';
import { BlobLifecycleError } from '../blob/AtBlobLifecycle.js';
import { SpaceGrantError, SpaceGrants, type SpaceOperation } from './SpaceGrants.js';
import { SpaceAuthError, spaceCredentialFromHeaders, type SpaceCredentials } from './SpaceCredentials.js';
import type { SpaceRepoNotifier } from './SpaceRepoNotifier.js';
import { AT_SPACE_AUTHORITY_GET_ROUTES, AT_SPACE_AUTHORITY_POST_ROUTES, SpaceAuthority } from './SpaceAuthority.js';

export const AT_SPACE_GET_ROUTES = [
  '/xrpc/com.atproto.space.getRecord',
  '/xrpc/com.atproto.space.listRecords',
  '/xrpc/com.atproto.space.getLatestCommit',
  '/xrpc/com.atproto.space.listRepoOps',
  '/xrpc/com.atproto.space.getRepo',
  '/xrpc/com.atproto.space.listSpaces',
  '/xrpc/com.atproto.space.getDelegationToken',
  '/xrpc/com.atproto.space.listWriters',
  '/xrpc/com.atproto.space.exportSpaceMeta',
  '/xrpc/com.atproto.space.getBlob',
  '/xrpc/com.atproto.space.listBlobs',
  ...AT_SPACE_AUTHORITY_GET_ROUTES,
] as const;

/**
 * Moving a space in with its authority's account: the body is a STAR archive (application/vnd.dasl.star), not JSON.
 * As com.atproto.repo.importRepo, they run while the account is still deactivated, before it is activated here.
 */
export const AT_SPACE_IMPORT_ROUTES = [
  '/xrpc/com.atproto.space.importSpaceMeta',
  '/xrpc/com.atproto.space.importRepo',
] as const;
/** Largest import body taken (the repository refuses a space repo above 32 MiB, its settings above 16 MiB). */
export const AT_SPACE_IMPORT_MAX_BYTES = 33 * 1024 * 1024;

/** Reads another member may make with a space credential from the authority. */
export const AT_SPACE_CREDENTIAL_ROUTES = [
  '/xrpc/com.atproto.space.getRecord',
  '/xrpc/com.atproto.space.listRecords',
  '/xrpc/com.atproto.space.getLatestCommit',
  '/xrpc/com.atproto.space.listRepoOps',
  '/xrpc/com.atproto.space.getRepo',
  '/xrpc/com.atproto.space.getBlob',
  '/xrpc/com.atproto.space.listBlobs',
  '/xrpc/com.atproto.space.listWriters',
] as const;

/** Called by another service (a service token, or a delegation token in the body), not a session. */
export const AT_SPACE_SERVICE_ROUTES = [
  '/xrpc/com.atproto.space.notifyCredentialsRevoked',
  '/xrpc/com.atproto.space.notifyRepoUpdate',
  '/xrpc/com.atproto.space.authorizeSpaceSync',
] as const;

export const AT_SPACE_POST_ROUTES = [
  '/xrpc/com.atproto.space.createRecord',
  '/xrpc/com.atproto.space.putRecord',
  '/xrpc/com.atproto.space.deleteRecord',
  '/xrpc/com.atproto.space.applyWrites',
  '/xrpc/com.atproto.space.clearRecords',
  ...AT_SPACE_AUTHORITY_POST_ROUTES,
] as const;

/** Records the authority's PDS publishes from a space's configuration; never written directly. */
const PUBLISHED_COLLECTIONS = ['com.atproto.space.policy', 'com.atproto.memberspace.member'];
const MAC_COVERED_HEADER: Record<string, string> = {
  '/xrpc/com.atproto.space.getRecord': 'atproto-space-record',
  '/xrpc/com.atproto.space.getLatestCommit': 'atproto-space-commit',
  '/xrpc/com.atproto.space.listRepoOps': 'atproto-space-commit',
  '/xrpc/com.atproto.space.getRepo': 'atproto-space-commit',
};
const MAX_WRITES = 200;

/** What each of the authority's own methods needs of the session (pds/src/api/com/atproto/space). */
const AUTHORITY_OPERATION: Record<string, SpaceOperation> = {
  '/xrpc/com.atproto.space.createSpace': { manage: 'create' },
  '/xrpc/com.atproto.space.updateSpace': { manage: 'update' },
  '/xrpc/com.atproto.space.deleteSpace': { manage: 'delete' },
  '/xrpc/com.atproto.space.removeWriter': { manage: 'update' },
  '/xrpc/com.atproto.memberspace.putMembers': { manage: 'update' },
  '/xrpc/com.atproto.memberspace.removeMembers': { manage: 'update' },
  '/xrpc/com.atproto.space.getSpace': { action: 'read_self' },
  '/xrpc/com.atproto.memberspace.listMembers': { action: 'read_self' },
};

export interface AtSpaceXrpcResult {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

/**
 * The blob store's side of space blobs (AtBlobLifecycle and its byte store). Omitted: records with blobs are refused
 * in spaces. A space blob is never published: it stays in the private store and is served only by
 * com.atproto.space.getBlob, to readers of a space whose records reference it.
 */
export interface SpaceBlobs {
  /** Refuses writes whose blobs this account has not uploaded, or that break their size and type limits. */
  check(did: string, writes: ReadonlyArray<{ uri: string; collection: string; record: unknown }>): Promise<void>;
  hold(did: string, cids: readonly string[]): Promise<void>;
  release(did: string, cids: readonly string[]): Promise<void>;
  access(did: string, cid: string): Promise<'ok' | 'not-found' | 'takendown'>;
  read(did: string, cid: string): Promise<{ bytes: Uint8Array; mimeType: string } | null>;
}

export interface AtSpaceXrpcOptions {
  podRepo: Pick<PodRepoClient, 'spaceCall' | 'spaceGetRepo' | 'spaceExportMeta' | 'spaceImport'>;
  blobs?: SpaceBlobs;
  identityRepo: Pick<IdentityBindingRepository, 'getByCanonicalAccountId' | 'getByAtprotoDid'>;
  notifier?: Pick<SpaceRepoNotifier, 'notify'>;
  /** Reads with space credentials and their revocation. Omitted: credential reads are refused. */
  credentials?: Pick<SpaceCredentials, 'verifyRequest' | 'revoke'>;
  /** Signs a delegation token for one space with the account's key (in the Pod). */
  signDelegation?(req: { canonicalAccountId: string; did: string; space: string }): Promise<{ token: string }>;
  /** The spaces our accounts govern. Omitted: those methods are not served. */
  authority?: SpaceAuthority;
  /**
   * The content-term filter for records our accounts write: true refuses the record (CONTENT_TERMS_MODE=enforce,
   * or an always-refused term). A space is private, but the server's rules on what it stores still hold in it.
   */
  screenRecord?(record: Record<string, unknown>, uri: string): boolean | Promise<boolean>;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

class SpaceXrpcError extends Error {
  public constructor(
    public readonly status: number,
    public readonly error: string,
    message: string,
  ) {
    super(message);
  }
}

const invalid = (message: string, error = 'InvalidRequest') => new SpaceXrpcError(400, error, message);

interface PodCommit {
  ver: number;
  repo: string;
  space: string;
  rev: string;
  data: string;
}

function commitJson(commit: unknown): Record<string, unknown> | undefined {
  if (!commit || typeof commit !== 'object') return undefined;
  const { ver, repo, space, rev, data } = commit as PodCommit;
  return { ver, repo, space, rev, data: { $bytes: data } };
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export class AtSpaceXrpc {
  public constructor(private readonly options: AtSpaceXrpcOptions) {}

  public async handle(
    route: string,
    input: Record<string, unknown>,
    session: AtSessionContext,
    requestHeaders: Record<string, string | string[] | undefined> = {},
  ): Promise<AtSpaceXrpcResult> {
    try {
      if (SpaceAuthority.handles(route)) {
        if (!this.options.authority) return json(404, { error: 'MethodNotImplemented', message: 'Method not implemented' });
        this.authorityGrant(route, input, session);
        await this.account(session, (AT_SPACE_AUTHORITY_POST_ROUTES as readonly string[]).includes(route));
        try {
          return await this.options.authority.owner(route, input, session);
        } catch (error) {
          return this.options.authority.failure(route, error);
        }
      }
      if (route === '/xrpc/com.atproto.space.listWriters') {
        throw new SpaceXrpcError(401, 'AuthRequired', 'This method takes a space credential');
      }
      if ((AT_SPACE_POST_ROUTES as readonly string[]).includes(route)) {
        return await this.write(route, input, session);
      }
      if ((AT_SPACE_GET_ROUTES as readonly string[]).includes(route)) {
        return await this.read(route, input, session, requestHeaders);
      }
      return json(404, { error: 'MethodNotImplemented', message: 'Method not implemented' });
    } catch (error) {
      return this.failure(route, error);
    }
  }

  /** Whether a request carries a space credential instead of a session. */
  public static isCredentialRequest(headers: Record<string, string | string[] | undefined>): boolean {
    return spaceCredentialFromHeaders(headers) !== null;
  }

  /** A read by another member, under a space credential from the space's authority. */
  public async handleCredentialRead(
    route: string,
    query: Record<string, unknown>,
    requestHeaders: Record<string, string | string[] | undefined>,
  ): Promise<AtSpaceXrpcResult> {
    try {
      if (!(AT_SPACE_CREDENTIAL_ROUTES as readonly string[]).includes(route)) {
        throw new SpaceXrpcError(401, 'AuthRequired', 'This method takes an account session');
      }
      if (!this.options.credentials) throw new SpaceXrpcError(401, 'AuthRequired', 'Space credentials are not accepted here');
      const credential = await this.options.credentials.verifyRequest(requestHeaders);
      if (route === '/xrpc/com.atproto.space.listWriters') {
        if (!this.options.authority) throw new SpaceXrpcError(404, 'MethodNotImplemented', 'Method not implemented');
        try {
          return await this.options.authority.listWriters(query, credential);
        } catch (error) {
          return this.options.authority.failure(route, error);
        }
      }
      const space = str(query['space']);
      const repo = str(query['repo']);
      if (repo !== credential.audience) {
        throw new SpaceXrpcError(401, 'BadSpaceAudience', 'space audience does not match the request');
      }
      if (space !== credential.space) throw invalid('Credential is not scoped to this space', 'InvalidCredential');
      const binding = await this.options.identityRepo.getByAtprotoDid(repo);
      if (!binding || isExternalAtprotoBinding(binding)) throw invalid(`Could not find repo for DID: ${repo}`, 'RepoNotFound');
      // A space whose authority is one of ours and taken down is not read, even under a credential it issued earlier.
      await this.assertAuthorityNotTakenDown(space);
      if (binding.status === 'suspended') throw invalid(`Repo has been takendown: ${repo}`, 'RepoTakendown');
      if (binding.status === 'deactivated') throw invalid(`Repo has been deactivated: ${repo}`, 'RepoDeactivated');
      // A reader under a credential must ask for the MAC that proves the answer came from this repo's host.
      const acceptSignature = headerValue(requestHeaders['accept-signature']);
      const profile = MAC_COVERED_HEADER[route];
      if (profile && (!acceptSignature || !acceptSignature.includes(`"${profile}"`))) {
        throw invalid(`A MAC must be requested with tag "${profile}"`, 'InvalidSpaceMac');
      }
      return await this.readRepo(route, query, repo, requestHeaders);
    } catch (error) {
      return this.failure(route, error);
    }
  }

  private async assertAuthorityNotTakenDown(space: string | undefined): Promise<void> {
    const authority = space ? /^at:space\/([^/]+)\//.exec(space)?.[1] : undefined;
    if (!authority) return;
    const binding = await this.options.identityRepo.getByAtprotoDid(authority);
    if (!binding || isExternalAtprotoBinding(binding)) return;
    if (binding.status === 'suspended') throw invalid(`Repo has been takendown: ${authority}`, 'RepoTakendown');
    // A space the provider hid (a moderator's space takedown): its members' repos are not served either. The answer is
    // the lexicon's RepoTakendown, which a reader such as @atproto/lex-space's SpaceReader treats as "nothing to show
    // here" and skips; an error name outside the lexicon would fail the whole read instead.
    if (space && (await this.spaceHidden(authority, space))) throw invalid('Space has been taken down', 'RepoTakendown');
  }

  private readonly hiddenCache = new Map<string, { hidden: boolean; until: number }>();

  /** Whether a space governed here is hidden; kept for 15 seconds, so a read burst costs one Pod call. */
  private async spaceHidden(authority: string, space: string): Promise<boolean> {
    const cached = this.hiddenCache.get(space);
    const now = Date.now();
    if (cached && cached.until > now) return cached.hidden;
    let hidden = false;
    try {
      const result = await this.options.podRepo.spaceCall(authority, 'spaceGet', { space });
      hidden = result['hidden'] === true;
    } catch (error) {
      // A space that does not exist here is answered by the read itself.
      if (!(error instanceof PodRepoError)) throw error;
    }
    if (this.hiddenCache.size > 5_000) this.hiddenCache.clear();
    this.hiddenCache.set(space, { hidden, until: now + 15_000 });
    return hidden;
  }

  /** Forgets a cached hidden state at once, after a moderator hides or shows a space. */
  forgetSpaceHidden(space: string): void {
    this.hiddenCache.delete(space);
  }

  /** com.atproto.space.notifyCredentialsRevoked, from a space authority. */
  public async handleService(
    route: string,
    body: Record<string, unknown>,
    requestHeaders: Record<string, string | string[] | undefined>,
  ): Promise<AtSpaceXrpcResult> {
    if (
      route === '/xrpc/com.atproto.space.notifyRepoUpdate' ||
      route === '/xrpc/com.atproto.space.authorizeSpaceSync'
    ) {
      const authority = this.options.authority;
      if (!authority) return json(404, { error: 'MethodNotImplemented', message: 'Method not implemented' });
      try {
        return route === '/xrpc/com.atproto.space.notifyRepoUpdate'
          ? await authority.notifyRepoUpdate(body, requestHeaders)
          : await authority.authorizeSpaceSync(body);
      } catch (error) {
        return authority.failure(route, error);
      }
    }
    try {
      if (route !== '/xrpc/com.atproto.space.notifyCredentialsRevoked' || !this.options.credentials) {
        return json(404, { error: 'MethodNotImplemented', message: 'Method not implemented' });
      }
      await this.options.credentials.revoke(requestHeaders, body);
      return json(200, {});
    } catch (error) {
      return this.failure(route, error);
    }
  }

  /**
   * com.atproto.space.importSpaceMeta and importRepo: a space's settings, or the account's repo in a space, from its
   * previous host. Full access only, as the reference PDS requires: an import replaces state that a narrower grant
   * could not otherwise touch. After a repo import, the space's authority hears of the new commit as after any write.
   */
  public async handleImport(
    route: string,
    body: Buffer | undefined,
    contentType: string | undefined,
    session: AtSessionContext,
  ): Promise<AtSpaceXrpcResult> {
    try {
      if (!(AT_SPACE_IMPORT_ROUTES as readonly string[]).includes(route)) {
        throw new SpaceXrpcError(404, 'MethodNotImplemented', 'Method not implemented');
      }
      if (!(contentType ?? '').toLowerCase().startsWith('application/vnd.dasl.star')) {
        throw new SpaceXrpcError(415, 'InvalidRequest', 'Body must be application/vnd.dasl.star');
      }
      if (!body || body.length === 0) throw invalid('A STAR archive is required');
      if (body.length > AT_SPACE_IMPORT_MAX_BYTES) throw new SpaceXrpcError(413, 'PayloadTooLarge', 'Archive too large');
      await this.importGrant(route, body, session);
      await this.account(session, false);
      const did = session.did;
      if (route === '/xrpc/com.atproto.space.importSpaceMeta') {
        if (!this.options.authority) throw new SpaceXrpcError(404, 'MethodNotImplemented', 'Method not implemented');
        await this.options.podRepo.spaceImport(did, 'spaceImportMeta', body);
        return json(200, {});
      }
      const result = await this.options.podRepo.spaceImport(did, 'spaceImportRepo', body);
      await this.applyBlobs(did, result['blobs']);
      const commit = result['commit'];
      const space = typeof (commit as PodCommit | undefined)?.space === 'string' ? (commit as PodCommit).space : '';
      if (/^at:space\/([^/]+)\//.exec(space)?.[1] === did) {
        // The writer set the settings carried still holds this account's repo as it stood on the old host.
        await this.options.authority?.recordOwnCommit(did, commit);
      } else {
        await this.notify(commit, session);
      }
      return json(200, {});
    } catch (error) {
      return this.failure(route, error);
    }
  }

  /** The authority's own methods: createSpace names its space's parts, the others name the space. */
  private authorityGrant(route: string, input: Record<string, unknown>, session: AtSessionContext): void {
    const operation = AUTHORITY_OPERATION[route];
    if (!operation) throw new SpaceXrpcError(404, 'MethodNotImplemented', 'Method not implemented');
    const grants = SpaceGrants.of(session);
    if (route === '/xrpc/com.atproto.space.createSpace') {
      const spaceType = input['spaceType'];
      const skey = input['skey'];
      if (typeof spaceType !== 'string' || spaceType === '') throw invalid('spaceType is required');
      if (skey !== undefined && (typeof skey !== 'string' || skey === '')) throw invalid('skey must be a string');
      // Without a key the PDS chooses one, so only a grant for any key covers it, as a fresh key would.
      grants.assert({ authority: session.did, spaceType, skey: typeof skey === 'string' ? skey : '*' }, operation);
      return;
    }
    grants.assertSpace(input['space'], operation);
  }

  /**
   * An import replaces the space's settings, or the account's whole repo in it, so it takes full access to the
   * space (pds importSpaceMeta, importRepo). A password session needs full access to the account; an OAuth grant
   * is checked against the space the archive names, read before anything is sent to the repository.
   */
  private async importGrant(route: string, body: Buffer, session: AtSessionContext): Promise<void> {
    const grants = SpaceGrants.of(session);
    if (!grants.isOAuth) {
      grants.assert({ authority: session.did, spaceType: '*', skey: '*' }, { action: 'read' });
      return;
    }
    let space: string;
    try {
      if (route === '/xrpc/com.atproto.space.importSpaceMeta') {
        space = (await readSpaceMetaStar([body])).space;
      } else {
        const repo = await readRepoStar([body]);
        space = repo.commit.space;
        await repo[Symbol.asyncDispose]();
      }
    } catch {
      throw invalid(
        'Could not read the archive',
        route === '/xrpc/com.atproto.space.importSpaceMeta' ? 'InvalidSpaceMeta' : 'InvalidRepoFile',
      );
    }
    if (route === '/xrpc/com.atproto.space.importSpaceMeta') {
      grants.assertSpace(space, { manage: 'create' });
      grants.assertSpace(space, { manage: 'update' });
      return;
    }
    grants.assertSpace(space, { action: 'read' });
    for (const action of ['create', 'update', 'delete'] as const) grants.assertSpace(space, { action, collection: '*' });
  }

  private failure(route: string, error: unknown): AtSpaceXrpcResult {
    if (error instanceof SpaceXrpcError || error instanceof SpaceAuthError || error instanceof SpaceGrantError) {
      return json(error.status, { error: error.error, message: error.message });
    }
    if (error instanceof BlobLifecycleError) {
      return json(400, { error: error.code, message: error.message });
    }
    if (error instanceof PodRepoError) {
      const status = error.status >= 500 ? (error.status === 503 ? 503 : 502) : error.status === 404 ? 400 : error.status;
      const name = error.status >= 500 ? 'InternalServerError' : error.error;
      return json(status, { error: name, message: error.status >= 500 ? 'The repository is not available' : error.message });
    }
    this.options.logger?.warn('Space XRPC failed', { route, reason: (error as Error).message });
    return json(500, { error: 'InternalServerError', message: 'Internal server error' });
  }

  private async account(session: AtSessionContext, write: boolean): Promise<IdentityBinding> {
    const binding = await this.options.identityRepo.getByCanonicalAccountId(session.canonicalAccountId);
    if (!binding || binding.atprotoDid !== session.did) throw new SpaceXrpcError(401, 'AuthRequired', 'Account not found');
    if (isExternalAtprotoBinding(binding)) throw invalid('This account is not hosted here');
    if (binding.status === 'suspended') throw invalid(`Repo has been takendown: ${session.did}`, 'RepoTakendown');
    if (write && binding.status === 'deactivated') {
      throw invalid(`Repo has been deactivated: ${session.did}`, 'RepoDeactivated');
    }
    return binding;
  }

  // -------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------

  private async write(route: string, body: Record<string, unknown>, session: AtSessionContext): Promise<AtSpaceXrpcResult> {
    const did = session.did;
    const space = str(body['space']);
    if (!space) throw invalid('space is required', 'InvalidSpaceUri');
    if (body['repo'] !== did) throw new SpaceXrpcError(403, 'Forbidden', 'repo must match authenticated user');
    const grants = SpaceGrants.of(session);
    await this.account(session, true);
    const authority = /^at:space\/([^/]+)\//.exec(space)?.[1];

    if (route === '/xrpc/com.atproto.space.clearRecords') {
      // The reference PDS checks a delete grant for each collection the repo holds. Ours does not list them, so an
      // OAuth grant must cover deletes in every collection.
      grants.assertSpace(space, { action: 'delete', collection: '*' });
      const keep = authority === did ? PUBLISHED_COLLECTIONS : [];
      const result = await this.options.podRepo.spaceCall(did, 'spaceClearRecords', { space, keep });
      await this.applyBlobs(did, result['blobs']);
      await this.notify(result['commit'], session);
      return json(200, {});
    }

    let writes: Array<Record<string, unknown>>;
    switch (route) {
      case '/xrpc/com.atproto.space.createRecord':
        writes = [{ action: 'create', collection: body['collection'], rkey: str(body['rkey']), value: body['record'] }];
        break;
      case '/xrpc/com.atproto.space.putRecord': {
        const collection = str(body['collection']);
        const rkey = str(body['rkey']);
        if (!collection || !rkey) throw invalid('collection and rkey are required');
        const exists = await this.recordExists(did, space, collection, rkey);
        writes = [{ action: exists ? 'update' : 'create', collection, rkey, value: body['record'] }];
        break;
      }
      case '/xrpc/com.atproto.space.deleteRecord': {
        const collection = str(body['collection']);
        const rkey = str(body['rkey']);
        if (!collection || !rkey) throw invalid('collection and rkey are required');
        assertNotPublished(collection);
        grants.assertSpace(space, { action: 'delete', collection });
        // Idempotent, as com.atproto.repo.deleteRecord is.
        if (!(await this.recordExists(did, space, collection, rkey))) return json(200, {});
        writes = [{ action: 'delete', collection, rkey }];
        break;
      }
      case '/xrpc/com.atproto.space.applyWrites': {
        const raw = body['writes'];
        if (!Array.isArray(raw)) throw invalid('writes must be an array');
        if (raw.length > MAX_WRITES) throw invalid(`Too many writes. Max: ${MAX_WRITES}`);
        writes = raw.map((write: unknown) => {
          const item = (write ?? {}) as Record<string, unknown>;
          const type = item['$type'];
          const action =
            type === 'com.atproto.space.applyWrites#create'
              ? 'create'
              : type === 'com.atproto.space.applyWrites#update'
                ? 'update'
                : type === 'com.atproto.space.applyWrites#delete'
                  ? 'delete'
                  : null;
          if (!action) throw invalid(`Action not supported: ${String(type)}`);
          return {
            action,
            collection: item['collection'],
            rkey: str(item['rkey']),
            ...(action === 'delete' ? {} : { value: item['value'] }),
          };
        });
        break;
      }
      default:
        throw new SpaceXrpcError(404, 'MethodNotImplemented', 'Method not implemented');
    }
    const withBlobs: Array<{ uri: string; collection: string; record: unknown }> = [];
    for (const write of writes) {
      const collection = write['collection'];
      if (typeof collection !== 'string' || collection === '') throw invalid('collection is required');
      assertNotPublished(collection);
      grants.assertSpace(space, { action: write['action'] as 'create' | 'update' | 'delete', collection });
      const value = write['value'];
      if (write['action'] !== 'delete' && value && typeof value === 'object') {
        const rkey = typeof write['rkey'] === 'string' ? write['rkey'] : 'new';
        const uri = `${space}/${did}/${collection}/${rkey}`;
        if (await this.options.screenRecord?.(value as Record<string, unknown>, uri)) {
          throw invalid("This record contains a word or hashtag this server doesn't allow");
        }
        if (hasBlobRef(value)) withBlobs.push({ uri, collection, record: value });
      }
    }
    if (writes.length === 0) return json(200, { results: [] });
    if (withBlobs.length > 0) {
      if (!this.options.blobs) {
        throw invalid('Records with blobs are not supported in spaces on this host', 'SpaceBlobsNotSupported');
      }
      await this.options.blobs.check(did, withBlobs);
    }

    const result = await this.options.podRepo.spaceCall(did, 'spaceApplyWrites', {
      space,
      writes,
      ...(withBlobs.length > 0 ? { allowBlobs: true } : {}),
    });
    await this.applyBlobs(did, result['blobs']);
    await this.notify(result['commit'], session);
    const results = Array.isArray(result['results']) ? (result['results'] as Array<Record<string, unknown>>) : [];
    if (route === '/xrpc/com.atproto.space.applyWrites') {
      return json(200, {
        results: results.map((item) =>
          item['action'] === 'delete'
            ? { $type: 'com.atproto.space.applyWrites#deleteResult' }
            : {
                $type: `com.atproto.space.applyWrites#${item['action']}Result`,
                uri: item['uri'],
                cid: item['cid'],
                validationStatus: 'unknown',
              },
        ),
      });
    }
    if (route === '/xrpc/com.atproto.space.deleteRecord') return json(200, {});
    const first = results[0] ?? {};
    return json(200, { uri: first['uri'], cid: first['cid'], validationStatus: 'unknown' });
  }

  /**
   * A provider moderator's takedown of one record in a space, in the repo of an account hosted here: deleted as the
   * account's own space.deleteRecord would be, its blobs released and the space host told. False if there is none.
   */
  async moderatorDeleteRecord(
    account: { did: string; canonicalAccountId: string; handle?: string },
    space: string,
    collection: string,
    rkey: string,
  ): Promise<boolean> {
    assertNotPublished(collection);
    if (!(await this.recordExists(account.did, space, collection, rkey))) return false;
    const result = await this.options.podRepo.spaceCall(account.did, 'spaceApplyWrites', {
      space,
      writes: [{ action: 'delete', collection, rkey }],
    });
    await this.applyBlobs(account.did, result['blobs']);
    await this.notify(result['commit'], {
      did: account.did,
      canonicalAccountId: account.canonicalAccountId,
      handle: account.handle ?? account.did,
      scope: 'full',
    });
    return true;
  }

  private async recordExists(did: string, space: string, collection: string, rkey: string): Promise<boolean> {
    try {
      await this.options.podRepo.spaceCall(did, 'spaceGetRecord', { space, collection, rkey });
      return true;
    } catch (error) {
      if (error instanceof PodRepoError && error.error === 'RecordNotFound') return false;
      throw error;
    }
  }

  private async notify(commit: unknown, session: AtSessionContext): Promise<void> {
    if (!this.options.notifier || !commit || typeof commit !== 'object') return;
    const { space, repo, rev, data } = commit as PodCommit;
    if (typeof space !== 'string' || typeof rev !== 'string' || typeof data !== 'string' || repo !== session.did) return;
    await this.options.notifier.notify({ space, repo, repoRev: rev, data }, session.canonicalAccountId);
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  private async read(
    route: string,
    query: Record<string, unknown>,
    session: AtSessionContext,
    requestHeaders: Record<string, string | string[] | undefined>,
  ): Promise<AtSpaceXrpcResult> {
    const did = session.did;
    const grants = SpaceGrants.of(session);
    await this.account(session, false);

    if (route === '/xrpc/com.atproto.space.getDelegationToken') {
      const space = str(query['space']);
      if (!space || !/^at:space\/did:[a-z]+:[^/]+\/[^/]+\/[^/]+$/.test(space)) {
        throw invalid('space must be a space reference', 'InvalidSpaceUri');
      }
      // The token is exchanged for a credential to read the whole space, so it takes a whole-space read grant.
      grants.assertSpace(space, { action: 'read' });
      if (!this.options.signDelegation) throw new SpaceXrpcError(501, 'MethodNotImplemented', 'Method not implemented');
      const { token } = await this.options.signDelegation({ canonicalAccountId: session.canonicalAccountId, did, space });
      return json(200, { token });
    }

    if (route === '/xrpc/com.atproto.space.exportSpaceMeta') {
      // The archive is the authority's own state for the space: its authority only.
      const space = str(query['space']);
      if (!space) throw invalid('space is required', 'InvalidSpaceUri');
      grants.assertSpace(space, { action: 'read_self' });
      if (/^at:space\/([^/]+)\//.exec(space)?.[1] !== did) throw invalid('Not the space authority', 'NotAuthorized');
      if (!this.options.authority) throw new SpaceXrpcError(404, 'MethodNotImplemented', 'Method not implemented');
      const star = await this.options.podRepo.spaceExportMeta(did, { space });
      return { status: 200, headers: { 'content-type': 'application/vnd.dasl.star' }, body: star };
    }

    if (route === '/xrpc/com.atproto.space.listSpaces') {
      // No one space to check, so the filters are the target: an unfiltered listing needs a grant for any space.
      grants.assert(
        { spaceType: str(query['spaceType']) ?? '*', authority: str(query['spaceDid']) ?? '*', skey: '*' },
        { action: 'read_self' },
      );
      const result = await this.options.podRepo.spaceCall(did, 'spaceListSpaces', {
        spaceDid: str(query['spaceDid']),
        spaceType: str(query['spaceType']),
        limit: str(query['limit']),
        cursor: str(query['cursor']),
      });
      const spaces = Array.isArray(result['spaces']) ? (result['spaces'] as Array<Record<string, unknown>>) : [];
      return json(200, {
        ...(typeof result['cursor'] === 'string' ? { cursor: result['cursor'] } : {}),
        spaces: spaces.map((item) => ({
          space: item['space'],
          ...(typeof item['repoRev'] === 'string' ? { repoRev: item['repoRev'] } : {}),
          ...(typeof item['data'] === 'string' ? { data: { $bytes: item['data'] } } : {}),
        })),
      });
    }

    const repo = str(query['repo']);
    if (!repo) throw invalid('repo is required');
    // Another account's repo needs a space credential: without one, the same answer as no repo.
    if (repo !== did) throw invalid(`Could not find repo for DID: ${repo}`, 'RepoNotFound');
    grants.assertSpace(query['space'], { action: 'read_self' });
    return this.readRepo(route, query, did, requestHeaders);
  }

  /**
   * What the Pod answers after a space change: the blobs this account's space records now hold, and the ones no
   * longer referenced. Held blobs stay private; released ones are let go unless a public record links them.
   */
  public async applyBlobs(did: string, change: unknown): Promise<void> {
    if (!this.options.blobs || !change || typeof change !== 'object') return;
    const list = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((cid): cid is string => typeof cid === 'string' && CID_RE.test(cid)) : [];
    const held = list((change as Record<string, unknown>)['held']);
    const released = list((change as Record<string, unknown>)['released']);
    if (held.length > 0) await this.options.blobs.hold(did, held);
    if (released.length > 0) await this.options.blobs.release(did, released);
  }

  /** One read of `did`'s repo in a space, by its owner or under a credential already checked. */
  private async readRepo(
    route: string,
    query: Record<string, unknown>,
    did: string,
    requestHeaders: Record<string, string | string[] | undefined>,
  ): Promise<AtSpaceXrpcResult> {
    const space = str(query['space']);
    if (!space) throw invalid('space is required', 'InvalidSpaceUri');
    const acceptSignature = headerValue(requestHeaders['accept-signature']);
    const macHeaders = (raw: unknown): Record<string, string> => {
      const headers: Record<string, string> = { vary: 'Accept-Signature' };
      if (raw && typeof raw === 'object') {
        for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof value === 'string') headers[name.toLowerCase()] = value;
        }
        const covered = MAC_COVERED_HEADER[route];
        if (covered) headers['access-control-expose-headers'] = `${covered}, signature-input, signature`;
      }
      return headers;
    };

    switch (route) {
      case '/xrpc/com.atproto.space.getRecord': {
        const result = await this.options.podRepo.spaceCall(did, 'spaceGetRecord', {
          space,
          collection: str(query['collection']),
          rkey: str(query['rkey']),
          acceptSignature,
        });
        return {
          status: 200,
          headers: { 'content-type': 'application/json', ...macHeaders(result['macHeaders']) },
          body: { uri: result['uri'], cid: result['cid'], value: result['value'] },
        };
      }
      case '/xrpc/com.atproto.space.listRecords': {
        const result = await this.options.podRepo.spaceCall(did, 'spaceListRecords', {
          space,
          collection: str(query['collection']),
          limit: str(query['limit']),
          cursor: str(query['cursor']),
          excludeValues: query['excludeValues'] === 'true' || query['excludeValues'] === true ? 'true' : undefined,
        });
        return json(200, {
          ...(typeof result['cursor'] === 'string' ? { cursor: result['cursor'] } : {}),
          records: Array.isArray(result['records']) ? result['records'] : [],
        });
      }
      case '/xrpc/com.atproto.space.getLatestCommit': {
        const result = await this.options.podRepo.spaceCall(did, 'spaceGetLatestCommit', { space, acceptSignature });
        return {
          status: 200,
          headers: { 'content-type': 'application/json', ...macHeaders(result['macHeaders']) },
          body: { commit: commitJson(result['commit']) },
        };
      }
      case '/xrpc/com.atproto.space.listRepoOps': {
        const result = await this.options.podRepo.spaceCall(did, 'spaceListRepoOps', {
          space,
          since: str(query['since']),
          cursor: str(query['cursor']),
          limit: str(query['limit']),
          excludeValues: query['excludeValues'] === 'true' || query['excludeValues'] === true ? 'true' : undefined,
          acceptSignature,
        });
        return {
          status: 200,
          headers: { 'content-type': 'application/json', ...macHeaders(result['macHeaders']) },
          body: {
            ops: Array.isArray(result['ops']) ? result['ops'] : [],
            ...(typeof result['cursor'] === 'string' ? { cursor: result['cursor'] } : {}),
            commit: commitJson(result['commit']),
          },
        };
      }
      case '/xrpc/com.atproto.space.getBlob': {
        const cid = str(query['cid']);
        if (!cid || !CID_RE.test(cid)) throw invalid('cid must be a blob CID');
        const blobs = this.options.blobs;
        const notFound = () => invalid('Blob not found', 'BlobNotFound');
        if (!blobs) throw notFound();
        // Only a blob a record of this space references, as the reference PDS: the Pod keeps which.
        const referenced = await this.options.podRepo.spaceCall(did, 'spaceHasBlob', { space, cid });
        if (referenced['referenced'] !== true) throw notFound();
        const access = await blobs.access(did, cid);
        if (access === 'takendown') throw invalid('Blob has been taken down', 'BlobTakendown');
        if (access !== 'ok') throw notFound();
        const blob = await blobs.read(did, cid);
        if (!blob) throw notFound();
        return {
          status: 200,
          headers: {
            'content-type': blob.mimeType || 'application/octet-stream',
            'content-length': String(blob.bytes.byteLength),
            'x-content-type-options': 'nosniff',
            'content-disposition': `attachment; filename="${cid}"`,
            'content-security-policy': "default-src 'none'; sandbox",
            'cache-control': 'private, no-store',
          },
          body: Buffer.from(blob.bytes.buffer, blob.bytes.byteOffset, blob.bytes.byteLength),
        };
      }
      case '/xrpc/com.atproto.space.listBlobs': {
        const result = await this.options.podRepo.spaceCall(did, 'spaceListBlobs', {
          space,
          limit: str(query['limit']),
          cursor: str(query['cursor']),
        });
        return json(200, {
          ...(typeof result['cursor'] === 'string' ? { cursor: result['cursor'] } : {}),
          cids: Array.isArray(result['cids']) ? result['cids'] : [],
        });
      }
      case '/xrpc/com.atproto.space.getRepo': {
        const exported = await this.options.podRepo.spaceGetRepo(did, { space, ...(acceptSignature ? { acceptSignature } : {}) });
        return {
          status: 200,
          headers: { 'content-type': 'application/vnd.dasl.star', ...macHeaders(exported.macHeaders) },
          body: exported.star,
        };
      }
      default:
        throw new SpaceXrpcError(404, 'MethodNotImplemented', 'Method not implemented');
    }
  }
}

const CID_RE = /^b[a-z2-7]{20,200}$/;

function hasBlobRef(value: unknown, depth = 0): boolean {
  if (depth > 32 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => hasBlobRef(item, depth + 1));
  if ((value as Record<string, unknown>)['$type'] === 'blob') return true;
  return Object.values(value as Record<string, unknown>).some((child) => hasBlobRef(child, depth + 1));
}

function assertNotPublished(collection: string): void {
  if (PUBLISHED_COLLECTIONS.includes(collection)) {
    throw invalid(
      `${collection} records are published by the PDS from a space's configuration and cannot be written directly`,
    );
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  const single = Array.isArray(value) ? value[0] : value;
  return typeof single === 'string' && single !== '' && single.length <= 4096 ? single : undefined;
}

function json(status: number, body: unknown): AtSpaceXrpcResult {
  return { status, headers: { 'content-type': 'application/json' }, body };
}
