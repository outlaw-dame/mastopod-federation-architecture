/** Whose files these are, for the Pod dashboard's split of what the CDN served. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { CanonicalAsset } from '../src/contracts/CanonicalAsset.ts';

process.env.INTERNAL_BEARER_TOKEN = 'internal-test-token';
const { handleMediaOwners, mediaOwners } = await import('../src/server/mediaOwners.ts');

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const asset = (assetId: string, fields: Partial<CanonicalAsset>) => ({ assetId, ...fields }) as CanonicalAsset;

test('tells where a file came in from, and whether it is a copy from another server', async () => {
  const asked: string[][] = [];
  const owners = await mediaOwners([A, B, A], 'https://pod.example', async (ids) => {
    asked.push(ids);
    return [
      asset(A, { ownerId: 'https://pod.example/alice', sourceUrls: ['https://pod.example.evil/x', 'https://pod.example/alice/files/1'] }),
      asset(B, { ownerId: 'https://pod.example/bob', ownerIds: ['remote:other.example', 'https://pod.example/bob'], sourceUrls: ['https://other.example/1'] })
    ];
  });
  assert.deepEqual(asked, [[A, B]]);
  assert.deepEqual(owners, {
    [A]: { sources: ['https://pod.example/alice/files/1'], remote: false },
    [B]: { sources: [], remote: true }
  });
});

test('answers only the right token, method and body', async () => {
  const call = async (method: string, body: string, token = 'internal-test-token', url = '/internal/media/owners') => {
    const request = Object.assign(Readable.from([Buffer.from(body)]), {
      url,
      method,
      headers: { authorization: `Bearer ${token}` }
    });
    let status = 0;
    const response = { writeHead: (code: number) => (status = code), end: () => undefined };
    const handled = await handleMediaOwners(request as never, response as never);
    return handled ? status : null;
  };
  assert.equal(await call('POST', '{}', 'internal-test-token', '/internal/other'), null);
  assert.equal(await call('POST', JSON.stringify({ sha256: [A], origin: 'https://pod.example' }), 'wrong'), 401);
  assert.equal(await call('GET', ''), 405);
  const origin = 'https://pod.example';
  const bodies = [
    { sha256: 'x', origin }, { sha256: ['../x'], origin }, { sha256: Array(1001).fill(A), origin },
    { sha256: [A] }, { sha256: [A], origin: `${origin}/alice` }, { sha256: [A], origin: 'x' }
  ].map((body) => JSON.stringify(body));
  for (const body of ['', 'null', ...bodies]) assert.equal(await call('POST', body), 400, body.slice(0, 90));
  assert.equal(await call('POST', 'x'.repeat(200 * 1024)), 400);
});
