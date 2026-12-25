/**
 * com.atproto.repo.applyWrites as the Bluesky app sends it: a post or a thread as creates with the app's own
 * record keys, all-or-nothing.
 */
import { describe, expect, it, vi } from 'vitest';
import { RepoApplyWritesRoute } from '../routes/RepoApplyWritesRoute.js';
import type { AtWriteGateway } from '../../writes/AtWriteTypes.js';
import type { AtSessionContext } from '../../auth/AtSessionTypes.js';

const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const auth = { canonicalAccountId: 'https://pod.example/alice', did: DID, handle: 'alice.pod.example' } as AtSessionContext;

function gateway(failOnRkey?: string) {
  const created: string[] = [];
  const deleted: string[] = [];
  const gw = {
    createRecord: vi.fn(async (input: { collection: string; rkey?: string }) => {
      if (input.rkey === failOnRkey) throw Object.assign(new Error('refused'), { status: 400 });
      const uri = `at://${DID}/${input.collection}/${input.rkey ?? 'auto'}`;
      created.push(uri);
      return { uri, cid: `cid-${input.rkey}`, commit: { cid: `commit-${input.rkey}`, rev: `rev-${input.rkey}` }, validationStatus: 'valid' as const };
    }),
    putRecord: vi.fn(async (input: { collection: string; rkey: string }) => ({
      uri: `at://${DID}/${input.collection}/${input.rkey}`,
      cid: 'cid-put',
    })),
    deleteRecord: vi.fn(async (input: { collection: string; rkey: string }) => {
      deleted.push(`at://${DID}/${input.collection}/${input.rkey}`);
      return {};
    }),
  };
  return { gw: gw as unknown as AtWriteGateway, raw: gw, created, deleted };
}

const post = (rkey: string, text: string) => ({
  $type: 'com.atproto.repo.applyWrites#create',
  collection: 'app.bsky.feed.post',
  rkey,
  value: { $type: 'app.bsky.feed.post', text, createdAt: '2026-12-24T00:00:00.000Z' },
});

describe('applyWrites', () => {
  it('makes a thread in order, keeping the app’s record keys and records, and answers each result', async () => {
    const { gw, raw } = gateway();
    const route = new RepoApplyWritesRoute(gw);
    const answer = await route.handle({ repo: DID, validate: true, writes: [post('3lone', 'first'), post('3ltwo', 'second')] }, auth);
    expect(raw.createRecord).toHaveBeenNthCalledWith(1, {
      repo: DID,
      collection: 'app.bsky.feed.post',
      rkey: '3lone',
      validate: true,
      record: { $type: 'app.bsky.feed.post', text: 'first', createdAt: '2026-12-24T00:00:00.000Z' },
    }, auth);
    expect(answer.body).toEqual({
      commit: { cid: 'commit-3ltwo', rev: 'rev-3ltwo' },
      results: [
        { $type: 'com.atproto.repo.applyWrites#createResult', uri: `at://${DID}/app.bsky.feed.post/3lone`, cid: 'cid-3lone', validationStatus: 'valid' },
        { $type: 'com.atproto.repo.applyWrites#createResult', uri: `at://${DID}/app.bsky.feed.post/3ltwo`, cid: 'cid-3ltwo', validationStatus: 'valid' },
      ],
    });
  });

  it('deletes what it already made when a later write fails, so a refused batch leaves nothing', async () => {
    const { gw, deleted } = gateway('3lthree');
    const route = new RepoApplyWritesRoute(gw);
    await expect(
      route.handle({ repo: DID, writes: [post('3lone', 'a'), post('3ltwo', 'b'), post('3lthree', 'c')] }, auth),
    ).rejects.toThrow('refused');
    expect(deleted).toEqual([`at://${DID}/app.bsky.feed.post/3ltwo`, `at://${DID}/app.bsky.feed.post/3lone`]);
  });

  it('writes nothing when any write in the batch is malformed or not supported', async () => {
    const { gw, raw } = gateway();
    const route = new RepoApplyWritesRoute(gw);
    const bad = [
      [post('3lone', 'a'), { ...post('3ltwo', 'b'), collection: 'app.bsky.feed.threadgate' }],
      [post('3lone', 'a'), post('3lone', 'again')],
      [post('3lone', 'a'), { ...post('../x', 'b') }],
      [post('3lone', 'a'), { $type: 'com.atproto.repo.applyWrites#create', collection: 'app.bsky.feed.post', value: 'text' }],
      [{ $type: 'something#else', collection: 'app.bsky.feed.post', rkey: '3lone' }],
      [],
      Array.from({ length: 201 }, (_, i) => post(`3l${i}`, 'x')),
    ];
    for (const writes of bad) {
      await expect(route.handle({ repo: DID, writes }, auth)).rejects.toMatchObject({ status: 400 });
    }
    expect(raw.createRecord).not.toHaveBeenCalled();
  });

  it('takes an update or a delete only as the batch’s one write', async () => {
    const { gw, raw } = gateway();
    const route = new RepoApplyWritesRoute(gw);
    const update = { $type: 'com.atproto.repo.applyWrites#update', collection: 'app.bsky.feed.post', rkey: '3lone', value: { $type: 'app.bsky.feed.post', text: 'edited', createdAt: '2026-12-24T00:00:00.000Z' } };
    const del = { $type: 'com.atproto.repo.applyWrites#delete', collection: 'app.bsky.feed.post', rkey: '3lone' };
    await expect(route.handle({ repo: DID, writes: [update] }, auth)).resolves.toMatchObject({
      body: { results: [{ $type: 'com.atproto.repo.applyWrites#updateResult', cid: 'cid-put' }] },
    });
    await expect(route.handle({ repo: DID, writes: [del] }, auth)).resolves.toMatchObject({
      body: { results: [{ $type: 'com.atproto.repo.applyWrites#deleteResult' }] },
    });
    await expect(route.handle({ repo: DID, writes: [post('3ltwo', 'a'), del] }, auth)).rejects.toMatchObject({ status: 400 });
    expect(raw.createRecord).not.toHaveBeenCalled();
  });

  it('refuses another account’s repo', async () => {
    const { gw } = gateway();
    await expect(
      new RepoApplyWritesRoute(gw).handle({ repo: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb', writes: [post('3lone', 'a')] }, auth),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('applyWrites thread replies', () => {
  it('points a reply at the CID actually written for the post before it, and leaves matching CIDs alone', async () => {
    const { gw, raw } = gateway();
    const first = post('3lone', 'first');
    const second = {
      ...post('3ltwo', 'second'),
      value: {
        $type: 'app.bsky.feed.post',
        text: 'second',
        createdAt: '2026-12-24T00:00:00.000Z',
        reply: {
          root: { uri: `at://${DID}/app.bsky.feed.post/3lone`, cid: 'client-computed' },
          parent: { uri: `at://${DID}/app.bsky.feed.post/3lone`, cid: 'cid-3lone' },
        },
      },
    };
    await new RepoApplyWritesRoute(gw).handle({ repo: DID, writes: [first, second] }, auth);
    const sent = raw.createRecord.mock.calls[1]![0] as unknown as { record: { reply: Record<string, { cid: string }> } };
    expect(sent.record.reply['root']!.cid).toBe('cid-3lone');
    expect(sent.record.reply['parent']!.cid).toBe('cid-3lone');
  });
});
