/**
 * com.atproto.sync.getRepoStatus
 *
 * Hosting status of one repository, as its repository shard knows it (shard index plus repo root, plan v2 §2.6):
 * `{did, active, status?, rev?}`. RepoNotFound when the shard has no repository for the DID, or when the account's
 * binding points at an outside PDS (it is not hosted here).
 *
 * Ref: https://atproto.com/lexicon/com-atproto-sync#comatprotosyncgetrepostatus
 */

import type { PodRepoClient } from '../../repo/PodRepoClient.js';
import { isValidDid } from '../../identity/HandleResolutionReader.js';
import { isExternalAtprotoBinding } from '../../identity/ExternalAccountMode.js';
import type { IdentityBindingRepository } from '../../../core-domain/identity/IdentityBindingRepository.js';
import { XrpcErrors } from '../middleware/XrpcErrorMapper.js';

export interface SyncGetRepoStatusResponse {
  did: string;
  active: boolean;
  status?: string;
  rev?: string;
}

export class SyncGetRepoStatusRoute {
  constructor(
    private readonly podRepo: Pick<PodRepoClient, 'getRepoStatus'>,
    private readonly identityRepo?: IdentityBindingRepository
  ) {}

  async handle(did: string | undefined): Promise<{ headers: Record<string, string>; body: SyncGetRepoStatusResponse }> {
    const trimmed = did?.trim();
    if (!trimmed) throw XrpcErrors.invalidRequest('did parameter is required');
    if (!isValidDid(trimmed)) throw XrpcErrors.invalidDid(trimmed);

    const binding = this.identityRepo ? await this.identityRepo.getByAtprotoDid(trimmed) : null;
    if (isExternalAtprotoBinding(binding)) throw XrpcErrors.repoNotFound(trimmed);

    const status = await this.podRepo.getRepoStatus(trimmed);
    return {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      body: {
        did: status.did,
        active: status.active,
        ...(status.status ? { status: status.status } : {}),
        ...(status.rev ? { rev: status.rev } : {}),
      },
    };
  }
}
