import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cuesFrom, inLines, toWebVtt, widthOf, type Word } from '../src/cues.ts';

const say = (text: string, start = 0, each = 0.3): Word[] => text.split(' ').map((word, index) => ({ text: word, start: start + index * each, end: start + index * each + each * 0.9 }));

test('ends a caption with its sentence, or where the speaker pauses', () => {
  const cues = cuesFrom([...say('This is the first sentence. This is the second.'), ...say('and after a pause', 6)]);
  assert.deepEqual(cues.map((cue) => cue.text), ['This is the first sentence.', 'This is the second.', 'and after a pause']);
  assert.equal(cues[2]!.start, 6);
});

test('keeps to two lines and seven seconds, and never overlaps the next', () => {
  const cues = cuesFrom(say(Array.from({ length: 200 }, (_, index) => `word${index}`).join(' '), 0, 0.25));
  for (const [index, cue] of cues.entries()) {
    assert.ok(cue.text.split('\n').length <= 2);
    assert.ok(widthOf(cue.text.replace('\n', ' ')) <= 84);
    assert.ok(cue.end - cue.start <= 7.3);
    if (cues[index + 1]) assert.ok(cue.end <= cues[index + 1]!.start);
  }
  assert.equal(cues.map((cue) => cue.text.replace(/\n/g, ' ')).join(' ').split(' ').length, 200);
});

test('counts Chinese and Japanese characters as wide, and joins them without spaces', () => {
  const words = [...'今日はとても良い天気ですね。'].map((text, index) => ({ text, start: index * 0.2, end: index * 0.2 + 0.2, joined: true }));
  assert.equal(cuesFrom(words)[0]!.text, '今日はとても良い天気ですね。');
  assert.equal(inLines('今日はとても良い天気ですねそれでは散歩に行きましょう').split('\n').length, 2);
});

test('writes WebVTT that a caption cannot break out of', () => {
  assert.equal(
    toWebVtt([{ start: 0, end: 1.5, text: 'a < b & c' }, { start: 3661.25, end: 3662, text: 'x --> y' }]),
    'WEBVTT\n\n00:00:00.000 --> 00:00:01.500\na &lt; b &amp; c\n\n01:01:01.250 --> 01:01:02.000\nx --&gt; y\n',
  );
  assert.equal(toWebVtt([]), 'WEBVTT\n');
});
