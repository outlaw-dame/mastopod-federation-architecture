/**
 * com.atproto.repo.listMissingBlobs: blobs that records in the caller's repo
 * reference but this server does not hold (the account-migration flow).
 */

import type { AtSessionContext } from '../../auth/AtSessionTypes.js';
import type { AtBlobLifecycle } from '../../blob/AtBlobLifecycle.js';
import { XrpcErrors } from '../middleware/XrpcErrorMapper.js';

export class RepoListMissingBlobsRoute {
  constructor(private readonly deps: { blobLifecycle: AtBlobLifecycle }) {}

  async handle(query: { cursor?: string; limit?: string }, auth: AtSessionContext) {
    const parsedLimit = query.limit === undefined ? 500 : Number(query.limit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
      throw XrpcErrors.invalidRequest('limit must be an integer from 1 to 1000');
    }
    const page = await this.deps.blobLifecycle.listMissingBlobs(auth.did, { cursor: query.cursor, limit: parsedLimit });
    return {
      headers: { 'Content-Type': 'application/json' },
      body: { blobs: page.blobs, ...(page.cursor ? { cursor: page.cursor } : {}) },
    };
  }
}
