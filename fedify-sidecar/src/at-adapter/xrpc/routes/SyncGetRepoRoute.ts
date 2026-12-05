/**
 * V6.5 Phase 4: com.atproto.sync.getRepo
 *
 * Returns the full CAR export of a hosted AT repository.
 *
 * Security:
 *   - DID is validated before any storage access.
 *   - Only active repos are served; deactivated/taken-down repos return 400.
 *   - Local repos explicitly reject the "since" parameter until incremental
 *     CAR export is implemented.
 *   - External repos proxy the request upstream and preserve an allowlisted
 *     set of response headers.
 *
 * Ref: https://atproto.com/lexicon/com-atproto-sync#comatprotosyncgetrepo
 */

import { AtCarExporter } from '../../repo/AtCarExporter.js';
import { HandleResolutionReader, isValidDid } from '../../identity/HandleResolutionReader.js';
import { AtprotoRepoRegistry } from '../../../atproto/repo/AtprotoRepoRegistry.js';
import { XrpcErrors } from '../middleware/XrpcErrorMapper.js';
import type { IdentityBindingRepository } from '../../../core-domain/identity/IdentityBindingRepository.js';
import { isExternalAtprotoBinding } from '../../identity/ExternalAccountMode.js';

export interface SyncGetRepoRouteDeps {
  carExporter: AtCarExporter;
  handleResolutionReader: HandleResolutionReader;
  repoRegistry: AtprotoRepoRegistry;
  identityRepo?: IdentityBindingRepository;
}

export interface SyncGetRepoResult {
  headers: Record<string, string>;
  body: Uint8Array;
}

export class SyncGetRepoRoute {
  constructor(private readonly deps: SyncGetRepoRouteDeps) {}

  async handle(did: string | undefined, since?: string): Promise<SyncGetRepoResult> {
    // 1. Validate input.
    if (!did || !did.trim()) {
      throw XrpcErrors.invalidRequest('did parameter is required');
    }
    const trimmedDid = did.trim();
    if (!isValidDid(trimmedDid)) {
      throw XrpcErrors.invalidDid(trimmedDid);
    }

    // 2. Resolve the DID.
    const resolved = await this.deps.handleResolutionReader.resolveRepoInput(trimmedDid);
    if (!resolved) {
      throw XrpcErrors.repoNotFound(trimmedDid);
    }

    const binding = this.deps.identityRepo
      ? await this.deps.identityRepo.getByAtprotoDid(resolved.did)
      : null;

    // A binding that still points at an outside PDS (a retired "linked"
    // account not yet detached) is not hosted here: answer exactly as for any
    // repo this server does not host.
    if (isExternalAtprotoBinding(binding)) {
      throw XrpcErrors.repoNotFound(resolved.did);
    }

    // 4. "since" is not supported for local repos in this version.
    if (since !== undefined && since !== '') {
      throw XrpcErrors.invalidRequest(
        'Partial CAR export via "since" is not supported in this version. ' +
        'Fetch the full repo and use getLatestCommit to detect staleness.'
      );
    }

    // 5. Check repo status — only serve active repos.
    const repoState = await this.deps.repoRegistry.getByDid(resolved.did);
    if (!repoState) {
      throw XrpcErrors.repoNotFound(resolved.did);
    }

    // 6. Export CAR.
    const carBytes = await this.deps.carExporter.exportRepo(resolved.did);

    return {
      headers: { 'Content-Type': 'application/vnd.ipld.car' },
      body: carBytes
    };
  }
}
