import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SafeBrowsingAdapter } from '../src/adapters/safeBrowsingAdapter.ts';
import { LinkSafetyChecker, sha256 } from '../src/adapters/linkSafety.ts';

const here = dirname(fileURLToPath(import.meta.url));

const checker = (status: number, listed?: string) =>
  new LinkSafetyChecker({
    provider: 'safe-browsing',
    apiKey: 'k',
    fetchImpl: (async () =>
      new Response(
        JSON.stringify(
          listed
            ? { fullHashes: [{ fullHash: sha256(listed).toString('base64'), fullHashDetails: [{ threatType: 'MALWARE' }] }] }
            : {}
        ),
        { status }
      )) as unknown as typeof fetch
  });

test('a listed media source is signalled, by hash prefix only', async () => {
  const signal = await new SafeBrowsingAdapter(checker(200, 'cdn.evil.example/a.jpg')).execute({ url: 'https://cdn.evil.example/a.jpg' });
  assert.deepEqual(signal, {
    source: 'safe-browsing',
    labels: ['malicious-source'],
    raw: { provider: 'safe-browsing', verdict: 'unsafe', threats: ['MALWARE'] }
  });
  const clean = await new SafeBrowsingAdapter(checker(200)).execute({ url: 'https://cdn.good.example/a.jpg' });
  assert.deepEqual(clean?.labels, []);
});

test('a provider outage is retried later, as before; no key or no URL is no signal', async () => {
  await assert.rejects(new SafeBrowsingAdapter(checker(503)).execute({ url: 'https://cdn.good.example/a.jpg' }), {
    name: 'RetryableMediaPipelineError'
  });
  assert.equal(await new SafeBrowsingAdapter(null).execute({ url: 'https://x.example/' }), null);
  assert.equal(await new SafeBrowsingAdapter(checker(200)).execute({}), null);
});

test('the link checker is the same file as the federation sidecar uses', () => {
  const ours = readFileSync(resolve(here, '../src/adapters/linkSafety.ts'), 'utf8');
  const theirs = readFileSync(resolve(here, '../../fedify-sidecar/src/safety/linkSafety.ts'), 'utf8');
  assert.equal(ours, theirs, 'copy fedify-sidecar/src/safety/linkSafety.ts over media-pipeline-sidecar/src/adapters/linkSafety.ts');
});
