import { test } from 'node:test';
import assert from 'node:assert/strict';
import { credentialShape } from '../src/storage/credentialShape.ts';

test('a credential is described by its shape, never its value', () => {
  const key = 'a'.repeat(32);
  const shape = credentialShape(key);
  assert.deepEqual(shape, { length: 32, paddedWithWhitespace: false, innerWhitespace: false, wrappedInQuotes: false, hex: true });
  assert.ok(!JSON.stringify(shape).includes(key));
});

test('padding, quotes and a token that is not an S3 key show up', () => {
  assert.equal(credentialShape(`${'b'.repeat(64)}\n`).paddedWithWhitespace, true);
  assert.equal(credentialShape(' x ').paddedWithWhitespace, true);
  assert.equal(credentialShape(`"${'c'.repeat(64)}"`).wrappedInQuotes, true);
  assert.equal(credentialShape('abc def').innerWhitespace, true);
  const token = credentialShape('Xy_9'.repeat(10));
  assert.equal(token.length, 40);
  assert.equal(token.hex, false);
  assert.equal(credentialShape('').hex, false);
});
