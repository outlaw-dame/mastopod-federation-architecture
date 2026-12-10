import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildPodRepoHarness,
  TEST_DID,
  type PodRepoHarness,
} from './support/podRepoHarness.js';

function jsonBody(response: { body: string }): unknown {
  return JSON.parse(response.body);
}

describe('Phase 7 regressions (on the real Pod repository)', () => {
  let harness: PodRepoHarness;

  beforeEach(async () => {
    harness = await buildPodRepoHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  it('commits a native write through applyWrites and exposes the same commit as getLatestCommit', async () => {
    const genesis = harness.shard.headOf(TEST_DID)!;
    const accessJwt = await harness.createAccessJwt();

    const createResponse = await harness.app.inject({
      method: 'POST',
      url: '/xrpc/com.atproto.repo.createRecord',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessJwt}`,
      },
      payload: {
        repo: TEST_DID,
        collection: 'app.bsky.feed.post',
        record: {
          $type: 'app.bsky.feed.post',
          text: 'phase 7 regression write',
          createdAt: new Date().toISOString(),
        },
      },
    });

    expect(createResponse.statusCode).toBe(200);
    const created = jsonBody(createResponse) as { uri: string; cid: string; commit?: { cid: string; rev: string } };
    expect(created.uri.startsWith(`at://${TEST_DID}/app.bsky.feed.post/`)).toBe(true);
    expect(created.cid).toMatch(/^bafyrei/);

    // One commit on the shard, after genesis; the answer names it.
    expect(harness.shard.commitCount).toBe(1);
    const head = harness.shard.headOf(TEST_DID)!;
    expect(head.rev > genesis.rev).toBe(true);
    expect(created.commit).toEqual({ cid: head.cid, rev: head.rev });

    const latestCommitResponse = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.sync.getLatestCommit?did=${encodeURIComponent(TEST_DID)}`,
    });

    expect(latestCommitResponse.statusCode).toBe(200);
    expect(jsonBody(latestCommitResponse)).toEqual({ cid: head.cid, rev: head.rev });
    expect(latestCommitResponse.headers['atproto-repo-rev']).toBe(head.rev);
  });

  it('returns 401 AuthRequired on bad password', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/xrpc/com.atproto.server.createSession',
      headers: { 'content-type': 'application/json' },
      payload: { identifier: TEST_DID, password: 'wrong-password' },
    });

    expect(response.statusCode).toBe(401);
    expect(jsonBody(response)).toEqual({
      error: 'AuthRequired',
      message: 'Invalid identifier or password',
    });
  });

  it('returns a profile write result and reads back the full record value', async () => {
    const accessJwt = await harness.createAccessJwt();

    const putResponse = await harness.app.inject({
      method: 'POST',
      url: '/xrpc/com.atproto.repo.putRecord',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessJwt}`,
      },
      payload: {
        repo: TEST_DID,
        collection: 'app.bsky.actor.profile',
        rkey: 'self',
        record: {
          $type: 'app.bsky.actor.profile',
          displayName: 'Regression Profile',
          description: 'profile write should surface a result',
        },
      },
    });

    expect(putResponse.statusCode).toBe(200);
    const putBody = jsonBody(putResponse) as { uri: string; cid: string };
    expect(putBody.uri).toBe(`at://${TEST_DID}/app.bsky.actor.profile/self`);
    expect(putBody.cid).toMatch(/^bafyrei/);

    const readResponse = await harness.app.inject({
      method: 'GET',
      url:
        '/xrpc/com.atproto.repo.getRecord' +
        `?repo=${encodeURIComponent(TEST_DID)}` +
        `&collection=${encodeURIComponent('app.bsky.actor.profile')}` +
        '&rkey=self',
    });

    expect(readResponse.statusCode).toBe(200);
    const read = jsonBody(readResponse) as { uri: string; cid: string; value: Record<string, unknown> };
    expect(read.uri).toBe(`at://${TEST_DID}/app.bsky.actor.profile/self`);
    expect(read.cid).toBe(putBody.cid);
    // The full record, not a {$type} stub.
    expect(read.value).toMatchObject({
      $type: 'app.bsky.actor.profile',
      displayName: 'Regression Profile',
      description: 'profile write should surface a result',
    });
  });
});
