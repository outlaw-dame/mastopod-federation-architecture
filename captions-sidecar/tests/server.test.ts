import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { Jobs, type JobView, type Run } from '../src/jobs.ts';
import { makeServer } from '../src/server.ts';

const token = 'a-token-for-these-tests';
const clip = new Uint8Array(32_000);
const closing: (() => void)[] = [];
after(() => closing.forEach((close) => close()));

async function serve(run: Run, maxWaiting = 5) {
  const jobs = new Jobs(run, { maxWaiting, keepMs: 60_000 });
  const server = await makeServer(jobs, { token, maxSeconds: 5 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closing.push(() => { jobs.close(); server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: `Bearer ${token}` };
  return {
    base,
    post: (body: Uint8Array<ArrayBuffer>, query = '') => fetch(`${base}/v1/captions${query}`, { method: 'POST', headers, body }),
    async settled(id: string): Promise<JobView> {
      for (;;) {
        const job = await (await fetch(`${base}/v1/captions/${id}`, { headers })).json() as JobView;
        if (job.status === 'done' || job.status === 'failed') return job;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
  };
}
const done = (language: string | null) => ({ type: 'done', language, model: 'parakeet-tdt-0.6b-v3', vtt: 'WEBVTT\n', cues: 0 }) as const;

test('takes a clip, reads it once, and removes the sound after', async () => {
  const files: string[] = [];
  const api = await serve(async ({ file, language, seconds }) => {
    assert.ok(existsSync(file));
    assert.equal(seconds, 1);
    files.push(file);
    return done(language);
  });
  const answer = await api.post(clip, '?language=pt-BR');
  assert.equal(answer.status, 202);
  const job = await api.settled(((await answer.json()) as JobView).id);
  assert.deepEqual([job.status, job.language, job.vtt], ['done', 'pt', 'WEBVTT\n']);
  assert.equal(files.length, 1);
  assert.equal(existsSync(files[0]!), false);
});

test('keeps out anyone without the token', async () => {
  const api = await serve(async () => done(null));
  assert.equal((await fetch(`${api.base}/v1/captions`, { method: 'POST', body: clip })).status, 401);
  assert.equal((await fetch(`${api.base}/v1/captions/00000000-0000-0000-0000-000000000000`)).status, 401);
  assert.equal((await fetch(`${api.base}/health`)).status, 200);
});

test('refuses a clip that is too long or empty, and says when the line is full', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const api = await serve(async () => { await held; return done(null); }, 1);
  assert.equal((await api.post(new Uint8Array(6 * 32_000))).status, 413);
  assert.equal((await api.post(new Uint8Array(10))).status, 400);
  assert.equal((await api.post(clip)).status, 202);
  assert.equal((await api.post(clip)).status, 202);
  const full = await api.post(clip);
  assert.equal(full.status, 503);
  assert.equal(full.headers.get('retry-after'), '60');
  release();
});

test('a clip that fails does not hold up the next', async () => {
  let count = 0;
  const api = await serve(async () => { count += 1; if (count === 1) throw new Error('stuck'); return done('en'); });
  const [first, second] = [await (await api.post(clip)).json() as JobView, await (await api.post(clip)).json() as JobView];
  assert.equal((await api.settled(first.id)).status, 'failed');
  assert.equal((await api.settled(second.id)).status, 'done');
});

test('will not start without a real token', async () => {
  await assert.rejects(makeServer(new Jobs(async () => done(null), { maxWaiting: 1, keepMs: 1 }), { token: '', maxSeconds: 1 }), /CAPTIONS_TOKEN/);
});
