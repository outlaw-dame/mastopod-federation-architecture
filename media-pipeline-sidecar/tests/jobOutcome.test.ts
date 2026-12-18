import test from 'node:test';
import assert from 'node:assert/strict';
import { logJobDone, logJobFailed, safeErrorText } from '../src/queue/jobOutcome.ts';

const capture = () => {
  const lines: Array<{ level: string; fields: Record<string, unknown>; message: string }> = [];
  return {
    lines,
    log: {
      info: (fields: Record<string, unknown>, message: string) => lines.push({ level: 'info', fields, message }),
      error: (fields: Record<string, unknown>, message: string) => lines.push({ level: 'error', fields, message })
    }
  };
};
const job = { stream: 'media:process-image', group: 'g', messageId: '1-0', retryAttempt: 1 };

test('a finished job logs its stream, id, attempt and time taken', () => {
  const { lines, log } = capture();
  logJobDone(log, job, 1_000, 1_250);
  assert.deepEqual(lines, [{ level: 'info', fields: { ...job, durationMs: 250 }, message: 'worker-message-done' }]);
});

test('a failed job logs the code, status and whether it can retry', () => {
  const { lines, log } = capture();
  logJobFailed(log, job, { error: 'PutObject refused', errorCode: 'STORAGE', statusCode: '501', retryable: false, retriesExhausted: false });
  assert.equal(lines[0].level, 'error');
  assert.equal(lines[0].message, 'worker-message-failed');
  assert.deepEqual(lines[0].fields, { ...job, error: 'PutObject refused', errorCode: 'STORAGE', statusCode: '501', retryable: false, retriesExhausted: false });
});

test('error text loses URL query strings and is capped', () => {
  assert.equal(
    safeErrorText('GET https://cdn.example/a.png?X-Amz-Signature=abc failed'),
    'GET https://cdn.example/a.png?… failed'
  );
  assert.equal(safeErrorText('x'.repeat(400)).length, 301);
});
