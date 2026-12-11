/**
 * V6.5 Phase 7: com.atproto.repo.describeRepo
 *
 * Returns basic information about a repository: DID, handle, collections
 * present, and account status.  Unauthenticated.
 *
 * Collections are those the repository actually holds, read from its Pod
 * repository shard. Read-only.
 *
 * Ref: https://atproto.com/lexicon/com-atproto-repo#comatprotorepoDescribeRepo
 */

import { XrpcErrors } from '../middleware/XrpcErrorMapper.js';
import type { PodRepoClient } from '../../repo/PodRepoClient.js';
import type { HandleResolutionReader } from '../../identity/HandleResolutionReader.js';
import type { IdentityBindingRepository } from '../../../core-domain/identity/IdentityBindingRepository.js';
import { isExternalAtprotoBinding } from '../../identity/ExternalAccountMode.js';

export interface RepoDescribeRepoResponse {
  /** DID of the repository */
  handle: string;
  /** DID of the account */
  did: string;
  /** DID document inline */
  didDoc: Record<string, unknown>;
  /** Collections present in this repo */
  collections: string[];
  /** false when account is deactivated/suspended */
  handleIsCorrect: boolean;
}

export class RepoDescribeRepoRoute {
  constructor(
    private readonly podRepo: PodRepoClient,
    private readonly handleResolver: HandleResolutionReader,
    private readonly identityRepo?: IdentityBindingRepository
  ) {}

  async handle(
    repo: string | undefined
  ): Promise<{ headers: Record<string, string>; body: RepoDescribeRepoResponse }> {
    if (!repo?.trim()) {
      throw XrpcErrors.invalidRequest('repo parameter is required');
    }

    // Resolve DID from either a DID string or a handle
    const resolved = await this.handleResolver.resolveRepoInput(repo.trim());
    if (!resolved) {
      throw XrpcErrors.repoNotFound(repo.trim());
    }

    // Optionally enrich with identity binding data when repository wiring provides it.
    const binding = this.identityRepo
      ? await this.identityRepo.getByAtprotoDid(resolved.did)
      : null;

    // A binding that still points at an outside PDS (a retired "linked"
    // account not yet detached) is not hosted here: answer exactly as for any
    // repo this server does not host.
    if (isExternalAtprotoBinding(binding)) {
      throw XrpcErrors.repoNotFound(resolved.did);
    }

    // The repository itself (RepoNotFound from the shard when there is none).
    const description = await this.podRepo.describeRepo(resolved.did);

    const resolvedHandle = resolved.handle ?? binding?.atprotoHandle ?? '';
    const handleIsCorrect = resolvedHandle
      ? (await this.handleResolver.resolveHandle(resolvedHandle)) === resolved.did
      : false;

    const collections = [...new Set(description.collections)];

    // Build a compatibility DID document with optional PDS endpoint and handle alias.
    const didDoc: Record<string, unknown> = {
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: resolved.did,
      ...(resolvedHandle ? { alsoKnownAs: [`at://${resolvedHandle}`] } : {}),
      ...(binding?.atprotoPdsEndpoint
        ? {
            service: [
              {
                id: '#atproto_pds',
                type: 'AtprotoPersonalDataServer',
                serviceEndpoint: binding.atprotoPdsEndpoint,
              },
            ],
          }
        : {}),
    };

    return {
      headers: { 'Content-Type': 'application/json' },
      body: {
        handle: resolvedHandle,
        did: resolved.did,
        didDoc,
        collections,
        // true only when handle->did round-trips to this repository DID.
        handleIsCorrect,
      },
    };
  }
}
