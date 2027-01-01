/**
 * Remote media follows the sidecar's server blocks: suspended or reject_media servers are not fetched from,
 * the allow list and exact-only entries are honoured, and nothing is refused before the sidecar enforces.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MediaFederationBlocks, readOnceConnected } from '../src/remote/federationBlocks.ts';
import { RemoteMediaCache } from '../src/remote/remoteMediaCache.ts';

const snapshot = JSON.stringify({
  version: 3,
  reviewed: true,
  allow: ['threads.net'],
  entries: [
    { domain: 'bad.social', severity: 'suspend', rejectMedia: true, exactOnly: false },
    { domain: 'limited.social', severity: 'silence', rejectMedia: false, exactOnly: false },
    { domain: 'nomedia.social', severity: 'silence', rejectMedia: true, exactOnly: false },
    { domain: 'repl.co', severity: 'suspend', rejectMedia: true, exactOnly: true },
    { domain: 'threads.net', severity: 'suspend', rejectMedia: true, exactOnly: false }
  ]
});

function reader(values: Record<string, string>) {
  return async (key: string) => values[key.replace('federation:blocks:v1:', '')] ?? null;
}

test('refuses suspended and reject_media servers once enforcing', async () => {
  const blocks = new MediaFederationBlocks(
    reader({ mode: 'enforce', version: '3', 'enforce-after': '2026-01-01T00:00:00Z', snapshot }),
    () => Date.parse('2026-12-21T00:00:00Z')
  );
  assert.equal(await blocks.rejectsMediaFrom('files.bad.social'), true);
  assert.equal(await blocks.rejectsMediaFrom('nomedia.social'), true);
  assert.equal(await blocks.rejectsMediaFrom('limited.social'), false);
  assert.equal(await blocks.rejectsMediaFrom('repl.co'), true);
  assert.equal(await blocks.rejectsMediaFrom('app.repl.co'), false);
  assert.equal(await blocks.rejectsMediaFrom('cdn.threads.net'), false);
  assert.equal(await blocks.rejectsMediaFrom('ok.social'), false);
});

test('fetches as usual in report mode, before the report window ends, and when Redis is unreadable', async () => {
  const now = () => Date.parse('2026-12-21T00:00:00Z');
  const report = new MediaFederationBlocks(reader({ mode: 'report', version: '3', 'enforce-after': '2026-01-01T00:00:00Z', snapshot }), now);
  assert.equal(await report.rejectsMediaFrom('bad.social'), false);
  const early = new MediaFederationBlocks(reader({ mode: 'enforce', version: '3', 'enforce-after': '2027-01-01T00:00:00Z', snapshot }), now);
  assert.equal(await early.rejectsMediaFrom('bad.social'), false);
  const broken = new MediaFederationBlocks(async () => {
    throw new Error('down');
  }, now);
  assert.equal(await broken.rejectsMediaFrom('bad.social'), false);
});

test('reads the snapshot again when the version key moved before the snapshot was written', async () => {
  let now = Date.parse('2026-12-21T00:00:00Z');
  const values: Record<string, string> = {
    mode: 'enforce',
    version: '4',
    'enforce-after': '2026-01-01T00:00:00Z',
    snapshot // still version 3: the sidecar has bumped the key but not yet written version 4
  };
  const blocks = new MediaFederationBlocks(reader(values), () => now);
  assert.equal(await blocks.rejectsMediaFrom('new.social'), false);
  values.snapshot = JSON.stringify({
    version: 4,
    reviewed: true,
    allow: [],
    entries: [{ domain: 'new.social', severity: 'suspend', rejectMedia: true, exactOnly: false }]
  });
  now += 31_000;
  assert.equal(await blocks.rejectsMediaFrom('new.social'), true);
});

test('a parent suspension wins over a child entry, and manual blocks apply before the report window ends', async () => {
  const layered = JSON.stringify({
    version: 1,
    reviewed: true,
    allow: [],
    entries: [
      { domain: 'bad.social', severity: 'suspend', rejectMedia: true, exactOnly: false, sources: ['dni'] },
      { domain: 'sub.bad.social', severity: 'silence', rejectMedia: false, exactOnly: false, sources: ['cariad'] },
      { domain: 'manual.social', severity: 'suspend', rejectMedia: true, exactOnly: false, sources: ['manual'] }
    ]
  });
  const now = () => Date.parse('2026-12-21T00:00:00Z');
  const enforced = new MediaFederationBlocks(reader({ mode: 'enforce', version: '1', 'enforce-after': '2026-01-01T00:00:00Z', snapshot: layered }), now);
  assert.equal(await enforced.rejectsMediaFrom('x.sub.bad.social'), true);
  const early = new MediaFederationBlocks(reader({ mode: 'enforce', version: '1', snapshot: layered }), now);
  assert.equal(await early.rejectsMediaFrom('bad.social'), false);
  assert.equal(await early.rejectsMediaFrom('cdn.manual.social'), true);
});

test('a policy store that never answers does not hold a media fetch for long', async () => {
  const blocks = new MediaFederationBlocks(() => new Promise<string | null>(() => undefined));
  const started = Date.now();
  assert.equal(await blocks.rejectsMediaFrom('bad.social'), false);
  assert.ok(Date.now() - started < 3_000);
});

test('enforces lists only from a reviewed snapshot, with a 10-minute failsafe', async () => {
  const base = Date.parse('2026-12-21T00:00:00Z');
  let now = base + 60_000;
  const unreviewed = JSON.stringify({ ...JSON.parse(snapshot), reviewed: false });
  const blocks = new MediaFederationBlocks(
    reader({ mode: 'enforce', version: '3', 'enforce-after': new Date(base).toISOString(), snapshot: unreviewed }),
    () => now
  );
  assert.equal(await blocks.rejectsMediaFrom('bad.social'), false);
  now = base + 11 * 60_000;
  assert.equal(await blocks.rejectsMediaFrom('bad.social'), true);
});


test('keeps what it read when the lists are gone from Redis', async () => {
  let now = Date.parse('2026-12-21T00:00:00Z');
  let values: Record<string, string> = { mode: 'enforce', version: '3', 'enforce-after': '2026-01-01T00:00:00Z', snapshot };
  const blocks = new MediaFederationBlocks(async (key) => values[key.replace('federation:blocks:v1:', '')] ?? null, () => now);
  assert.equal(await blocks.rejectsMediaFrom('bad.social'), true);
  values = {};
  now += 60_000;
  assert.equal(await blocks.rejectsMediaFrom('bad.social'), true);
  values = { mode: 'off', version: '3' };
  now += 60_000;
  assert.equal(await blocks.rejectsMediaFrom('bad.social'), false);
});

test('does not show a saved file from a server blocked since, nor one posted by an account there', async () => {
  const store = { get: async () => null, sMembers: async () => [] };
  const cache = new RemoteMediaCache(store as never, { retentionDays: 45, rejectsHost: async (host) => host.endsWith('bad.social') });
  assert.equal(await cache.isBlocked('https://files.bad.social/a.jpg'), true);
  assert.equal(await cache.isBlocked('https://cdn.example/a.jpg', null, 'https://bad.social/users/a'), true);
  assert.equal(await cache.isBlocked('https://cdn.example/a.jpg', null, 'did:plc:abc'), false);
});

test('the first file after a start is checked: reads made while the client connects wait for it', async () => {
  const values = reader({ mode: 'enforce', version: '3', 'enforce-after': '2026-01-01T00:00:00Z', snapshot });
  let connects = 0;
  const client = {
    isOpen: false,
    ready: false,
    // As node-redis does: open at once, readable only later.
    async connect() {
      connects += 1;
      this.isOpen = true;
      await new Promise((resolve) => setTimeout(resolve, 10));
      this.ready = true;
    },
    async get(key: string) {
      if (!this.ready) throw new Error('The client is offline');
      return values(key);
    }
  };
  const blocks = new MediaFederationBlocks(readOnceConnected(client), () => Date.parse('2026-12-21T00:00:00Z'));
  assert.equal(await blocks.rejectsMediaFrom('bad.social'), true);
  assert.equal(connects, 1);
});

test('a first read that fails is tried again within a second or so, a later one at the usual pace', async () => {
  let now = Date.parse('2026-12-21T00:00:00Z');
  let down = true;
  let reads = 0;
  const values = reader({ mode: 'enforce', version: '3', 'enforce-after': '2026-01-01T00:00:00Z', snapshot });
  const blocks = new MediaFederationBlocks(async (key) => {
    reads += 1;
    if (down) throw new Error('down');
    return values(key);
  }, () => now);
  assert.equal(await blocks.rejectsMediaFrom('bad.social'), false);
  down = false;
  now += 1_500;
  assert.equal(await blocks.rejectsMediaFrom('bad.social'), true);
  down = true;
  now += 31_000;
  assert.equal(await blocks.rejectsMediaFrom('bad.social'), true);
  const before = reads;
  now += 1_500;
  assert.equal(await blocks.rejectsMediaFrom('bad.social'), true);
  assert.equal(reads, before);
});
