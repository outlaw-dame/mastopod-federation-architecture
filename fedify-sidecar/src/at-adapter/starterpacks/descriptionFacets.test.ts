import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { descriptionFacets } from './descriptionFacets.js';

const DID = 'did:plc:memberaaaaaaaaaaaaaaaaaa';
const words = async (text: string, handles: Record<string, string> = {}) =>
  (await descriptionFacets(text, async (handle) => handles[handle] ?? null)).map((f) => ({
    text: Buffer.from(text).subarray(f.index.byteStart, f.index.byteEnd).toString(),
    ...f.features[0],
  }));

describe('descriptionFacets', () => {
  it('finds links, mentions and hashtags, by their place in bytes', async () => {
    expect(await words('Café 🌱 by @alice.example, see https://garden.example/a?b=1. #Gardening', { 'alice.example': DID })).toEqual([
      { text: '@alice.example', $type: 'app.bsky.richtext.facet#mention', did: DID },
      { text: 'https://garden.example/a?b=1', $type: 'app.bsky.richtext.facet#link', uri: 'https://garden.example/a?b=1' },
      { text: '#Gardening', $type: 'app.bsky.richtext.facet#tag', tag: 'gardening' },
    ]);
  });

  it('leaves alone fediverse addresses, unknown handles, and a # inside a link', async () => {
    expect(await words('@bob.example@social.example @nobody.example mail@alice.example', { 'bob.example': DID, 'alice.example': DID })).toEqual([]);
    expect((await words('(https://garden.example/a#part)')).map((f) => f.text)).toEqual(['https://garden.example/a#part']);
  });

  it('keeps going when a handle cannot be looked up', async () => {
    expect(await descriptionFacets('@alice.example', async () => { throw new Error('down'); })).toEqual([]);
  });
});
