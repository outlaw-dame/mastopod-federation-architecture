/**
 * V6.5 Phase 4: com.atproto.sync.getLatestCommit
 *
 * Returns the current commit CID and revision for a hosted repo, read from the
 * repository's head on its Pod repository shard. Includes the Atproto-Repo-Rev
 * header as a synchronisation hint.
 *
 * Ref: https://atproto.com/lexicon/com-atproto-sync#comatprotosyncgetlatestcommit
 */

import type { PodRepoClient } from '../../repo/PodRepoClient.js';
import { HandleResolutionReader, isValidDid } from '../../identity/HandleResolutionReader.js';
import { XrpcErrors } from '../middleware/XrpcErrorMapper.js';
import type { IdentityBindingRepository } from '../../../core-domain/identity/IdentityBindingRepository.js';
import { isExternalAtprotoBinding } from '../../identity/ExternalAccountMode.js';

export interface GetLatestCommitResponse {
  cid: string;
  rev: string;
}

export interface SyncGetLatestCommitResult {
  headers: Record<string, string>;
  body: GetLatestCommitResponse;
}

export class SyncGetLatestCommitRoute {
  constructor(
    private readonly podRepo: PodRepoClient,
    private readonly handleResolver: HandleResolutionReader,
    private readonly identityRepo?: IdentityBindingRepository
  ) {}

  async handle(did: string | undefined): Promise<SyncGetLatestCommitResult> {
    // 1. Validate.
    if (!did || !did.trim()) {
      throw XrpcErrors.invalidRequest('did parameter is required');
    }
    const trimmedDid = did.trim();
    if (!isValidDid(trimmedDid)) {
      throw XrpcErrors.invalidDid(trimmedDid);
    }

    // 2. Resolve.
    const resolved = await this.handleResolver.resolveRepoInput(trimmedDid);
    if (!resolved) {
      throw XrpcErrors.repoNotFound(trimmedDid);
    }

    const binding = this.identityRepo
      ? await this.identityRepo.getByAtprotoDid(resolved.did)
      : null;

    // A binding that still points at an outside PDS (a retired "linked"
    // account not yet detached) is not hosted here: answer exactly as for any
    // repo this server does not host.
    if (isExternalAtprotoBinding(binding)) {
      throw XrpcErrors.repoNotFound(resolved.did);
    }

    // 3. Read the head (RepoNotFound from the shard when there is no repository).
    const head = await this.podRepo.getHead(resolved.did);

    return {
      headers: { 'Atproto-Repo-Rev': head.rev },
      body: { cid: head.cid, rev: head.rev }
    };
  }
}
