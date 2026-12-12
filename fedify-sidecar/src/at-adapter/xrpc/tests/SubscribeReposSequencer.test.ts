/**
 * com.atproto.sync.subscribeRepos end to end: a real WebSocket client against the sidecar's Fastify bridge, fed by
 * the PodSequencerTail from a stand-in of the Pod sequencer's `events` endpoint (Phase 3 contract §4 and §5).
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { decodeFirst } from 'cborg';
import { HttpPodRepoClient } from '../../repo/PodRepoClient.js';
import { parsePodRepoShardMap } from '../../repo/PodRepoShardMap.js';
import { SequencerFirehoseSubscriptionManager } from '../../firehose/AtFirehoseSubscriptionManager.js';
import { PodSequencerClient, PodSequencerTail } from '../../firehose/PodSequencerClient.js';
import { FakePodSequencer } from '../../firehose/tests/fakePodSequencer.js';
import { attachSubscribeReposWebSocket } from '../AtXrpcFastifyBridge.js';
import { DefaultAtXrpcServer } from '../AtXrpcServer.js';
import type { HandleResolutionReader } from '../../identity/HandleResolutionReader.js';

const TOKEN = 'subscribe-repos-test-token-not-a-secret';
const DID = 'did:plc:subscribereposaaaaaaaaaa';

interface Stack {
  sequencer: FakePodSequencer;
  tail: PodSequencerTail;
  manager: SequencerFirehoseSubscriptionManager;
  url: string;
  app: FastifyInstance;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function startStack(
  options: {
    backfillPageLimit?: number;
    maxConcurrentBackfills?: number;
    bridge?: { maxConnectionsPerIp?: number; trustProxy?: boolean | number };
  } = {},
): Promise<Stack> {
  const sequencer = await FakePodSequencer.start(TOKEN);
  cleanups.push(() => sequencer.close());
  const podRepo = new HttpPodRepoClient({
    shardMap: parsePodRepoShardMap(JSON.stringify({ 0: { vshards: '00-ff', url: sequencer.url } })),
    token: TOKEN,
    maxAttempts: 1,
  });
  const client = new PodSequencerClient({ podRepo, shardId: '0' });
  const manager = new SequencerFirehoseSubscriptionManager(client, {
    backfillPageLimit: options.backfillPageLimit ?? 1000,
    backfillRetryBaseMs: 5,
    ...(options.maxConcurrentBackfills ? { maxConcurrentBackfills: options.maxConcurrentBackfills } : {}),
  });
  const tail = new PodSequencerTail({
    source: client,
    onFrame: (frame) => manager.publish(frame),
    onReset: (reason) => manager.reset(reason),
    waitMs: 2_000,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
  });
  const xrpcServer = new DefaultAtXrpcServer({
    podRepo,
    handleResolutionReader: {} as HandleResolutionReader,
    firehoseSubscriptions: manager,
  });
  const app = Fastify({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  attachSubscribeReposWebSocket(app, xrpcServer, { heartbeatIntervalMs: 60_000, ...(options.bridge ?? {}) });
  cleanups.push(() => app.close());
  tail.start();
  cleanups.push(() => tail.stop());
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  return { sequencer, tail, manager, app, url: `ws://127.0.0.1:${address.port}/xrpc/com.atproto.sync.subscribeRepos` };
}

class Client {
  public readonly messages: Buffer[] = [];
  public closed: { code: number; reason: string } | null = null;
  public readonly opened: Promise<void>;
  private readonly ws: WebSocket;

  public rejectedStatus: number | null = null;

  public constructor(url: string, headers: Record<string, string> = {}) {
    this.ws = new WebSocket(url, { headers });
    this.ws.on('unexpected-response', (_req, res) => {
      this.rejectedStatus = res.statusCode ?? null;
      res.resume();
      this.ws.terminate();
    });
    this.ws.on('message', (data: Buffer) => this.messages.push(Buffer.from(data)));
    this.ws.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString() };
    });
    this.opened = new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
    this.opened.catch(() => undefined);
    cleanups.push(() => {
      this.ws.terminate();
    });
  }

  public decoded(index: number): { header: Record<string, unknown>; body: Record<string, unknown> } {
    const [header, rest] = decodeFirst(this.messages[index]!, { tags: tagsPassthrough() });
    const [body] = decodeFirst(rest, { tags: tagsPassthrough() });
    return { header: header as Record<string, unknown>, body: body as Record<string, unknown> };
  }

  public seqs(): number[] {
    return this.messages.map((_m, index) => this.decoded(index).body['seq'] as number);
  }

  public close(): void {
    this.ws.close();
  }
}

function tagsPassthrough(): Array<(value: unknown) => unknown> {
  const tags: Array<(value: unknown) => unknown> = [];
  tags[42] = (value) => value;
  return tags;
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function tailFollowing(stack: Stack): Promise<void> {
  await stack.tail.whenReady();
  await until(() => stack.sequencer.waiting === 1);
}

describe('subscribeRepos from the Pod sequencer', () => {
  it('forwards live frames byte for byte, in order, to every subscriber', async () => {
    const stack = await startStack();
    await tailFollowing(stack);
    const a = new Client(stack.url);
    const b = new Client(stack.url);
    await Promise.all([a.opened, b.opened]);
    await until(() => stack.manager.size === 2);
    const sent = [stack.sequencer.append(DID, '#commit'), stack.sequencer.append(DID, '#identity'), stack.sequencer.append(DID, '#account')];
    await until(() => a.messages.length === 3 && b.messages.length === 3);
    for (const client of [a, b]) {
      for (const [index, frame] of sent.entries()) {
        expect(client.messages[index]!.equals(Buffer.from(frame.bytes))).toBe(true);
      }
    }
  });

  it('backfills from a cursor across pages, then continues live with no gap or duplicate', async () => {
    const stack = await startStack({ backfillPageLimit: 2 });
    for (let n = 0; n < 5; n += 1) stack.sequencer.append(DID);
    await tailFollowing(stack);
    const client = new Client(`${stack.url}?cursor=2`);
    await until(() => client.messages.length === 3);
    expect(client.seqs()).toEqual([3, 4, 5]);
    await until(() => stack.manager.size === 1);
    stack.sequencer.append(DID);
    stack.sequencer.append(DID, '#commit');
    await until(() => client.messages.length === 5);
    expect(client.seqs()).toEqual([3, 4, 5, 6, 7]);
    expect(client.messages[4]!.equals(Buffer.from(stack.sequencer.frames[6]!.bytes))).toBe(true);
    // Backfill reads never long-poll.
    const backfillReads = stack.sequencer.requests.filter((r) => r.query['wait'] === '0' && r.query['limit'] === '2');
    expect(backfillReads.map((r) => r.query['cursor'])).toEqual(['2', '4']);
  });

  it('replays a backlog of large frames whose pages the sequencer cuts by bytes, with no gap', async () => {
    const stack = await startStack();
    for (let n = 0; n < 8; n += 1) stack.sequencer.append(DID, '#identity', 50_000);
    stack.sequencer.maxPageBytes = 120_000; // two frames per answer
    await tailFollowing(stack);
    const client = new Client(`${stack.url}?cursor=0`);
    await until(() => client.messages.length === 8);
    await until(() => stack.manager.size === 1);
    stack.sequencer.append(DID);
    await until(() => client.messages.length === 9);
    expect(client.seqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('caps sockets per client address (X-Forwarded-For through the trusted proxy) with 429', async () => {
    const stack = await startStack({ bridge: { maxConnectionsPerIp: 2, trustProxy: 1 } });
    await tailFollowing(stack);
    // With one trusted hop the client is the address the proxy appended, whatever the client claimed before it.
    const from = (ip: string, claimed = '203.0.113.99') => new Client(stack.url, { 'x-forwarded-for': `${claimed}, ${ip}` });
    const a = from('198.51.100.1');
    const b = from('198.51.100.1', '192.0.2.1');
    await Promise.all([a.opened, b.opened]);
    const c = from('198.51.100.1', '192.0.2.2');
    await until(() => c.rejectedStatus !== null);
    expect(c.rejectedStatus).toBe(429);
    const other = from('198.51.100.2');
    await other.opened;
    a.close();
    await until(() => stack.manager.size === 2);
    const d = from('198.51.100.1');
    await d.opened;
    expect(d.rejectedStatus).toBeNull();
  });

  it('sends #info OutdatedCursor before replaying from the oldest retained frame', async () => {
    const stack = await startStack();
    for (let n = 0; n < 6; n += 1) stack.sequencer.append(DID);
    stack.sequencer.trimBefore(4);
    const client = new Client(`${stack.url}?cursor=1`);
    await until(() => client.messages.length === 4);
    expect(client.decoded(0)).toEqual({
      header: { op: 1, t: '#info' },
      body: { name: 'OutdatedCursor', message: 'Requested cursor exceeded limit. Possibly missing events' },
    });
    expect(client.seqs().slice(1)).toEqual([4, 5, 6]);
  });

  it('answers a cursor ahead of the head with the FutureCursor error frame and closes', async () => {
    const stack = await startStack();
    stack.sequencer.append(DID);
    const client = new Client(`${stack.url}?cursor=99`);
    await until(() => client.closed !== null);
    expect(client.messages).toHaveLength(1);
    expect(client.decoded(0)).toEqual({ header: { op: -1 }, body: { error: 'FutureCursor', message: 'Cursor in the future.' } });
    expect(client.closed!.code).toBe(1008);
  });

  it('rejects a malformed cursor', async () => {
    const stack = await startStack();
    const client = new Client(`${stack.url}?cursor=abc`);
    await until(() => client.closed !== null);
    expect(client.closed!.code).toBe(1008);
    expect(client.messages).toEqual([]);
  });

  it('fails closed while the sequencer is down: subscribers stay connected with no frames, then resume', async () => {
    const stack = await startStack();
    stack.sequencer.failNext = 1_000_000;
    const client = new Client(stack.url);
    await client.opened;
    await until(() => stack.sequencer.requests.length >= 3);
    expect(stack.tail.isHealthy).toBe(false);
    expect(client.messages).toEqual([]);
    expect(client.closed).toBeNull();
    stack.sequencer.failNext = 0;
    await tailFollowing(stack);
    stack.sequencer.append(DID);
    await until(() => client.messages.length === 1);
    expect(client.seqs()).toEqual([1]);
  });

  it('closes subscribers when the sequencer resets below their position, so they reconnect with a cursor', async () => {
    const stack = await startStack();
    await tailFollowing(stack);
    const client = new Client(stack.url);
    await client.opened;
    await until(() => stack.manager.size === 1);
    stack.sequencer.append(DID);
    stack.sequencer.append(DID);
    await until(() => client.messages.length === 2);
    stack.sequencer.reset();
    stack.sequencer.append(DID); // wakes the long-poll; the tail's next cursor (2) is now ahead of the head (1)
    await until(() => client.closed !== null);
    expect(client.closed!.code).toBe(1013);
    // The reconnect with its cursor gets FutureCursor from the sequencer itself.
    const again = new Client(`${stack.url}?cursor=2`);
    await until(() => again.closed !== null);
    expect(again.decoded(0).body['error']).toBe('FutureCursor');
  });
});
