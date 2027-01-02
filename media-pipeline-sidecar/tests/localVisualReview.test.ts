import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { logger } from '../src/logger';
import assert from 'node:assert/strict';
import { formatCandidatePdq, rgbToTensorValues, parseVisualScores, videoSampleSeconds, summarizeVisualReview, reviewPublicImage, checkVisualReview } from '../src/processing/localVisualReview';
import { runSafetyAdapters, serializeSafetySignals, parseSafetySignals } from '../src/adapters/safetySignals';

test('private and unspecified visibility cannot call external safety adapters', async () => {
  let calls = 0;
  const adapter = { name: 'test', async execute() { calls++; return null; } };
  assert.deepEqual(await runSafetyAdapters([adapter], { visibility: 'private', url: 'https://example.test/private', buffer: Buffer.from('secret') }), []);
  assert.deepEqual(await runSafetyAdapters([adapter], { buffer: Buffer.from('secret') }), []);
  assert.equal(calls, 0);
  await runSafetyAdapters([adapter], { visibility: 'public', url: 'https://example.test/public' });
  assert.equal(calls, 1);
});
test('RGB preprocessing, bounded samples and probability validation', () => {
  const rgb = Buffer.alloc(224 * 224 * 3);
  rgb[0] = 17; rgb[1] = 91; rgb[2] = 221;
  const tensor = rgbToTensorValues(rgb);
  assert.equal(tensor[0], 17); assert.equal(tensor[224 * 224], 91); assert.equal(tensor[2 * 224 * 224], 221);
  assert.throws(() => rgbToTensorValues(Buffer.alloc(1)));
  assert.deepEqual(parseVisualScores([.1, .2, .7]), { nsfl: .1, nsfw: .2, sfw: .7 });
  assert.throws(() => parseVisualScores([0, 0, 0]));
  assert.throws(() => parseVisualScores([NaN, 0, 1]));
  assert.equal(videoSampleSeconds(100).length, 8);
  assert.ok(videoSampleSeconds(100).every(x => x > 0 && x < 100));
  assert.throws(() => videoSampleSeconds(Infinity));
});
test('incomplete visual coverage is unavailable, candidate hashes retain provenance', () => {
  const frame = { at: 1, scores: { nsfl: .02, nsfw: .93, sfw: .05 }, fingerprint: { hash: 'a'.repeat(64), quality: 88 } };
  assert.deepEqual(summarizeVisualReview([frame], 2)[0].labels, ['review-unavailable']);
  const review = summarizeVisualReview([frame], 1);
  assert.deepEqual(review[0].labels, ['review-nsfw']);
  assert.equal(review[1].source, 'local-pdq-candidate-v1');
  assert.deepEqual(parseSafetySignals(serializeSafetySignals(review)), review);
});
test('private images never enter the experimental model even when a path is configured', async () => {
  const old = process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH;
  try {
    process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH = '/invalid';
    assert.deepEqual(await reviewPublicImage(Buffer.from('private'), 'private'), []);
  } finally {
    if (old === undefined) delete process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH;
    else process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH = old;
  }
});

test('a model that is missing or damaged is an error at the start, not only unreviewed media later', async () => {
  const old = process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH;
  const messages: unknown[] = [];
  const error = mock.method(logger, 'error', (...args: unknown[]) => { messages.push(args); });
  try {
    delete process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH;
    assert.equal(await checkVisualReview(), null);
    process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH = fileURLToPath(import.meta.url);
    assert.equal(await checkVisualReview(), false);
    assert.match(JSON.stringify(messages), /digest mismatch.*visual-review-not-working/);
    // Media that arrives now goes on, marked as not reviewed.
    const [signal] = await reviewPublicImage(Buffer.from('x'), 'public');
    assert.deepEqual(signal.labels, ['review-unavailable']);
  } finally {
    error.mock.restore();
    if (old === undefined) delete process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH;
    else process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH = old;
  }
});

test('PDQ candidate serializes native 16-bit words without swapping their bytes', () => {
  assert.equal(formatCandidatePdq('1234' + '0000'.repeat(14) + 'ABCD'), 'abcd' + '0000'.repeat(14) + '1234');
  for (const invalid of ['a'.repeat(63), 'a'.repeat(65), 'x'.repeat(64)]) {
    assert.throws(() => formatCandidatePdq(invalid));
  }
});

test('the scores are kept with a file only when the whole of it was reviewed', async () => {
  const { visualReviewScores } = await import('../src/adapters/safetySignals');
  const review = (raw: unknown, labels: string[] = []) => [{ source: 'local-visual-review-v1' as const, labels, raw }];
  assert.deepEqual(visualReviewScores(review({ nsfw: 0.91234, nsfl: 0.0004 }, ['review-nsfw'])), { nsfw: 0.912, nsfl: 0 });
  for (const signals of [[], review({ sampled: 3 }, ['review-unavailable']), review({ nsfw: 1, nsfl: 1 }, ['review-unavailable']),
    review({ nsfw: 2, nsfl: 0 }), review({ nsfw: 0.5 }), review(undefined), [{ source: 'pdq-hash' as const, labels: [], raw: { nsfw: 1, nsfl: 1 } }]]) {
    assert.equal(visualReviewScores(signals), undefined);
  }
});
