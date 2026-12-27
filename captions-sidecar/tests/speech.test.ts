import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atQuietMoments, knownLanguage, modelFor, partsWithSpeech, wordsFromPieces, wordsOverSpeech } from '../src/speech.ts';

test('names a language the way the models do, and picks the model for it', () => {
  assert.equal(knownLanguage('pt-BR'), 'pt');
  assert.equal(knownLanguage('nb'), 'no');
  assert.equal(knownLanguage('tlh'), null);
  assert.equal(knownLanguage(''), null);
  assert.equal(modelFor('en'), 'parakeet-tdt-0.6b-v3');
  for (const language of ['ja', 'sv', 'lv']) assert.equal(modelFor(language), 'whisper-large-v3-turbo');
});

test('reads only the parts with speech, and without the silence around it', () => {
  const parts = partsWithSpeech([{ start: 0, end: 15 }, { start: 15, end: 30 }, { start: 30, end: 40 }], [{ start: 4, end: 6 }, { start: 8, end: 9 }, { start: 39, end: 41 }]);
  assert.deepEqual(parts, [
    { start: 3, end: 10, said: [{ start: 4, end: 6 }, { start: 8, end: 9 }] },
    { start: 38, end: 40, said: [{ start: 39, end: 40 }] },
  ]);
});

test('cuts a long clip at quiet moments and leaves nothing out', () => {
  const samples = Float32Array.from({ length: 16_000 * 45 }, (_, index) => (Math.abs(index / 16_000 - 14) < 0.2 || Math.abs(index / 16_000 - 27) < 0.2 ? 0 : Math.sin(index)));
  const parts = atQuietMoments(samples);
  assert.equal(parts[0]!.start, 0);
  assert.equal(parts.at(-1)!.end, 45);
  assert.ok(Math.abs(parts[0]!.end - 14) < 0.2 && Math.abs(parts[1]!.end - 27) < 0.2);
  for (const [index, part] of parts.entries()) {
    assert.ok(part.end - part.start <= 20);
    if (index > 0) assert.equal(part.start, parts[index - 1]!.end);
  }
  assert.deepEqual(atQuietMoments(new Float32Array(16_000 * 3)), [{ start: 0, end: 3 }]);
});

test('joins word pieces, and keeps a late full stop from holding a word on screen', () => {
  assert.deepEqual(
    wordsFromPieces([' Good', ' mor', 'ning', '.', ' Hi'], [0.1, 0.5, 0.7, 1.9, 2.2], [0.2, 0.2, 0.2, 0.1, 0.2], 10).map((word) => [word.text, +word.start.toFixed(2), +word.end.toFixed(2)]),
    [['Good', 10.1, 10.3], ['morning.', 10.5, 10.9], ['Hi', 12.2, 12.4]],
  );
});

test('shares a text out over the time it was said in', () => {
  const words = wordsOverSpeech('one three', [{ start: 2, end: 4 }], 'tr');
  assert.deepEqual(words.map((word) => word.text), ['one', 'three']);
  assert.equal(words[0]!.start, 2);
  assert.equal(words[1]!.end, 4);
  const japanese = wordsOverSpeech('今日は良い天気です。', [{ start: 0, end: 3 }], 'ja');
  assert.equal(japanese.map((word) => word.text).join(''), '今日は良い天気です。');
  assert.ok(japanese.every((word) => word.joined) && japanese.at(-1)!.text.endsWith('。') && japanese.at(-1)!.text.length > 1);
});

test('leaves the pause between two sentences free of words', () => {
  const words = wordsOverSpeech('aaa bbb ccc ddd', [{ start: 1, end: 3 }, { start: 6, end: 8 }], 'tr');
  assert.deepEqual(words.map((word) => [word.start, word.end].map((value) => +value.toFixed(3))), [[1, 2], [2, 3], [6, 7], [7, 8]]);
});
