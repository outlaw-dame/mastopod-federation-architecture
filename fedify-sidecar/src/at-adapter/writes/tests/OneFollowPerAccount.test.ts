/** A repeated follow, from any app: the repository keeps one record, and the sidecar forgets the one it replaced. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LocalFollowObservation } from '../../ingress/AtIngressRelevancePolicy.js';
import { buildPodRepoHarness, TEST_DID, type PodRepoHarness } from '../../tests/support/podRepoHarness.js';

const FOLLOW = 'app.bsky.graph.follow';
const BOB = 'did:plc:bobbbbbbbbbbbbbbbbbbbbbb';

describe('one follow record per followed account', () => {
  let harness: PodRepoHarness;
  let observed: LocalFollowObservation[];

  beforeEach(async () => {
    observed = [];
    harness = await buildPodRepoHarness({
      followObserver: { observeLocalFollow: async (observation) => void observed.push(observation) },
    });
  });

  afterEach(async () => {
    await harness.close();
  });

  async function call(method: string, payload: Record<string, unknown>) {
    return harness.app.inject({
      method: 'POST',
      url: `/xrpc/com.atproto.repo.${method}`,
      headers: { authorization: `Bearer ${await harness.createAccessJwt()}` },
      payload: { repo: TEST_DID, collection: FOLLOW, ...payload },
    });
  }

  async function follow(createdAt: string): Promise<string> {
    const response = await call('createRecord', { record: { $type: FOLLOW, subject: BOB, createdAt } });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().uri as string;
  }

  const stored = async () =>
    (await harness.podRepo.listRecords({ did: TEST_DID, collection: FOLLOW })).records.map((record) => record.uri);

  /** Follow records the allowlist still counts. */
  const counted = () => {
    const refs = new Set<string>();
    for (const { action, followRefId } of observed) {
      if (action === 'create') refs.add(followRefId);
      else refs.delete(followRefId);
    }
    return refs.size;
  };

  it('replaces the earlier record, and one unfollow is then enough', async () => {
    const first = await follow('2026-12-24T10:55:00.000Z');
    harness.events.length = 0;
    const second = await follow('2026-12-24T10:56:00.000Z');
    expect(second).not.toBe(first);
    expect(await stored()).toEqual([second]);

    const active = (await harness.aliasStore.listByDid(TEST_DID)).filter((alias) => !alias.deletedAt);
    expect(active.map((alias) => alias.rkey)).toEqual([second.split('/').pop()]);
    expect(counted()).toBe(1);
    // The account still follows, so nothing may read the replacement as an unfollow.
    const commits = harness.events.filter((event) => event.topic === 'at.commit.v1');
    expect(commits.flatMap((commit) => (commit.event['ops'] as { action: string }[]).map((op) => op.action))).toEqual(['create']);

    const unfollow = await call('deleteRecord', { rkey: second.split('/').pop() });
    expect(unfollow.statusCode, unfollow.body).toBe(200);
    expect(await stored()).toEqual([]);
    expect(counted()).toBe(0);
  });
});
