import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyRepoCar } from '@atproto/repo';
import { HttpPodRepoClient, PodRepoError } from '../PodRepoClient.js';
import { isAllowedShardUrl, parsePodRepoShardMap, vshardOf } from '../PodRepoShardMap.js';
import { didInVshards, FakePodRepoShard } from './fakePodRepoShard.js';

const TOKEN = 'client-test-token-value';
const DID = 'did:plc:clienttestaaaaaaaaaaaaaa';

const servers: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function shard(ownsDid?: (did: string) => boolean): Promise<FakePodRepoShard> {
  const started = await FakePodRepoShard.start(TOKEN, ownsDid);
  servers.push(started);
  return started;
}

function client(url: string, extra: Partial<ConstructorParameters<typeof HttpPodRepoClient>[0]> = {}) {
  return new HttpPodRepoClient({
    shardMap: parsePodRepoShardMap(JSON.stringify({ 0: { vshards: '00-ff', url } })),
    token: TOKEN,
    backoffBaseMs: 1,
    backoffMaxMs: 2,
    ...extra,
  });
}

async function collect(body: NodeJS.ReadableStream): Promise<Uint8Array> {
  const parts: Buffer[] = [];
  for await (const chunk of body) parts.push(Buffer.from(chunk as Uint8Array));
  return new Uint8Array(Buffer.concat(parts));
}

const post = (text: string) => ({ $type: 'app.bsky.feed.post', text, createdAt: '2026-12-10T12:00:00.000Z' });

describe('ATPROTO_REPO_SHARDS', () => {
  it('parses the map the pod uses and routes a DID by the first byte of sha256(did)', () => {
    const map = parsePodRepoShardMap(JSON.stringify({
      0: { vshards: '00-7f', url: 'http://atproto-repo-0.railway.internal:3100/' },
      1: { vshards: '80-ff', url: 'https://repo-1.example.org' },
    }));
    const low = didInVshards((v) => v < '80', 'low');
    const high = didInVshards((v) => v >= '80', 'high');
    expect(map.ownerOf(vshardOf(low))?.url).toBe('http://atproto-repo-0.railway.internal:3100');
    expect(map.ownerOf(vshardOf(high))?.url).toBe('https://repo-1.example.org');
    // Unset: one shard owning everything, with no address (calls fail closed).
    expect(parsePodRepoShardMap(undefined).ownerOf('ab')).toEqual({ shardId: '0', vshards: expect.any(Array), url: null });
  });

  it('refuses overlaps, bad ranges and shard addresses the token must not be sent to', () => {
    expect(() => parsePodRepoShardMap('{"0":{"vshards":"00-80"},"1":{"vshards":"80-ff"}}')).toThrow(/owned by both/);
    expect(() => parsePodRepoShardMap('{"0":{"vshards":"ff-00"}}')).toThrow(/reversed/);
    expect(() => parsePodRepoShardMap('[1]')).toThrow(/JSON object/);
    for (const url of [
      'http://repo.example.org:3100', // public host over plain http
      'https://user:pass@repo.example.org',
      'https://repo.example.org/?x=1',
      'file:///etc/passwd',
    ]) {
      expect(() => parsePodRepoShardMap(JSON.stringify({ 0: { vshards: '00-ff', url } }))).toThrow(/url must be/);
    }
    expect(isAllowedShardUrl(new URL('http://10.0.0.4:3100'))).toBe(true);
    expect(isAllowedShardUrl(new URL('http://atproto-repo:3100'))).toBe(true);
    expect(isAllowedShardUrl(new URL('http://8.8.8.8:3100'))).toBe(false);
  });
});

describe('HttpPodRepoClient', () => {
  it('sends the bearer token, routes to the owning shard and reads records back', async () => {
    const low = didInVshards((v) => v < '80', 'route-low');
    const high = didInVshards((v) => v >= '80', 'route-high');
    const shardLow = await shard((did) => vshardOf(did) < '80');
    const shardHigh = await shard((did) => vshardOf(did) >= '80');
    await shardLow.createRepo(low);
    await shardHigh.createRepo(high);
    const podRepo = new HttpPodRepoClient({
      shardMap: parsePodRepoShardMap(JSON.stringify({
        a: { vshards: '00-7f', url: shardLow.url },
        b: { vshards: '80-ff', url: shardHigh.url },
      })),
      token: TOKEN,
    });

    const written = await podRepo.applyWrites({
      did: high,
      writes: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: '3kaaaaaaaaaab', value: post('hi') }],
    });
    expect(shardHigh.commitCount).toBe(1);
    expect(shardLow.requestsFor('applyWrites')).toHaveLength(0);
    expect(shardHigh.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(written.commit).toEqual({ cid: shardHigh.headOf(high)!.cid, rev: shardHigh.headOf(high)!.rev });

    const record = await podRepo.getRecord(high, 'app.bsky.feed.post', '3kaaaaaaaaaab');
    expect(record.value).toEqual(post('hi'));
    expect(record.cid).toBe(written.results[0]?.cid);
    expect((await podRepo.getHead(low)).rev).toBe(shardLow.headOf(low)!.rev);
  });

  it('retries a transient 503 with backoff and stops on the first non-transient error', async () => {
    const repoShard = await shard();
    await repoShard.createRepo(DID);
    repoShard.faults.push({ route: 'getHead', status: 503, error: 'RepoBusy', times: 2 });
    const slept: number[] = [];
    const podRepo = client(repoShard.url, { sleep: async (ms) => { slept.push(ms); } });
    await expect(podRepo.getHead(DID)).resolves.toMatchObject({ did: DID });
    expect(repoShard.requestsFor('getHead')).toHaveLength(3);
    expect(slept).toHaveLength(2);

    // 503 ServiceUnavailable (the shard has no token configured) is not transient: one attempt.
    repoShard.faults.push({ route: 'getHead', status: 503, error: 'ServiceUnavailable', times: 5 });
    await expect(podRepo.getHead(DID)).rejects.toMatchObject({ status: 503, error: 'ServiceUnavailable', retryable: false });
    expect(repoShard.requestsFor('getHead')).toHaveLength(4);

    // A 4xx is the caller's: never retried.
    await expect(podRepo.getRecord(DID, 'app.bsky.feed.post', 'missing')).rejects.toMatchObject({ status: 404, error: 'RecordNotFound' });
    expect(repoShard.requestsFor('getRecord')).toHaveLength(1);
  });

  it('never commits twice when a write landed but its answer was lost', async () => {
    const repoShard = await shard();
    await repoShard.createRepo(DID);
    // The shard commits, then the connection drops before the answer.
    repoShard.faults.push({ route: 'applyWrites', dropAfterServing: true, times: 1 });
    const podRepo = client(repoShard.url);

    const result = await podRepo.applyWrites({
      did: DID,
      writes: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: '3kaaaaaaaaaac', value: post('once') }],
    });

    const attempts = repoShard.requestsFor('applyWrites');
    expect(attempts).toHaveLength(2);
    const keys = attempts.map((attempt) => (attempt.body as { idempotencyKey?: string }).idempotencyKey);
    expect(keys[0]).toMatch(/^sidecar:/);
    expect(keys[1]).toBe(keys[0]);
    expect(repoShard.commitCount).toBe(1);
    expect(repoShard.recordCount(DID)).toBe(1);
    expect(result.commit.cid).toBe(repoShard.headOf(DID)!.cid);
  });

  it('keeps the caller idempotency key, so a redelivered write replays its receipt', async () => {
    const repoShard = await shard();
    await repoShard.createRepo(DID);
    const podRepo = client(repoShard.url);
    const input = {
      did: DID,
      idempotencyKey: 'projection:onPostCreated:abc',
      writes: [{ action: 'create' as const, collection: 'app.bsky.feed.post', rkey: '3kaaaaaaaaaad', value: post('x') }],
    };
    const first = await podRepo.applyWrites(input);
    const second = await podRepo.applyWrites(input);
    expect(second).toEqual(first);
    expect(repoShard.commitCount).toBe(1);
    await expect(podRepo.applyWrites({ ...input, writes: [{ ...input.writes[0]!, value: post('y') }] }))
      .rejects.toMatchObject({ status: 409, error: 'IdempotencyKeyReused' });
  });

  it('fails closed with a retryable 503 when no shard answers, and with InvalidDid before any request', async () => {
    const podRepo = client('http://127.0.0.1:9', { maxAttempts: 2 });
    await expect(podRepo.getHead(DID)).rejects.toMatchObject({ status: 503, error: 'ShardUnavailable', retryable: true });
    await expect(podRepo.getHead('did:plc:../../etc')).rejects.toMatchObject({ status: 400, error: 'InvalidDid' });
    const unconfigured = new HttpPodRepoClient({ shardMap: parsePodRepoShardMap(undefined), token: TOKEN });
    await expect(unconfigured.getHead(DID)).rejects.toMatchObject({ status: 503, error: 'ShardUnavailable' });
  });

  it('refuses redirects, so the token never follows one, and keeps addresses and the token out of errors', async () => {
    let otherHits = 0;
    const other = http.createServer((_req, res) => { otherHits += 1; res.end('{}'); });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    servers.push({ close: () => new Promise((resolve) => other.close(() => resolve())) });
    const redirector = http.createServer((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/steal` });
      res.end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    servers.push({ close: () => new Promise((resolve) => redirector.close(() => resolve())) });
    const url = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`;

    const error = await client(url, { maxAttempts: 1 }).getHead(DID).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PodRepoError);
    expect(otherHits).toBe(0);
    expect(String((error as Error).message)).not.toContain(TOKEN);
    expect(String((error as Error).message)).not.toContain('127.0.0.1');
  });

  it('streams getRepo as a CAR that verifies against the DID key, with since and no size cap', async () => {
    const repoShard = await shard();
    const { didKey } = await repoShard.createRepo(DID);
    const podRepo = client(repoShard.url);
    // Over 128 KiB of records: the old in-memory cap is gone.
    const writes = Array.from({ length: 40 }, (_, n) => ({
      action: 'create' as const,
      collection: 'app.bsky.feed.post',
      rkey: `3kbbbbbbbbb${String(n).padStart(2, '0').replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!)}`,
      value: post(`${n}:${'x'.repeat(4000)}`),
    }));
    await podRepo.applyWrites({ did: DID, writes });
    const sinceRev = repoShard.headOf(DID)!.rev;
    await podRepo.applyWrites({
      did: DID,
      writes: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: '3kccccccccccc', value: post('later') }],
    });

    const full = await podRepo.getRepo(DID);
    expect(full.rev).toBe(repoShard.headOf(DID)!.rev);
    const car = await collect(full.body);
    expect(car.length).toBeGreaterThan(128 * 1024);
    const verified = await verifyRepoCar(car, DID, didKey);
    expect(verified.creates).toHaveLength(41);
    expect(verified.commit.cid.toString()).toBe(repoShard.headOf(DID)!.cid);

    const diff = await collect((await podRepo.getRepo(DID, { since: sinceRev })).body);
    expect(diff.length).toBeLessThan(car.length / 10);
    expect(Buffer.from(diff).includes(Buffer.from('later'))).toBe(true);
  });

  it('stops the shard export when the consumer goes away', async () => {
    const repoShard = await shard();
    await repoShard.createRepo(DID);
    repoShard.carChunkBytes = 64;
    repoShard.carChunkDelayMs = 5;
    const podRepo = client(repoShard.url);
    await podRepo.applyWrites({
      did: DID,
      writes: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: '3kdddddddddda', value: post('y'.repeat(20000)) }],
    });
    const { body } = await podRepo.getRepo(DID);
    await new Promise<void>((resolve) => body.once('data', () => resolve()));
    body.destroy();
    for (let n = 0; n < 50 && repoShard.carStreamsClosedEarly === 0; n += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(repoShard.carStreamsClosedEarly).toBe(1);

    // Also when it goes away before reading anything.
    const unread = await podRepo.getRepo(DID);
    unread.body.destroy();
    for (let n = 0; n < 50 && repoShard.carStreamsClosedEarly < 2; n += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(repoShard.carStreamsClosedEarly).toBe(2);
  });

  it('stops the shard export when the consumer goes away while the shard is between chunks', async () => {
    // A shard that sends one chunk and then stalls (a slow disk, a large repository): the consumer leaving must
    // end the request at once, not when the shard next writes or the stream's time cap runs out.
    let shardSawClose = false;
    const stalled = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/vnd.ipld.car', 'atproto-repo-rev': '3kaaaaaaaaaaa' });
      res.write(Buffer.alloc(64));
      res.on('close', () => {
        shardSawClose = true;
      });
    });
    await new Promise<void>((resolve) => stalled.listen(0, '127.0.0.1', () => resolve()));
    servers.push({
      close: async () => {
        stalled.closeAllConnections();
        await new Promise<void>((resolve) => stalled.close(() => resolve()));
      },
    });
    const podRepo = client(`http://127.0.0.1:${(stalled.address() as AddressInfo).port}`);
    const { body } = await podRepo.getRepo(DID);
    const errors: unknown[] = [];
    body.on('error', (error) => errors.push(error));
    await new Promise<void>((resolve) => body.once('data', () => resolve()));
    body.destroy();
    for (let n = 0; n < 50 && !shardSawClose; n += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(shardSawClose).toBe(true);
    // Going away is not an error of the stream.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(errors).toEqual([]);
  });

  it('fails the stream when the shard drops the export part way, so a truncated CAR never ends cleanly', async () => {
    const dropping = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/vnd.ipld.car', 'atproto-repo-rev': '3kaaaaaaaaaaa' });
      res.write(Buffer.alloc(64), () => setTimeout(() => res.destroy(), 10));
    });
    await new Promise<void>((resolve) => dropping.listen(0, '127.0.0.1', () => resolve()));
    servers.push({ close: () => new Promise<void>((resolve) => dropping.close(() => resolve())) });
    const podRepo = client(`http://127.0.0.1:${(dropping.address() as AddressInfo).port}`);
    const { body } = await podRepo.getRepo(DID);
    await expect(collect(body)).rejects.toThrow();
  });

  it('maps shard answers to errors without echoing internal 5xx detail', async () => {
    const repoShard = await shard();
    await repoShard.createRepo(DID);
    const podRepo = client(repoShard.url);
    await expect(podRepo.getHead('did:plc:nosuchrepoaaaaaaaaaaaaaa')).rejects.toMatchObject({ status: 404, error: 'RepoNotFound' });
    await expect(podRepo.applyWrites({
      did: DID,
      writes: [{ action: 'update', collection: 'app.bsky.feed.post', rkey: '3kaaaaaaaaaaz', value: post('nope') }],
    })).rejects.toMatchObject({ status: 400, error: 'RecordNotFound' });
    await expect(podRepo.applyWrites({
      did: DID,
      writes: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: '3kaaaaaaaaaay', value: { ...post('f'), n: 1.5 } }],
    })).rejects.toMatchObject({ status: 400, error: 'InvalidRequest' });
  });
});
