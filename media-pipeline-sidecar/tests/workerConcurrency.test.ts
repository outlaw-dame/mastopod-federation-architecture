/**
 * Several messages at once in one worker (runSecureWorker's `concurrency`),
 * against a real Redis or Valkey. Skipped without one.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from 'redis';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
process.env.REDIS_URL = REDIS_URL;
process.env.PENDING_MIN_IDLE_MS = '300';
process.env.WORKER_BLOCK_MS = '50';
process.env.LOG_LEVEL ||= 'silent';

const probe = createClient({ url: REDIS_URL, socket: { reconnectStrategy: false, connectTimeout: 1000 } });
probe.on('error', () => undefined);
const reachable = await probe.connect().then(() => true, () => false);
const skip = reachable ? false : 'needs Redis or Valkey';

let worker: typeof import('../src/queue/secureWorker.ts');
let shared: typeof import('../src/queue/redisClient.ts');
const streams: string[] = [];
const later = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

before(async () => {
  if (skip) return;
  worker = await import('../src/queue/secureWorker.ts');
  shared = await import('../src/queue/redisClient.ts');
});
after(async () => {
  if (skip) return;
  for (const stream of streams) await probe.del(stream);
  await probe.quit();
  if (shared.redis.isOpen) await shared.redis.quit();
});

async function fill(names: string[]): Promise<string> {
  const stream = `test:worker-concurrency:${process.pid}:${streams.length}`;
  streams.push(stream);
  for (const name of names) await probe.xAdd(stream, '*', { name });
  return stream;
}

async function until(done: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!await done()) {
    if (Date.now() > end) throw Error('Waited too long');
    await later(10);
  }
}

function run(stream: string, concurrency: number | undefined, handler: (name: string) => Promise<void>) {
  const stop = new AbortController();
  const ended = worker.runSecureWorker({
    stream, group: 'test', consumer: 'test', concurrency, stopSignal: stop.signal,
    handler: message => handler(message.name!)
  });
  return async () => { stop.abort(); await ended; };
}

test('a slow file holds up no other, and no more than the limit run at once', { skip }, async () => {
  const names = ['slow', ...Array.from({ length: 12 }, (_, n) => `quick-${n}`)];
  const stream = await fill(names);
  let now = 0; let most = 0;
  let letGo!: () => void;
  const held = new Promise<void>(resolve => { letGo = resolve; });
  const done: string[] = [];
  const stop = run(stream, 3, async (name) => {
    most = Math.max(most, now += 1);
    if (name === 'slow') await held; else await later(20);
    now -= 1;
    done.push(name);
  });
  await until(() => done.length === 12);
  assert.ok(!done.includes('slow'));
  assert.equal(most, 3);
  letGo();
  await until(async () => await probe.xLen(stream) === 0);
  await stop();
  assert.deepEqual([...done].sort(), [...names].sort());
});

test('a file that takes longer than the idle limit is not started a second time', { skip }, async () => {
  const stream = await fill(['long']);
  let starts = 0;
  const stop = run(stream, 3, async () => { starts += 1; await later(1200); });
  await until(async () => await probe.xLen(stream) === 0);
  await stop();
  assert.equal(starts, 1);
});

test('a full stream further on leaves the message waiting, and it is handled later', { skip }, async () => {
  const stream = await fill(['full', 'fine']);
  const { StreamCapacityError } = await import('../src/queue/streamRetention.ts') as unknown as { StreamCapacityError: new (...args: unknown[]) => Error };
  let tries = 0;
  const done: string[] = [];
  const stop = run(stream, 2, async (name) => {
    if (name === 'full' && (tries += 1) === 1) throw new StreamCapacityError('test', 1);
    done.push(name);
  });
  await until(async () => await probe.xLen(stream) === 0);
  await stop();
  assert.equal(tries, 2);
  assert.deepEqual(done, ['fine', 'full']);
});

test('stopping waits for what is being handled', { skip }, async () => {
  const stream = await fill(['a', 'b']);
  let begun = 0; let finished = 0;
  const stop = run(stream, 2, async () => { begun += 1; await later(200); finished += 1; });
  await until(() => begun === 2);
  await stop();
  assert.equal(finished, 2);
  assert.equal(await probe.xLen(stream), 0);
});

test('without a limit given, messages are handled one after another, in order', { skip }, async () => {
  const stream = await fill(['1', '2', '3']);
  let now = 0; let most = 0;
  const done: string[] = [];
  const stop = run(stream, undefined, async (name) => {
    most = Math.max(most, now += 1); await later(10); now -= 1; done.push(name);
  });
  await until(async () => await probe.xLen(stream) === 0);
  await stop();
  assert.equal(most, 1);
  assert.deepEqual(done, ['1', '2', '3']);
});
