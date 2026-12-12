/**
 * com.atproto.sync.listRepos
 *
 * Every hosted repository, from the repository shards' indexes, merged here (plan v2 §2.6). Each shard pages its own
 * index by DID ascending; the sidecar asks every shard for one page after the cursor and merges them by DID.
 *
 * A shard that answers a cursor has listed everything up to that DID and nothing after it, even when its page holds
 * fewer than `limit` repositories (it skips index entries with no repository). So the merged list is cut at the
 * smallest cursor among the shards that answered one: past it, that shard has not been read yet. The answer is the
 * first `limit` of what is left, and its cursor the last DID answered (or the cut, when fewer were left), so the next
 * call resumes there on every shard without skipping a DID.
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
    // Everything up to the smallest shard cursor is complete on every shard; nothing past it is.
    let cut: string | undefined;
    for (const page of pages) {
      if (page.cursor === undefined) continue;
      if (after !== undefined && page.cursor <= after) {
        // A shard whose cursor does not advance would page forever.
        throw XrpcErrors.internal();
      }
      if (cut === undefined || page.cursor < cut) cut = page.cursor;
    }
    const merged = [...byDid.values()]
      .filter((repo) => cut === undefined || repo.did <= cut)
      .sort((a, b) => (a.did < b.did ? -1 : a.did > b.did ? 1 : 0));
    const repos = merged.slice(0, limit);
    const last = repos[repos.length - 1];
    const next = merged.length > limit ? last?.did : cut;

    return {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      body: {
        ...(next ? { cursor: next } : {}),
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
