/**
 * com.atproto.sync.getRepo
 *
 * Streams the CAR export of a hosted AT repository from its Pod repository
 * shard: the signed head commit as the root, then MST nodes and records. With
 * `since` (a revision), only the blocks written after that revision.
 *
 * Security:
 *   - DID and `since` are validated before any request to the shard.
 *   - Nothing is buffered here: the shard's stream is piped through, so memory
 *     stays bounded whatever the repository size, and a client that goes away
 *     stops the export on the shard.
 *   - A binding that points at an outside PDS answers RepoNotFound.
 *
 * Ref: https://atproto.com/lexicon/com-atproto-sync#comatprotosyncgetrepo
 */

import type { Readable } from 'node:stream';
import type { PodRepoClient } from '../../repo/PodRepoClient.js';
import { HandleResolutionReader, isValidDid } from '../../identity/HandleResolutionReader.js';
import { XrpcErrors } from '../middleware/XrpcErrorMapper.js';
import type { IdentityBindingRepository } from '../../../core-domain/identity/IdentityBindingRepository.js';
import { isExternalAtprotoBinding } from '../../identity/ExternalAccountMode.js';

/** A revision: a TID (13 characters of sortable base32). */
const TID_RE = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;

export interface SyncGetRepoRouteDeps {
  podRepo: PodRepoClient;
  handleResolutionReader: HandleResolutionReader;
  identityRepo?: IdentityBindingRepository;
}

export interface SyncGetRepoResult {
  headers: Record<string, string>;
  body: Readable;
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
    const trimmedSince = since?.trim() || undefined;
    if (trimmedSince !== undefined && !TID_RE.test(trimmedSince)) {
      throw XrpcErrors.invalidRequest('since must be a repository revision (TID)');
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

    // 3. Stream the CAR from the owning shard (RepoNotFound when there is none).
    const car = await this.deps.podRepo.getRepo(resolved.did, trimmedSince ? { since: trimmedSince } : {});

    return {
      headers: {
        'Content-Type': 'application/vnd.ipld.car',
        'Atproto-Repo-Rev': car.rev,
        'Cache-Control': 'no-store',
      },
      body: car.body
    };
  }
}
