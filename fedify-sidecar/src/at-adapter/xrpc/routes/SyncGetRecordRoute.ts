/**
 * com.atproto.sync.getRecord
 *
 * The proof CAR of one record: the signed head commit (root), the MST nodes on the record's path and the record block
 * (or the nodes that prove it is absent), streamed from the owning repository shard (`getRecordProof`, plan v2 §2.6)
 * and piped through unbuffered, like sync.getRepo. A client that goes away stops the read on the shard.
 *
 * Ref: https://atproto.com/lexicon/com-atproto-sync#comatprotosyncgetrecord
 */

import type { Readable } from 'node:stream';
import type { PodRepoClient } from '../../repo/PodRepoClient.js';
import { isValidDid } from '../../identity/HandleResolutionReader.js';
import { isExternalAtprotoBinding } from '../../identity/ExternalAccountMode.js';
import type { IdentityBindingRepository } from '../../../core-domain/identity/IdentityBindingRepository.js';
import { XrpcErrors } from '../middleware/XrpcErrorMapper.js';

/** NSID: 3+ segments of letters, digits and hyphens; the last (name) segment letters and digits only. */
const NSID_RE = /^[a-zA-Z]([a-zA-Z0-9-]{0,62})?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,62})?)+(\.[a-zA-Z]([a-zA-Z0-9]{0,62})?)$/;
/** Record key grammar of the ATProto spec: 1-512 of [A-Za-z0-9._:~-], not "." or "..". */
const RKEY_RE = /^[A-Za-z0-9._:~-]{1,512}$/;

export class SyncGetRecordRoute {
  constructor(
    private readonly podRepo: Pick<PodRepoClient, 'getRecordProof'>,
    private readonly identityRepo?: IdentityBindingRepository
  ) {}

  async handle(
    did: string | undefined,
    collection: string | undefined,
    rkey: string | undefined
  ): Promise<{ headers: Record<string, string>; body: Readable }> {
    const trimmedDid = did?.trim();
    const trimmedCollection = collection?.trim();
    const trimmedRkey = rkey?.trim();
    if (!trimmedDid) throw XrpcErrors.invalidRequest('did parameter is required');
    if (!trimmedCollection) throw XrpcErrors.invalidRequest('collection parameter is required');
    if (!trimmedRkey) throw XrpcErrors.invalidRequest('rkey parameter is required');
    if (!isValidDid(trimmedDid)) throw XrpcErrors.invalidDid(trimmedDid);
    if (trimmedCollection.length > 317 || !NSID_RE.test(trimmedCollection)) {
      throw XrpcErrors.invalidCollection(trimmedCollection);
    }
    if (!RKEY_RE.test(trimmedRkey) || trimmedRkey === '.' || trimmedRkey === '..') {
      throw XrpcErrors.invalidRkey(trimmedRkey);
    }

    const binding = this.identityRepo ? await this.identityRepo.getByAtprotoDid(trimmedDid) : null;
    if (isExternalAtprotoBinding(binding)) throw XrpcErrors.repoNotFound(trimmedDid);

    const car = await this.podRepo.getRecordProof(trimmedDid, trimmedCollection, trimmedRkey);
    return {
      headers: {
        'Content-Type': 'application/vnd.ipld.car',
        'Atproto-Repo-Rev': car.rev,
        'Cache-Control': 'no-store',
      },
      body: car.body,
    };
  }
}
