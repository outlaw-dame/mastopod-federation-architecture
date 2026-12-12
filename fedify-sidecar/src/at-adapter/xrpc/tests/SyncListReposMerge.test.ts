/**
 * com.atproto.sync.listRepos merging shards whose pages hold fewer repositories than `limit` but still have a cursor
 * (a shard skips index entries without a repository, as activity-pods `RepoWriter.listRepos` does).
 */
import { describe, expect, it } from 'vitest';
import type { PodRepoListReposPage } from '../../repo/PodRepoClient.js';
import { SyncListReposRoute } from '../routes/SyncListReposRoute.js';

/** did:plc:aaaa...<suffix>, so the suffix orders the DIDs. */
function did(suffix: string): string {
  return `did:plc:${'a'.repeat(24 - suffix.length)}${suffix}`;
}

/** A shard index: each entry may or may not hold a repository. Pages scan `limit` entries, like the Pod's. */
class FakeShardIndex {
  /** `entries` in DID order. */
  public constructor(private readonly entries: Array<{ did: string; repo: boolean }>) {}

  public listRepos(input: { limit?: number; cursor?: string }): PodRepoListReposPage {
    const limit = input.limit ?? 500;
    const scanned = this.entries.filter((e) => input.cursor === undefined || e.did > input.cursor).slice(0, limit);
    const repos = scanned
      .filter((e) => e.repo)
      .map((e) => ({ did: e.did, head: 'bafyhead', rev: '3kaaaaaaaaaaa', active: true }));
    const last = scanned[scanned.length - 1];
    return scanned.length === limit && last ? { repos, cursor: last.did } : { repos };
  }
}

function route(shards: Record<string, FakeShardIndex>): SyncListReposRoute {
  return new SyncListReposRoute({
    shardIds: () => Object.keys(shards),
    listRepos: async (shardId: string, input?: { limit?: number; cursor?: string }) => shards[shardId]!.listRepos(input ?? {}),
  });
}

async function pageAll(listRoute: SyncListReposRoute, limit: number): Promise<{ dids: string[]; calls: number }> {
  const dids: string[] = [];
  let cursor: string | undefined;
  let calls = 0;
  do {
    calls += 1;
    if (calls > 1000) throw new Error('listRepos does not terminate');
    const { body } = await listRoute.handle(String(limit), cursor);
    expect(body.repos.length).toBeLessThanOrEqual(limit);
    dids.push(...body.repos.map((repo) => repo.did));
    cursor = body.cursor;
  } while (cursor !== undefined);
  return { dids, calls };
}

describe('listRepos across shards with sparse pages', () => {
  it('cuts the merged list at the smallest shard cursor, so no DID is skipped', async () => {
    // Shard A: bb has a repository, bc-be do not (deleted, or not created yet), bf does.
    const shardA = new FakeShardIndex([
      { did: did('bb'), repo: true },
      { did: did('bc'), repo: false },
      { did: did('bd'), repo: false },
      { did: did('be'), repo: false },
      { did: did('bf'), repo: true },
    ]);
    const shardB = new FakeShardIndex([
      { did: did('cg'), repo: true },
      { did: did('ch'), repo: true },
      { did: did('ci'), repo: true },
    ]);
    const listRoute = route({ a: shardA, b: shardB });
    const { dids } = await pageAll(listRoute, 2);
    expect(dids).toEqual([did('bb'), did('bf'), did('cg'), did('ch'), did('ci')]);

    // The first page stops at shard A's cursor (bc): past it, shard A has not been read.
    const first = await listRoute.handle('2', undefined);
    expect(first.body).toMatchObject({ cursor: did('bc'), repos: [{ did: did('bb') }] });
  });

  it('pages every DID exactly once for any limit and interleaving', async () => {
    const letters = 'bcdefghijklmnopqrstuvwxyz234567';
    const shards: Record<string, Array<{ did: string; repo: boolean }>> = { a: [], b: [], c: [] };
    const expected: string[] = [];
    let n = 0;
    for (const first of letters) {
      for (const second of letters.slice(0, 6)) {
        n += 1;
        const entry = { did: did(`${first}${second}`), repo: n % 3 !== 0 };
        shards[['a', 'b', 'c'][((n >> 1) + n) % 3]!]!.push(entry);
        if (entry.repo) expected.push(entry.did);
      }
    }
    expected.sort();
    for (const entries of Object.values(shards)) entries.sort((x, y) => (x.did < y.did ? -1 : 1));
    for (const limit of [1, 2, 3, 7, 50, 1000]) {
      const listRoute = route(Object.fromEntries(Object.entries(shards).map(([id, entries]) => [id, new FakeShardIndex(entries)])));
      const { dids } = await pageAll(listRoute, limit);
      expect(dids).toEqual(expected);
    }
  });
});
