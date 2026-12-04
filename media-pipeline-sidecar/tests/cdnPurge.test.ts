/**
 * CDN purge: removals post the object URLs to the configured purge endpoint
 * (Cloudflare purge-by-URL format), in batches, with retries on server
 * errors; a failure is reported, never thrown, so a takedown still completes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { purgeCdnUrls } from '../src/storage/cdnPurge.ts';

function recorder(statuses: number[] = []) {
  const calls: Array<{ url: string; auth: string | null; files: string[] }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      auth: new Headers(init.headers).get('authorization'),
      files: (JSON.parse(String(init.body)) as { files: string[] }).files
    });
    return new Response('{}', { status: statuses.shift() ?? 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test('not configured: nothing is sent', async () => {
  const { calls, fetchImpl } = recorder();
  assert.equal(await purgeCdnUrls(['https://cdn.example/a.webp'], { endpoint: '', fetchImpl }), 'not-configured');
  assert.equal(calls.length, 0);
});

test('URLs are deduplicated, batched and sent with the token', async () => {
  const { calls, fetchImpl } = recorder();
  const urls = Array.from({ length: 65 }, (_, index) => `https://cdn.example/${index}.webp`);
  const result = await purgeCdnUrls([...urls, urls[0], 'not-a-url'], {
    endpoint: 'https://purge.example/zones/z/purge_cache',
    token: 'tok',
    fetchImpl
  });
  assert.equal(result, 'purged');
  assert.deepEqual(calls.map((call) => call.files.length), [30, 30, 5]);
  assert.ok(calls.every((call) => call.auth === 'Bearer tok'));
  assert.deepEqual(calls.flatMap((call) => call.files), urls);
});

test('server errors are retried; a rejection is reported without throwing', async () => {
  const retried = recorder([503, 200]);
  assert.equal(await purgeCdnUrls(['https://cdn.example/a.webp'], { endpoint: 'https://purge.example', fetchImpl: retried.fetchImpl }), 'purged');
  assert.equal(retried.calls.length, 2);

  const rejected = recorder([403]);
  assert.equal(await purgeCdnUrls(['https://cdn.example/a.webp'], { endpoint: 'https://purge.example', fetchImpl: rejected.fetchImpl }), 'failed');
  assert.equal(rejected.calls.length, 1);
});
