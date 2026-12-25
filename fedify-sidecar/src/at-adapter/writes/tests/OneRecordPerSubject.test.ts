/**
 * A repeated follow, block, like or repost, from any app: the repository keeps one record, and the sidecar forgets
 * the one it replaced without treating it as undone.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AtBlockRelationService, type AtBlockNotice } from '../../blocks/AtBlockRelationService.js';
import { InMemoryAtBlockRelationStore } from '../../blocks/AtBlockRelationStore.js';
import type { LocalFollowObservation } from '../../ingress/AtIngressRelevancePolicy.js';
import { buildPodRepoHarness, TEST_DID, type PodRepoHarness } from '../../tests/support/podRepoHarness.js';

const FOLLOW = 'app.bsky.graph.follow';
const BLOCK = 'app.bsky.graph.block';
const LIKE = 'app.bsky.feed.like';
const REPOST = 'app.bsky.feed.repost';
const BOB = 'did:plc:bobbbbbbbbbbbbbbbbbbbbbb';
const POST_REF = {
  uri: `at://${BOB}/app.bsky.feed.post/3kaaaaaaaaaa2`,
  cid: 'bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454',
};

describe('one record per subject', () => {
  let harness: PodRepoHarness;
  let blocks: AtBlockRelationService;
  let observed: LocalFollowObservation[];
  let notices: AtBlockNotice[];
  let blockedAtEachNotice: boolean[];

  beforeEach(async () => {
    observed = [];
    notices = [];
    blockedAtEachNotice = [];
    harness = await buildPodRepoHarness({
      followObserver: { observeLocalFollow: async (observation) => void observed.push(observation) },
      blockRelations: (identityRepo) =>
        (blocks = new AtBlockRelationService({
          store: new InMemoryAtBlockRelationStore(),
          identityRepo,
          notifier: {
            notify: async (notice) => {
              notices.push(notice);
              blockedAtEachNotice.push((await blocks.relationship(TEST_DID, BOB)).blocking);
            },
          },
        })),
    });
  });

  afterEach(async () => {
    await harness.close();
  });

  async function call(method: string, payload: Record<string, unknown>) {
    const response = await harness.app.inject({
      method: 'POST',
      url: `/xrpc/com.atproto.repo.${method}`,
      headers: { authorization: `Bearer ${await harness.createAccessJwt()}` },
      payload: { repo: TEST_DID, ...payload },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as { uri: string };
  }

  const write = async (collection: string, subject: unknown, minute: number) =>
    (await call('createRecord', {
      collection,
      record: { $type: collection, subject, createdAt: `2026-12-24T10:${minute}:00.000Z` },
    })).uri;

  const remove = (uri: string) => {
    const [collection, rkey] = uri.split('/').slice(-2);
    return call('deleteRecord', { collection, rkey });
  };

  const stored = async (collection: string) =>
    (await harness.podRepo.listRecords({ did: TEST_DID, collection })).records.map((record) => record.uri);

  /** Follow records the allowlist still counts. */
  const counted = () => {
    const refs = new Set<string>();
    for (const { action, followRefId } of observed) {
      if (action === 'create') refs.add(followRefId);
      else refs.delete(followRefId);
    }
    return refs.size;
  };

  it.each([
    [FOLLOW, BOB],
    [BLOCK, BOB],
    [LIKE, POST_REF],
    [REPOST, POST_REF],
  ])('%s: replaces the earlier record, and one delete is then enough', async (collection, subject) => {
    const first = await write(collection, subject, 55);
    harness.events.length = 0;
    const second = await write(collection, subject, 56);
    expect(second).not.toBe(first);
    expect(await stored(collection)).toEqual([second]);

    const active = (await harness.aliasStore.listByDid(TEST_DID)).filter((alias) => !alias.deletedAt);
    expect(active.map((alias) => alias.atUri)).toEqual([second]);
    // Nothing may read the replacement as an unfollow, unblock, unlike or un-repost.
    const commits = harness.events.filter((event) => event.topic === 'at.commit.v1');
    expect(commits.flatMap((commit) => (commit.event['ops'] as { action: string }[]).map((op) => op.action))).toEqual(['create']);

    await remove(second);
    expect(await stored(collection)).toEqual([]);
  });

  it('a followed account stays on the allowlist until the one unfollow', async () => {
    await write(FOLLOW, BOB, 55);
    const second = await write(FOLLOW, BOB, 56);
    expect(counted()).toBe(1);
    await remove(second);
    expect(counted()).toBe(0);
  });

  it('a block holds while its record is replaced, and ActivityPods never hears that it ended', async () => {
    await write(BLOCK, BOB, 55);
    const second = await write(BLOCK, BOB, 56);
    expect(notices.map((notice) => notice.event)).not.toContain('block.deleted');
    expect(blockedAtEachNotice).not.toContain(false);
    expect((await blocks.relationship(TEST_DID, BOB)).blocking).toBe(true);

    await remove(second);
    expect((await blocks.relationship(TEST_DID, BOB)).blocking).toBe(false);
    expect(notices.at(-1)?.event).toBe('block.deleted');
  });
});
