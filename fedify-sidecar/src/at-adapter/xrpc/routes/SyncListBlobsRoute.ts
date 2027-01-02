/**
 * com.atproto.sync.listBlobs: CIDs of the blobs records in a repo reference
 * (never temporary uploads), for account migration and mirroring.
 */

import type { AtBlobLifecycle } from '../../blob/AtBlobLifecycle.js';
import type { HandleResolutionReader } from '../../identity/HandleResolutionReader.js';
import { isValidDid } from '../../identity/HandleResolutionReader.js';
import { XrpcErrors } from '../middleware/XrpcErrorMapper.js';
import type { AtAccountStatus } from './SyncGetBlobRoute.js';

export interface SyncListBlobsRouteDeps {
  blobLifecycle: AtBlobLifecycle;
  handleResolutionReader: HandleResolutionReader;
  accountStatus?: (did: string) => Promise<AtAccountStatus | null>;
}

export class SyncListBlobsRoute {
  constructor(private readonly deps: SyncListBlobsRouteDeps) {}

  async handle(did: string | undefined, cursor: string | undefined, limit: string | undefined, options: { owner?: boolean } = {}) {
    if (!did || !isValidDid(did.trim())) throw XrpcErrors.invalidRequest('did parameter is required');
    const resolved = await this.deps.handleResolutionReader.resolveRepoInput(did.trim());
    if (!resolved) throw XrpcErrors.repoNotFound(did.trim());
    const status = this.deps.accountStatus ? await this.deps.accountStatus(resolved.did) : null;
    if (status === 'takendown') throw XrpcErrors.repoTakendown(resolved.did);
    if (status === 'suspended') throw XrpcErrors.repoSuspended(resolved.did);
    if (status === 'deactivated' && !options.owner) throw XrpcErrors.repoDeactivated(resolved.did);
    const parsedLimit = limit === undefined ? 500 : Number(limit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
      throw XrpcErrors.invalidRequest('limit must be an integer from 1 to 1000');
    }
    const page = await this.deps.blobLifecycle.listBlobs(resolved.did, { cursor, limit: parsedLimit });
    return {
      headers: { 'Content-Type': 'application/json' },
      body: { cids: page.cids, ...(page.cursor ? { cursor: page.cursor } : {}) },
    };
  }
}
