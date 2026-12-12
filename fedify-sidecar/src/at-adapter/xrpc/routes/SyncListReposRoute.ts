/**
 * com.atproto.sync.listRepos
 *
 * Every hosted repository, from the repository shards' indexes, merged here (plan v2 §2.6). Each shard pages its own
 * index by DID ascending; the sidecar asks every shard for one page after the cursor, merges them by DID, and answers
 * the first `limit`. The cursor is the last DID answered, so the next call resumes exactly there on every shard.
 *
 * Fails closed: a shard that is not configured or does not answer fails the whole call (503), never a partial list
 * that would look complete.
 *
 * Ref: https://atproto.com/lexicon/com-atproto-sync#comatprotosynclistrepos
 */

import type { PodRepoClient, PodRepoListedRepo } from '../../repo/PodRepoClient.js';
import { isRepoDid } from '../../repo/PodRepoClient.js';
import { XrpcErrors } from '../middleware/XrpcErrorMapper.js';

export const LIST_REPOS_DEFAULT_LIMIT = 500;
export const LIST_REPOS_MAX_LIMIT = 1000;

export interface SyncListReposResponse {
  cursor?: string;
  repos: Array<{ did: string; head: string; rev: string; active?: boolean; status?: string }>;
}

export class SyncListReposRoute {
  constructor(private readonly podRepo: Pick<PodRepoClient, 'shardIds' | 'listRepos'>) {}

  async handle(
    limitValue: string | undefined,
    cursor: string | undefined
  ): Promise<{ headers: Record<string, string>; body: SyncListReposResponse }> {
    let limit = LIST_REPOS_DEFAULT_LIMIT;
    if (limitValue !== undefined && limitValue !== '') {
      if (!/^\d{1,4}$/.test(limitValue)) throw XrpcErrors.invalidRequest('limit must be an integer from 1 to 1000');
      limit = Number(limitValue);
      if (limit < 1 || limit > LIST_REPOS_MAX_LIMIT) {
        throw XrpcErrors.invalidRequest('limit must be an integer from 1 to 1000');
      }
    }
    const after = cursor?.trim() || undefined;
    if (after !== undefined && !isRepoDid(after)) {
      throw XrpcErrors.invalidRequest('cursor must be a DID from a previous listRepos answer');
    }

    const shardIds = this.podRepo.shardIds();
    const pages = await Promise.all(
      shardIds.map((shardId) => this.podRepo.listRepos(shardId, { limit, ...(after ? { cursor: after } : {}) }))
    );

    const byDid = new Map<string, PodRepoListedRepo>();
    for (const page of pages) {
      for (const repo of page.repos) {
        // Keyset: only DIDs after the cursor, whatever a shard answers.
        if (after !== undefined && repo.did <= after) continue;
        if (!byDid.has(repo.did)) byDid.set(repo.did, repo);
      }
    }
    const merged = [...byDid.values()].sort((a, b) => (a.did < b.did ? -1 : a.did > b.did ? 1 : 0));
    const repos = merged.slice(0, limit);
    const more = merged.length > limit || pages.some((page) => page.cursor !== undefined);
    const last = repos[repos.length - 1];

    return {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      body: {
        ...(more && last ? { cursor: last.did } : {}),
        repos: repos.map((repo) => ({
          did: repo.did,
          head: repo.head,
          rev: repo.rev,
          active: repo.active,
          ...(repo.status ? { status: repo.status } : {}),
        })),
      },
    };
  }
}
