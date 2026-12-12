/**
 * PodSequencerClient and PodSequencerTail against a stand-in for the Pod sequencer's `events` endpoint (contract §4).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { encode } from 'cborg';
import { HttpPodRepoClient } from '../../repo/PodRepoClient.js';
import { parsePodRepoShardMap } from '../../repo/PodRepoShardMap.js';
import {
  FutureCursorError,
  PodSequencerClient,
  PodSequencerTail,
  SequencerProtocolError,
  type SequencerFrame,
} from '../PodSequencerClient.js';
import { FakePodSequencer, framesBody } from './fakePodSequencer.js';

const TOKEN = 'sequencer-test-token-not-a-secret';
const DID = 'did:plc:sequencertestaaaaaaaaaaa';
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function clientFor(url: string, shardId = '0'): PodSequencerClient {
  const podRepo = new HttpPodRepoClient({
    shardMap: parsePodRepoShardMap(JSON.stringify({ [shardId]: { vshards: '00-ff', url } })),
    token: TOKEN,
    maxAttempts: 1,
  });
  return new PodSequencerClient({ podRepo, shardId });
}

async function startSequencer(): Promise<FakePodSequencer> {
  const sequencer = await FakePodSequencer.start(TOKEN);
  cleanups.push(() => sequencer.close());
  return sequencer;
}

async function collect(page: { frames(): AsyncGenerator<SequencerFrame> }): Promise<SequencerFrame[]> {
  const out: SequencerFrame[] = [];
  for await (const frame of page.frames()) out.push(frame);
  return out;
}

/** A one-route HTTP server answering `events` with a hand-made response. */
async function rawServer(
  answer: (res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer((_req, res) => answer(res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function frame(seq: number): Uint8Array {
  return Buffer.concat([encode({ op: 1, t: '#identity' }), encode({ seq, did: DID, time: '2026-12-12T12:00:00.000Z' })]);
}

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('PodSequencerClient', () => {
  it('reads length-prefixed frames byte for byte across chunk boundaries, with the seq headers', async () => {
    const sequencer = await startSequencer();
    const appended = [sequencer.append(DID), sequencer.append(DID, '#commit'), sequencer.append(DID, '#account')];
    const page = await clientFor(sequencer.url).openEvents({ cursor: 0, limit: 10 });
    expect(page.head).toBe(3);
    expect(page.oldest).toBe(1);
    expect(page.outdated).toBe(false);
    const frames = await collect(page);
    expect(frames.map((f) => f.seq)).toEqual([1, 2, 3]);
    for (const [index, got] of frames.entries()) {
      expect(Buffer.from(got.bytes).equals(Buffer.from(appended[index]!.bytes))).toBe(true);
    }
    // The bearer token is sent, and the query follows the contract.
    expect(sequencer.requests[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    expect(sequencer.requests[0]!.query).toEqual({ cursor: '0', limit: '10', wait: '0' });
  });

  it('honours limit and cursor, and reports an outdated cursor', async () => {
    const sequencer = await startSequencer();
    for (let n = 0; n < 6; n += 1) sequencer.append(DID);
    const client = clientFor(sequencer.url);
    expect((await collect(await client.openEvents({ cursor: 2, limit: 2 }))).map((f) => f.seq)).toEqual([3, 4]);

    sequencer.trimBefore(4);
    const outdated = await client.openEvents({ cursor: 1, limit: 10 });
    expect(outdated.outdated).toBe(true);
    expect(outdated.oldest).toBe(4);
    expect((await collect(outdated)).map((f) => f.seq)).toEqual([4, 5, 6]);
  });

  it('turns 400 FutureCursor into FutureCursorError', async () => {
    const sequencer = await startSequencer();
    sequencer.append(DID);
    await expect(clientFor(sequencer.url).openEvents({ cursor: 5 })).rejects.toBeInstanceOf(FutureCursorError);
  });

  it('long-polls: with no cursor it waits for the next frame only (no backlog)', async () => {
    const sequencer = await startSequencer();
    sequencer.append(DID);
    sequencer.append(DID);
    const pending = clientFor(sequencer.url).openEvents({ limit: 10, waitMs: 5_000 });
    await until(() => sequencer.waiting === 1);
    const next = sequencer.append(DID);
    const page = await pending;
    expect((await collect(page)).map((f) => f.seq)).toEqual([next.seq]);
  });

  it('fails closed on frames out of order, a truncated frame, a wrong content type or a missing head', async () => {
    const outOfOrder = await rawServer((res) => {
      res.writeHead(200, { 'content-type': 'application/vnd.atproto.frames', 'atproto-seq-head': '9' });
      res.end(framesBody([frame(5), frame(4)]));
    });
    await expect(collect(await clientFor(outOfOrder).openEvents({ cursor: 0 }))).rejects.toBeInstanceOf(SequencerProtocolError);

    const notAfterCursor = await rawServer((res) => {
      res.writeHead(200, { 'content-type': 'application/vnd.atproto.frames', 'atproto-seq-head': '9' });
      res.end(framesBody([frame(3)]));
    });
    await expect(collect(await clientFor(notAfterCursor).openEvents({ cursor: 3 }))).rejects.toBeInstanceOf(SequencerProtocolError);

    const truncated = await rawServer((res) => {
      res.writeHead(200, { 'content-type': 'application/vnd.atproto.frames', 'atproto-seq-head': '9' });
      res.end(framesBody([frame(1)]).subarray(0, 10));
    });
    await expect(collect(await clientFor(truncated).openEvents({ cursor: 0 }))).rejects.toBeInstanceOf(SequencerProtocolError);

    const garbage = await rawServer((res) => {
      res.writeHead(200, { 'content-type': 'application/vnd.atproto.frames', 'atproto-seq-head': '9' });
      res.end(framesBody([new Uint8Array([1, 2, 3])]));
    });
    await expect(collect(await clientFor(garbage).openEvents({ cursor: 0 }))).rejects.toBeInstanceOf(SequencerProtocolError);

    const oversized = await rawServer((res) => {
      res.writeHead(200, { 'content-type': 'application/vnd.atproto.frames', 'atproto-seq-head': '9' });
      res.end(Buffer.from([0xff, 0xff, 0xff, 0xff, 0]));
    });
    await expect(collect(await clientFor(oversized).openEvents({ cursor: 0 }))).rejects.toBeInstanceOf(SequencerProtocolError);

    const json = await rawServer((res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'atproto-seq-head': '9' });
      res.end('{}');
    });
    await expect(clientFor(json).openEvents({ cursor: 0 })).rejects.toBeInstanceOf(SequencerProtocolError);

    const noHead = await rawServer((res) => {
      res.writeHead(200, { 'content-type': 'application/vnd.atproto.frames' });
      res.end();
    });
    await expect(clientFor(noHead).openEvents({ cursor: 0 })).rejects.toBeInstanceOf(SequencerProtocolError);
  });

  it('refuses to call a shard with no address, and never follows a redirect with the token', async () => {
    const podRepo = new HttpPodRepoClient({ shardMap: parsePodRepoShardMap(undefined), token: TOKEN, maxAttempts: 1 });
    await expect(new PodSequencerClient({ podRepo, shardId: '0' }).openEvents({ cursor: 0 })).rejects.toMatchObject({
      error: 'ShardUnavailable',
    });

    const redirect = await rawServer((res) => {
      res.writeHead(302, { location: 'http://example.com/' });
      res.end();
    });
    await expect(clientFor(redirect).openEvents({ cursor: 0 })).rejects.toMatchObject({ error: 'ShardUnavailable' });
  });
});

describe('PodSequencerTail', () => {
  function startTail(sequencer: FakePodSequencer, extra: Partial<ConstructorParameters<typeof PodSequencerTail>[0]> = {}) {
    const received: SequencerFrame[] = [];
    const resets: string[] = [];
    const tail = new PodSequencerTail({
      source: clientFor(sequencer.url),
      onFrame: (f) => received.push(f),
      onReset: (reason) => resets.push(reason),
      waitMs: 2_000,
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      ...extra,
    });
    tail.start();
    cleanups.push(() => tail.stop());
    return { tail, received, resets };
  }

  it('follows the head from the newest frame and fans every later frame out in order', async () => {
    const sequencer = await startSequencer();
    sequencer.append(DID); // backlog: not replayed by the tail
    const { tail, received } = startTail(sequencer);
    await tail.whenReady();
    await until(() => sequencer.waiting === 1);
    const a = sequencer.append(DID);
    const b = sequencer.append(DID, '#commit');
    await until(() => received.length === 2);
    expect(received.map((f) => f.seq)).toEqual([a.seq, b.seq]);
    expect(Buffer.from(received[1]!.bytes).equals(Buffer.from(b.bytes))).toBe(true);
    expect(tail.isHealthy).toBe(true);
    // Each later request resumes after the last frame seen.
    await until(() => sequencer.requests.some((r) => r.query['cursor'] === String(b.seq)));
  });

  it('fails closed while the sequencer is down: no frames, unhealthy, retries with backoff, then resumes', async () => {
    const sequencer = await startSequencer();
    sequencer.failNext = 3;
    const { tail, received } = startTail(sequencer);
    await until(() => sequencer.requests.length >= 2);
    expect(tail.isHealthy).toBe(false);
    expect(received).toEqual([]);
    await tail.whenReady();
    await until(() => sequencer.waiting === 1);
    sequencer.append(DID);
    await until(() => received.length === 1);
    expect(tail.isHealthy).toBe(true);
  });

  it('starts again from the newest and signals a reset when the sequencer head goes below its position', async () => {
    const sequencer = await startSequencer();
    const { tail, received, resets } = startTail(sequencer);
    await tail.whenReady();
    await until(() => sequencer.waiting === 1);
    sequencer.append(DID);
    sequencer.append(DID);
    await until(() => received.length === 2);
    sequencer.reset();
    // The new seq 1 wakes the tail's long-poll (cursor 2) with nothing newer; its next request then carries a cursor
    // above the head and gets FutureCursor. The tail reports a reset and never hands the new seq 1 on as new.
    sequencer.append(DID);
    await until(() => resets.includes('future-cursor'));
    expect(received.map((f) => f.seq)).toEqual([1, 2]);
  });
});
