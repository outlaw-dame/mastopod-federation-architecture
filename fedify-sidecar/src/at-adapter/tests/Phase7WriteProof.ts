/**
 * V6.5 Phase 7: End-to-End Write Proof
 *
 * Proves the full canonical write path end-to-end without requiring
 * ActivityPods, a real Signing API, or a running Redis:
 *
 *   1. Boot Fastify with all XRPC routes, wired to a stand-in Pod repository
 *      shard that makes real signed commits (support/podRepoHarness.ts)
 *   2. POST /xrpc/com.atproto.server.createSession  → get accessJwt
 *   3. POST /xrpc/com.atproto.repo.createRecord      → app.bsky.feed.post
 *   4. Assert the response's { uri, cid, commit } match the repository head
 *
 * Usage:
 *   npx tsx src/at-adapter/tests/Phase7WriteProof.ts
 */

import { buildPodRepoHarness, TEST_DID, TEST_HANDLE, TEST_PASSWORD } from './support/podRepoHarness.js';

const HARNESS_PORT = 19870;

async function run() {
  console.log('\n=====================================================');
  console.log('  Phase 7 Write Proof — createSession → createRecord');
  console.log('=====================================================\n');

  const harness = await buildPodRepoHarness();
  await harness.app.listen({ port: HARNESS_PORT, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${HARNESS_PORT}`;

  try {
    console.log('[1] POST /xrpc/com.atproto.server.createSession');
    const sessionRes = await fetch(`${base}/xrpc/com.atproto.server.createSession`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: TEST_HANDLE, password: TEST_PASSWORD }),
    });
    if (!sessionRes.ok) throw new Error(`createSession failed ${sessionRes.status}: ${await sessionRes.text()}`);
    const session = (await sessionRes.json()) as { did: string; handle: string; accessJwt: string };
    console.log(`    ✓ did: ${session.did}`);

    console.log('\n[2] POST /xrpc/com.atproto.repo.createRecord');
    const createRes = await fetch(`${base}/xrpc/com.atproto.repo.createRecord`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.accessJwt}` },
      body: JSON.stringify({
        repo: TEST_DID,
        collection: 'app.bsky.feed.post',
        record: {
          $type: 'app.bsky.feed.post',
          text: 'Phase 7 write proof — first canonical post via AT!',
          createdAt: new Date().toISOString(),
        },
      }),
    });
    if (!createRes.ok) throw new Error(`createRecord failed ${createRes.status}: ${await createRes.text()}`);
    const created = (await createRes.json()) as { uri: string; cid: string; commit?: { cid: string; rev: string } };
    const head = harness.shard.headOf(TEST_DID);

    if (!created.uri.startsWith(`at://${TEST_DID}/app.bsky.feed.post/`)) throw new Error(`URI assertion failed: ${created.uri}`);
    if (!created.cid.startsWith('bafyrei')) throw new Error(`CID assertion failed: ${created.cid}`);
    if (!head || created.commit?.cid !== head.cid || created.commit?.rev !== head.rev) {
      throw new Error('Commit assertion failed: the answer does not name the repository head');
    }

    console.log('\n=====================================================');
    console.log('  PROOF PASSED');
    console.log(`  URI: ${created.uri}`);
    console.log(`  CID: ${created.cid}`);
    console.log(`  Commit: ${created.commit.cid} (rev ${created.commit.rev})`);
    console.log('=====================================================\n');
  } finally {
    await harness.close();
  }
}

run().catch((err) => {
  console.error('\n[PROOF FAILED]', err.message);
  process.exit(1);
});
