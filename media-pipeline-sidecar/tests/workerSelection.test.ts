import test from 'node:test';
import assert from 'node:assert/strict';
import { selectWorkers, WORKER_MODULES } from '../src/workers/workerSelection.ts';

test('defaults to every worker', () => {
  assert.deepEqual(selectWorkers(undefined), Object.keys(WORKER_MODULES));
  assert.deepEqual(selectWorkers(''), Object.keys(WORKER_MODULES));
  assert.deepEqual(selectWorkers(' all '), Object.keys(WORKER_MODULES));
});

test('takes a comma-separated subset in the given order', () => {
  assert.deepEqual(selectWorkers('finalize, ingest'), ['finalize', 'ingest']);
});

test('refuses unknown, repeated or empty lists', () => {
  assert.throws(() => selectWorkers('ingest,transcode'), /unknown worker "transcode"/);
  assert.throws(() => selectWorkers('ingest,ingest'), /listed twice/);
  assert.throws(() => selectWorkers(','), /lists no workers/);
  assert.throws(() => selectWorkers('toString'), /unknown worker/);
});
