import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MediaPipelineError } from '../src/utils/errorHandling';
import { fetchMediaResponseOnce, parseRemoteRetryAfterMs, scheduledMediaRetryDelayMs, MAX_REMOTE_QUARANTINE_MS } from '../src/utils/remoteFetchRetry';

test('remote Retry-After supports integer and three UTC dates but not malformed prefixes', () => {
  const now = Date.parse('2026-04-10T00:00:00Z');
  assert.equal(parseRemoteRetryAfterMs('120', now), 120000);
  assert.equal(parseRemoteRetryAfterMs('Fri, 10 Apr 2026 00:00:05 GMT', now), 5000);
  assert.equal(parseRemoteRetryAfterMs('Friday, 10-Apr-26 00:00:05 GMT', now), 5000);
  assert.equal(parseRemoteRetryAfterMs('Fri Apr 10 00:00:05 2026', now), 5000);
  for (const header of ['3.5','120junk','+12','-1','1e3','Fri, 31 Feb 2027 00:00:00 GMT','   ']) {
    assert.equal(parseRemoteRetryAfterMs(header, now), undefined);
  }
});
test('HTTP 429 longer than former inline cap consumes exactly one source attempt and carries origin floor', async () => {
  let attempts = 0, cancelled = 0;
  const now = 1_000_000;
  let caught: unknown;
  try {
    await fetchMediaResponseOnce(async () => {
      attempts++;
      return { status: 429, headers: { get: () => '120' }, body: { cancel: async () => { cancelled++; } } };
    }, () => now);
  } catch (err) { caught = err; }
  assert(caught instanceof MediaPipelineError);
  assert.equal(caught.retryable, true);
  assert.equal(caught.retryNotBeforeMs, now + 120000);
  assert.equal(attempts, 1);
  assert.equal(cancelled, 1);
  for (let i = 0; i < 20; i++) {
    const delay = scheduledMediaRetryDelayMs(0, 1000, 60000, caught, now);
    assert(delay >= 120000 && delay <= 132000);
  }
});
test('origin asks beyond one-hour policy: quarantine with no early scheduled retry', async () => {
  let attempts = 0;
  const now = 1_000_000;
  await assert.rejects(fetchMediaResponseOnce(async () => {
    attempts++;
    return { status: 503, headers: { get: () => '7200' } };
  }, () => now), (err: unknown) => err instanceof MediaPipelineError &&
    !err.retryable && err.code === 'FETCH_RETRY_AFTER_EXCEEDS_POLICY' && err.retryNotBeforeMs === now + 7200000);
  assert.equal(attempts, 1);
});
test('absurdly large Retry-After cannot overflow, cause early retry, or suppress indefinitely', async () => {
  let attempts = 0;
  const now = 1_000_000;
  await assert.rejects(fetchMediaResponseOnce(async () => {
    attempts++;
    return { status: 429, headers: { get: () => '9'.repeat(400) } };
  }, () => now), (err: unknown) => err instanceof MediaPipelineError &&
    !err.retryable && err.code === 'FETCH_RETRY_AFTER_EXCEEDS_POLICY' &&
    err.retryNotBeforeMs === now + MAX_REMOTE_QUARANTINE_MS && Number.isFinite(err.retryNotBeforeMs));
  assert.equal(attempts, 1);
});
test('one ordinary transport failure is typed for durable retry without inline replay', async () => {
  let attempts = 0;
  await assert.rejects(fetchMediaResponseOnce(async () => {
    attempts++;
    throw new Error('fetch failed', { cause: Object.assign(Error('connection reset'), { code: 'ECONNRESET' }) });
  }), (err: unknown) => err instanceof MediaPipelineError && err.retryable && err.retryNotBeforeMs === undefined);
  assert.equal(attempts, 1);
});
test('invalid Retry-After falls back to ordinary capped jitter, not an unbounded delay', async () => {
  let caught: unknown;
  try { await fetchMediaResponseOnce(async () => ({ status: 429, headers: { get: () => '12junk' } })); }
  catch (err) { caught = err; }
  assert(caught instanceof MediaPipelineError && caught.retryNotBeforeMs === undefined);
  for (let i=0;i<20;i++) {
    const delay = scheduledMediaRetryDelayMs(10, 1000, 60000, caught);
    assert(delay >= 0 && delay <= 60000);
  }
});
