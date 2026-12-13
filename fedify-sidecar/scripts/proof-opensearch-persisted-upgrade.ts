import assert from 'node:assert/strict';
import { Client } from '@opensearch-project/opensearch';
import { OpenSearchBootstrapService } from '../src/search/service/OpenSearchBootstrapService.js';
import { DefaultOpenSearchClient, DefaultOpenSearchAuthorClient } from '../src/search/writer/OpenSearchClient.js';

if (process.env['OPENSEARCH_UPGRADE_PROOF'] !== 'confirmed' || process.env['CI'] !== 'true')
  throw new Error('Disposable CI upgrade proof only');
const mode = process.argv[2];
if (!['seed', 'upgrade', 'restore'].includes(mode ?? '') || process.argv.length !== 3)
  throw new Error('Expected seed, upgrade or restore phase');
const version = mode === 'upgrade' ? '3.10.1' : '3.8.0';
const url = 'http://127.0.0.1:19201';
const client = new Client({ node: url, requestTimeout: 30_000, maxRetries: 0 });
const bootstrap = new OpenSearchBootstrapService({
  opensearchUrl: url, opensearchSslVerify: false, maxRetries: 8,
  baseRetryDelayMs: 250, maxRetryDelayMs: 2000, bootstrapTimeoutMs: 60_000,
});
const content = new DefaultOpenSearchClient(client);
const authors = new DefaultOpenSearchAuthorClient(client);
const index = 'public-content-v1';
const authorIndex = 'public-author-v1';
const repository = 'disposable-upgrade-proof';
const snapshot = 'before-upgrade';
const owner = 'upgrade-owner';
const date = '2026-12-13T00:00:00.000Z';
const fixtures = ['upgrade-retained', 'upgrade-purge'];
async function repositoryRegistration(readonly: boolean) {
  const response = await client.snapshot.createRepository({
    repository, body: { type: 'fs', settings: { location: '/mnt/snapshots', readonly } },
  });
  assert.equal(response.body.acknowledged, true);
}
async function visible() {
  const response = await client.search({
    index, allow_partial_search_results: false,
    body: { size: 10, query: { bool: {
      must: [{ match: { text: 'papelupgradeproofsentinel' } }],
      filter: [{ term: { isDeleted: false } }],
    } }, _source: false },
  });
  assert.equal(response.body.timed_out, false);
  assert.equal(response.body._shards.failed, 0);
  return response.body.hits.hits.map((hit: { _id: string }) => hit._id).sort();
}
async function verify(expected: string[]) {
  await client.indices.refresh({ index: index + ',' + authorIndex });
  assert.deepEqual(await visible(), [...expected].sort());
  const record = await authors.get(owner);
  assert.equal(record?.displayName, 'Disposable upgrade author');
  const retained = await content.get(fixtures[0]!);
  assert.equal(retained?.text, 'papelupgradeproofsentinel');
  const mapping = (await client.indices.getMapping({ index })).body[index]?.mappings;
  assert(mapping?.properties);
  assert.equal(mapping.properties.embedding, undefined);
}
try {
  const info = await client.info();
  assert.equal(info.body.version.number, version);
  if (mode === 'seed') {
    await bootstrap.bootstrap();
    for (const [i, id] of fixtures.entries()) {
      await content.upsert(id, {
        stableDocId: id, text: 'papelupgradeproofsentinel', createdAt: date,
        indexedAt: date, isDeleted: false,
        author: { canonicalId: i === 0 ? owner : 'upgrade-withdrawn-owner' },
      });
    }
    await authors.upsert(owner, {
      stableAuthorId: owner, canonicalAccountId: owner,
      displayName: 'Disposable upgrade author', updatedAt: date,
    } as any);
    await verify(fixtures);
    await repositoryRegistration(false);
    const saved = await client.snapshot.create({
      repository, snapshot, wait_for_completion: true,
      body: { indices: index + ',' + authorIndex, include_global_state: false },
    });
    assert.equal(saved.body.snapshot.state, 'SUCCESS');
    assert.equal(saved.body.snapshot.shards.failed, 0);
    assert(saved.body.snapshot.shards.successful > 0);
  } else if (mode === 'upgrade') {
    // Verify the pre-existing projection before applying any bootstrap writes.
    await verify(fixtures);
    await bootstrap.bootstrap();
    await verify(fixtures);
    await content.deleteByAuthor({ canonicalId: 'upgrade-withdrawn-owner' });
    await verify([fixtures[0]!]);
    assert.equal(await content.get(fixtures[1]!), null);
  } else {
    assert.equal((await client.indices.exists({ index })).body, false);
    assert.equal((await client.indices.exists({ index: authorIndex })).body, false);
    await repositoryRegistration(true);
    const restored = await client.snapshot.restore({
      repository, snapshot, wait_for_completion: true,
      body: { indices: index + ',' + authorIndex, include_global_state: false },
    });
    assert.equal(restored.body.snapshot.shards.failed, 0);
    assert(restored.body.snapshot.shards.successful > 0);
    await verify(fixtures);
  }
  console.log(JSON.stringify({ proof: 'disposable-opensearch-upgrade-rollback', phase: mode, version, ok: true }));
} finally {
  await bootstrap.close();
  await client.close();
}
