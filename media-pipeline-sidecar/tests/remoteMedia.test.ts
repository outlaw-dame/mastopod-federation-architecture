/**
 * Remote media cache: one retention setting (days since last view), refetch
 * after eviction, takedowns checked before serving, and signed proxy links.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RemoteMediaCache,
  remoteSourceId,
  signRemoteProxyPath,
  verifyRemoteProxyPath,
  verifyRemoteProxyPathWithRotation,
  type RemoteCacheStore
} from '../src/remote/remoteMediaCache.ts';

class MemoryStore implements RemoteCacheStore {
  values = new Map<string, string>();
  zsets = new Map<string, Map<string, number>>();
  sets = new Map<string, Set<string>>();

  async get(key: string) { return this.values.get(key) ?? null; }
  async set(key: string, value: string, options?: { NX?: boolean }) {
    if (options?.NX && this.values.has(key)) return null;
    this.values.set(key, value);
    return 'OK';
  }
  async del(keys: string | string[]) {
    let removed = 0;
    // Like Redis DEL: removes a key of any type.
    for (const key of Array.isArray(keys) ? keys : [keys]) if (this.values.delete(key) || this.sets.delete(key)) removed += 1;
    return removed;
  }
  async zAdd(key: string, members: Array<{ score: number; value: string }>) {
    const zset = this.zsets.get(key) ?? new Map<string, number>();
    for (const member of members) zset.set(member.value, member.score);
    this.zsets.set(key, zset);
    return members.length;
  }
  async zRem(key: string, members: string | string[]) {
    let removed = 0;
    for (const member of Array.isArray(members) ? members : [members]) if (this.zsets.get(key)?.delete(member)) removed += 1;
    return removed;
  }
  async zRangeByScore(key: string, min: number | string, max: number | string, options?: { LIMIT: { offset: number; count: number } }) {
    const lo = min === '-inf' ? -Infinity : Number(min);
    const hi = max === '+inf' ? Infinity : Number(max);
    const items = [...(this.zsets.get(key) ?? new Map()).entries()]
      .filter(([, score]) => score >= lo && score <= hi)
      .sort((a, b) => a[1] - b[1])
      .map(([value]) => value);
    return options ? items.slice(options.LIMIT.offset, options.LIMIT.offset + options.LIMIT.count) : items;
  }
  async sAdd(key: string, members: string | string[]) {
    const set = this.sets.get(key) ?? new Set<string>();
    for (const member of Array.isArray(members) ? members : [members]) set.add(member);
    this.sets.set(key, set);
    return 1;
  }
  async sRem(key: string, members: string | string[]) {
    for (const member of Array.isArray(members) ? members : [members]) this.sets.get(key)?.delete(member);
    return 1;
  }
  async sCard(key: string) { return this.sets.get(key)?.size ?? 0; }
  async sMembers(key: string) { return [...(this.sets.get(key) ?? [])]; }
  async incr(key: string) {
    const next = Number(this.values.get(key) ?? '0') + 1;
    this.values.set(key, String(next));
    return next;
  }
  async expire() { return true; }
  hashes = new Map<string, Map<string, string>>();
  async hSetNX(key: string, field: string, value: string) {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    this.hashes.set(key, hash);
    if (hash.has(field)) return false;
    hash.set(field, value);
    return true;
  }
  async hGet(key: string, field: string) { return this.hashes.get(key)?.get(field) ?? null; }
  async hDel(key: string, field: string) { return this.hashes.get(key)?.delete(field) ? 1 : 0; }
  async incrBy(key: string, by: number) {
    const next = Number(this.values.get(key) ?? '0') + by;
    this.values.set(key, String(next));
    return next;
  }
}

const { parseByteLimit } = await import('../src/config/config.ts');
const DAY = 24 * 60 * 60 * 1000;
const SHA = 'a'.repeat(64);
const URL_A = 'https://mastodon.example/system/media_attachments/files/1/original/photo.jpg';
const URL_B = 'https://cdn.other.example/img/same-bytes.jpg';

function setup() {
  const clock = { t: Date.UTC(2026, 11, 3) };
  const store = new MemoryStore();
  const cache = new RemoteMediaCache(store, { retentionDays: 45, now: () => clock.t });
  const removed: string[] = [];
  const remover = async (sha: string) => { removed.push(sha); };
  return { clock, store, cache, removed, remover };
}

test('remote media unviewed for 45 days is dropped; a view restarts the clock', async () => {
  const { clock, cache, removed, remover } = setup();
  await cache.record(URL_A, SHA, 'image/webp');
  clock.t += 44 * DAY;
  await cache.touch(URL_A);
  clock.t += 44 * DAY;
  assert.equal(await cache.evictUnviewed(remover), 0);
  assert.ok(await cache.lookup(URL_A));

  clock.t += 2 * DAY;
  assert.equal(await cache.evictUnviewed(remover), 1);
  assert.equal(await cache.lookup(URL_A), null);
  assert.deepEqual(removed, [SHA]);
});

test('over the size limit, what was viewed longest ago goes first, but not what is pinned or in use', async () => {
  const { clock, cache, removed, remover } = setup();
  const file = (n: number) => ({ url: `https://loops.example/v/${n}.mp4`, sha: String(n).repeat(64) });
  for (const n of [1, 2, 3, 4, 5]) {
    await cache.record(file(n).url, file(n).sha, 'video/mp4', remover, 30);
    clock.t += DAY;
  }
  await cache.pin(file(1).url, 'https://pods.example/posts/1');
  await cache.touch(file(2).url);
  // The same bytes from a second source count once.
  await cache.record('https://mirror.example/5.mp4', file(5).sha, 'video/mp4', remover, 30);
  assert.equal(await cache.totalBytes(), 150);
  assert.equal(await cache.evictOverLimit(150, remover), 0);
  assert.equal(await cache.evictOverLimit(0, remover), 0);

  // 1 is pinned, 2 was just viewed: 3 and 4 go, which is enough.
  assert.equal(await cache.evictOverLimit(100, remover, 2), 2);
  assert.deepEqual(removed, [file(3).sha, file(4).sha]);
  assert.equal(await cache.totalBytes(), 90);

  // Nothing left but what stays: it ends, over the limit or not.
  assert.equal(await cache.evictOverLimit(10, remover, 1), 1);
  assert.deepEqual(removed, [file(3).sha, file(4).sha]);
  assert.ok(await cache.lookup(file(1).url));
  assert.ok(await cache.lookup('https://mirror.example/5.mp4'));
});

test('the size limit is whole bytes, or the default', () => {
  assert.equal(parseByteLimit('1000', 5), 1000);
  assert.equal(parseByteLimit(' 0 ', 5), 0);
  for (const value of [undefined, '', '50GB', '-1', '1.5', '99999999999999999999']) assert.equal(parseByteLimit(value, 5), 5);
});

test('files cached before sizes were kept are counted once', async () => {
  const { cache, remover } = setup();
  await cache.record(URL_A, SHA, 'image/webp');
  await cache.record(URL_B, SHA, 'image/webp');
  assert.equal(await cache.totalBytes(), 0);
  await cache.record('https://mastodon.example/unreadable.jpg', 'b'.repeat(64), 'image/webp');
  const sizeOf = async (sha: string) => { if (sha === SHA) return 40; throw new Error('unreadable record'); };
  await cache.countExisting(sizeOf);
  await cache.countExisting(sizeOf);
  assert.equal(await cache.totalBytes(), 40);
  await cache.block({ sha256: SHA }, 'test', remover);
  assert.equal(await cache.totalBytes(), 0);
});

test('bytes stay while another source still points at them', async () => {
  const { clock, cache, removed, remover } = setup();
  await cache.record(URL_A, SHA, 'image/webp');
  clock.t += 30 * DAY;
  await cache.record(URL_B, SHA, 'image/webp');
  clock.t += 16 * DAY;
  assert.equal(await cache.evictUnviewed(remover), 1);
  assert.deepEqual(removed, []);
  assert.ok(await cache.lookup(URL_B));
});

test('bytes that could not be removed are removed later, unless they are in use again', async () => {
  const { clock, cache, removed, remover } = setup();
  const OTHER = 'c'.repeat(64);
  await cache.record(URL_A, SHA, 'image/webp');
  await cache.record(URL_B, OTHER, 'image/webp');
  clock.t += 46 * DAY;
  // An upload holds one; storage doesn't answer for the other.
  assert.equal(await cache.evictUnviewed(async () => false), 2);
  assert.equal(await cache.retryRemovals(async () => { throw new Error('storage'); }), 0);
  await cache.record(URL_B, OTHER, 'image/webp');
  assert.equal(await cache.retryRemovals(remover), 1);
  assert.deepEqual(removed, [SHA]);
  assert.equal(await cache.retryRemovals(remover), 0);
  assert.ok(await cache.lookup(URL_B));
});

test('a takedown by URL or by hash is checked before serving and drops the cached copy', async () => {
  const { cache, removed, remover } = setup();
  await cache.record(URL_A, SHA, 'image/webp');
  await cache.record(URL_B, SHA, 'image/webp');
  await cache.block({ sha256: SHA }, 'MOD-9', remover);
  assert.equal(await cache.isBlocked(URL_A, SHA), true);
  assert.equal(await cache.lookup(URL_A), null);
  assert.equal(await cache.lookup(URL_B), null);
  assert.deepEqual(removed, [SHA]);

  await cache.unblock({ sha256: SHA });
  assert.equal(await cache.isBlocked(URL_A, SHA), false);
  await cache.block({ sourceUrl: URL_A }, 'MOD-10', remover);
  assert.equal(await cache.isBlocked(URL_A), true);
  assert.equal(await cache.isBlocked(URL_B), false);
});

test('one view starts one fetch', async () => {
  const { cache } = setup();
  assert.equal(await cache.claimFetch(URL_A), true);
  assert.equal(await cache.claimFetch(URL_A), false);
  await cache.record(URL_A, SHA, 'image/webp');
  assert.equal(await cache.claimFetch(URL_A), true);
});

test('a fetch is given up only when nobody waits for it, and the next view starts a new one', async () => {
  const { cache, store } = setup();
  const wanted = `media:remote:wanted:${remoteSourceId(URL_A)}`;
  store.expire = async (key: string) => store.values.has(key);

  await cache.keepWanted(URL_A, 10);
  assert.equal(await cache.claimFetch(URL_A), true);
  assert.equal(await cache.giveUpUnwanted(URL_A), false);
  assert.equal(await cache.isFetching(URL_A), true);

  store.values.delete(wanted); // its time ran out
  assert.equal(await cache.giveUpUnwanted(URL_A), true);
  assert.equal(await cache.claimFetch(URL_A), true);
});

test('a pinned file is never given up', async () => {
  const { cache } = setup();
  await cache.pin(URL_A, 'https://pod.example/alice/posts/1');
  await cache.claimFetch(URL_A);
  assert.equal(await cache.giveUpUnwanted(URL_A), false);
  assert.equal(await cache.isFetching(URL_A), true);
});

test('whoever comes just as a fetch is given up still gets it, once', async () => {
  const { cache, store } = setup();
  store.expire = async (key: string) => store.values.has(key);
  const del = store.del.bind(store);
  await cache.claimFetch(URL_A);
  // A reader who found it being fetched, so started none.
  store.del = async (keys) => { await cache.keepWanted(URL_A, 10); return del(keys); };
  assert.equal(await cache.giveUpUnwanted(URL_A), false);
  assert.equal(await cache.isFetching(URL_A), true);

  store.values.delete(`media:remote:wanted:${remoteSourceId(URL_A)}`);
  // A reader who came after the claim went, and started one.
  store.del = async (keys) => { const removed = await del(keys); await cache.keepWanted(URL_A, 10); await cache.claimFetch(URL_A); return removed; };
  assert.equal(await cache.giveUpUnwanted(URL_A), true);
  assert.equal(await cache.isFetching(URL_A), true);
});

test('URLs are keyed without their fragment and must be http(s) without credentials', () => {
  assert.equal(remoteSourceId(`${URL_A}#x`), remoteSourceId(URL_A));
  assert.throws(() => remoteSourceId('file:///etc/passwd'));
  assert.throws(() => remoteSourceId('https://user:pass@example.com/a.jpg'));
});

test('proxy links verify only with the key that signed them and the same URL', () => {
  const path = signRemoteProxyPath(URL_A, 'proxy-secret');
  assert.deepEqual(verifyRemoteProxyPath(path, 'proxy-secret'), { url: URL_A });
  assert.equal(verifyRemoteProxyPath(path, 'other-secret'), null);
  assert.equal(verifyRemoteProxyPath(path, ''), null);
  const [, , , sig] = path.split('/');
  const forged = `/media/proxy/${sig}/${Buffer.from(URL_B).toString('base64url')}`;
  assert.equal(verifyRemoteProxyPath(forged, 'proxy-secret'), null);
});

test('suspending an account drops its cached files and stops serving them, by any link', async () => {
  const { cache, removed, remover } = setup();
  const ACCOUNT = 'https://mastodon.example/users/bob';
  await cache.linkAccount(URL_A, ACCOUNT);
  await cache.record(URL_A, SHA, 'image/webp');
  assert.equal(await cache.blockAccount(ACCOUNT, 'suspended', remover), 1);
  assert.equal(await cache.lookup(URL_A), null);
  assert.deepEqual(removed, [SHA]);
  // Even a link that names no account is refused: the source is known to be the account's.
  assert.equal(await cache.isBlocked(URL_A), true);
  assert.equal(await cache.isBlocked(URL_B, null, ACCOUNT), true);
  await cache.unblockAccount(ACCOUNT);
  assert.equal(await cache.isBlocked(URL_A), false);
});

test('a file taken down while it was being fetched is dropped, not cached', async () => {
  const { cache, removed, remover } = setup();
  await cache.block({ sha256: SHA }, 'MOD-3', remover);
  removed.length = 0;
  await cache.record(URL_A, SHA, 'image/webp', remover);
  assert.equal(await cache.lookup(URL_A), null);
  assert.deepEqual(removed, [SHA]);
});

test('links carry the posting account, and the account cannot be swapped', () => {
  const ATPROTO = 'did:plc:bobremote234567890abcdefg';
  const path = signRemoteProxyPath(URL_A, 'proxy-secret', ATPROTO);
  assert.deepEqual(verifyRemoteProxyPath(path, 'proxy-secret'), { url: URL_A, account: ATPROTO });
  const parts = path.split('/');
  parts[5] = Buffer.from('did:plc:someoneelse234567890abcd').toString('base64url');
  assert.equal(verifyRemoteProxyPath(parts.join('/'), 'proxy-secret'), null);
  // Dropping the account segment does not verify either.
  assert.equal(verifyRemoteProxyPath(parts.slice(0, 5).join('/'), 'proxy-secret'), null);
});

test('a takedown naming the original bytes reaches the processed cached copy', async () => {
  const { cache, removed, remover } = setup();
  const ORIGINAL = 'c'.repeat(64); // e.g. the SHA-256 inside an ATProto blob CID
  await cache.noteOrigin(URL_A, ORIGINAL);
  await cache.record(URL_A, SHA, 'image/webp'); // cached under the re-encoded copy's hash
  await cache.block({ sha256: ORIGINAL }, 'MOD-11', remover);
  assert.equal(await cache.lookup(URL_A), null);
  assert.deepEqual(removed, [SHA]);
  assert.equal(await cache.isBlocked(URL_A, SHA), true);
  // A later refetch of the same source stays refused.
  assert.equal(await cache.isBlocked(URL_A), true);
  await cache.unblock({ sha256: ORIGINAL });
  assert.equal(await cache.isBlocked(URL_A, SHA), false);
});

test('views start fetches at a bounded rate per remote host and overall', async () => {
  const { clock, cache } = setup();
  const limits = { perHostPerMinute: 3, perMinute: 4 }; // a request refused per host does not count globally
  const results: string[] = [];
  for (let index = 0; index < 4; index += 1) results.push(await cache.admitFetch(`https://busy.example/${index}.jpg`, limits));
  assert.deepEqual(results, ['ok', 'ok', 'ok', 'host-rate']);
  assert.equal(await cache.admitFetch('https://other.example/a.jpg', limits), 'ok');
  assert.equal(await cache.admitFetch('https://third.example/a.jpg', limits), 'global-rate');
  clock.t += 60_000; // next minute
  assert.equal(await cache.admitFetch('https://busy.example/9.jpg', limits), 'ok');
});

test('a source that failed for good is not refetched on every view', async () => {
  const { cache } = setup();
  await cache.claimFetch(URL_A);
  await cache.markFailed(URL_A, 3600);
  assert.equal(await cache.recentlyFailed(URL_A), true);
  assert.equal(await cache.admitFetch(URL_A, { perHostPerMinute: 10, perMinute: 10 }), 'recently-failed');
  assert.equal(await cache.claimFetch(URL_A), true, 'the in-flight claim is released');
});

test('during a key rotation, links signed with the previous key still verify; others do not', () => {
  const old = signRemoteProxyPath(URL_A, 'old-secret', 'did:plc:bobremote234567890abcdefg');
  const fresh = signRemoteProxyPath(URL_A, 'new-secret');
  assert.deepEqual(verifyRemoteProxyPathWithRotation(old, ['new-secret', 'old-secret'])?.url, URL_A);
  assert.deepEqual(verifyRemoteProxyPathWithRotation(fresh, ['new-secret', 'old-secret'])?.url, URL_A);
  assert.equal(verifyRemoteProxyPathWithRotation(old, ['new-secret']), null);
  assert.equal(verifyRemoteProxyPathWithRotation(signRemoteProxyPath(URL_A, 'other'), ['new-secret', 'old-secret']), null);
});

test('each takedown of the same bytes holds them until it is revoked', async () => {
  const { cache, remover } = setup();
  await cache.block({ sha256: SHA }, 'media-takedown:A', remover);
  await cache.block({ sha256: SHA }, 'at-blob', remover);
  assert.deepEqual(await cache.unblock({ sha256: SHA }, 'media-takedown:A'), { shaLifted: false });
  assert.equal(await cache.isBlockedHash(SHA), true);
  assert.deepEqual(await cache.unblock({ sha256: SHA }, 'at-blob'), { shaLifted: true });
  assert.equal(await cache.isBlockedHash(SHA), false);
});

test('a pinned link-card image is kept past the retention period until its post is gone', async () => {
  const { clock, cache, removed, remover } = setup();
  const POST = 'https://pod.example/alice/data/notes/1';
  await cache.record(URL_A, SHA, 'image/webp');
  await cache.pin(URL_A, POST);
  assert.equal(await cache.isPinned(URL_A), true);

  clock.t += 100 * DAY;
  assert.equal(await cache.evictUnviewed(remover), 0, 'pinned: kept however long nobody views it');
  assert.ok(await cache.lookup(URL_A));

  assert.equal(await cache.unpinHolder(POST), 1);
  assert.equal(await cache.isPinned(URL_A), false);
  clock.t += 44 * DAY;
  assert.equal(await cache.evictUnviewed(remover), 0, 'the clock restarts when the post is deleted');
  clock.t += 2 * DAY;
  assert.equal(await cache.evictUnviewed(remover), 1);
  assert.deepEqual(removed, [SHA]);
});

test('a takedown still drops a pinned image', async () => {
  const { cache, removed, remover } = setup();
  await cache.record(URL_A, SHA, 'image/webp');
  await cache.pin(URL_A, 'https://pod.example/alice/data/notes/2');
  await cache.block({ sourceUrl: URL_A }, 'csam', remover);
  assert.equal(await cache.isBlocked(URL_A, SHA), true);
  assert.deepEqual(removed, [SHA]);
});

test('posts hold pins by ActivityPub id or AT-URI; anything else is refused', async () => {
  const { cache } = setup();
  await cache.pin(URL_A, 'at://did:plc:abc123/app.bsky.feed.post/3kxyz');
  assert.equal(await cache.isPinned(URL_A), true);
  assert.equal(await cache.unpinHolder('at://did:plc:abc123/app.bsky.feed.post/3kxyz'), 1);
  await assert.rejects(cache.pin(URL_A, 'javascript:alert(1)'));
  await assert.rejects(cache.pin(URL_A, 'at://not a uri'));
});

test('a release dated before the holder pinned again (a reused AT-URI) leaves the new pin alone', async () => {
  const { clock, cache } = setup();
  const POST = 'at://did:plc:abc123/app.bsky.feed.post/3kreuse';
  const deletedAt = clock.t;
  clock.t += 60_000;
  await cache.record(URL_A, SHA, 'image/webp');
  await cache.pin(URL_A, POST); // the record key was reused after the delete
  assert.equal(await cache.unpinHolder(POST, { pinnedBefore: deletedAt }), 'newer-pin');
  assert.equal(await cache.isPinned(URL_A), true);
  // A release made after the new pin (its own delete) still takes it.
  assert.equal(await cache.unpinHolder(POST, { pinnedBefore: clock.t + 1 }), 1);
  assert.equal(await cache.isPinned(URL_A), false);
});

test("a pin is dated by the pinning service's clock, capped at a minute ahead of ours", async () => {
  const { clock, cache } = setup();
  const POST = 'https://pod.example/alice/data/notes/clock';
  await cache.record(URL_A, SHA, 'image/webp');
  // The caller's clock runs 5 s behind ours: its own dated release still lands.
  await cache.pin(URL_A, POST, clock.t - 5_000);
  assert.equal(await cache.unpinHolder(POST, { pinnedBefore: clock.t - 4_000 }), 1);
  // A clock far ahead can't make a pin outlive every release.
  await cache.pin(URL_A, POST, clock.t + 365 * DAY);
  assert.equal(await cache.unpinHolder(POST, { pinnedBefore: clock.t + 61_000 }), 1);
});

test('a re-fetch that finds new bytes at the same address releases the old copy', async () => {
  const { clock, cache, removed, remover } = setup();
  const NEW = 'c'.repeat(64);
  await cache.record(URL_A, SHA, 'image/webp');
  clock.t += 8 * DAY;
  assert.ok(cache.ageMs((await cache.lookup(URL_A))!) >= 8 * DAY);
  await cache.record(URL_A, NEW, 'image/webp', remover);
  assert.equal((await cache.lookup(URL_A))?.sha256, NEW);
  assert.equal(cache.ageMs((await cache.lookup(URL_A))!), 0);
  assert.deepEqual(removed, [SHA], 'the old copy, held by nothing else, is removed');

  // Bytes still held by another source stay.
  await cache.record(URL_B, NEW, 'image/webp');
  await cache.record(URL_A, SHA, 'image/webp', remover);
  assert.deepEqual(removed, [SHA], 'NEW is still held by URL_B');
  // The same bytes again release nothing.
  await cache.record(URL_A, SHA, 'image/webp', remover);
  assert.deepEqual(removed, [SHA]);
});

test('a background re-check of a cached copy is claimed once per hour per source', async () => {
  const { cache } = setup();
  assert.equal(await cache.claimRevalidation(URL_A), true);
  assert.equal(await cache.claimRevalidation(URL_A), false);
  assert.equal(await cache.claimRevalidation(URL_B), true);
});
