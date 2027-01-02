import { describe, expect, it } from 'vitest';
import * as dagCbor from '@ipld/dag-cbor';
import {
  DefaultAtIngressRelevancePolicy,
  InMemoryAtIngressFollowAllowlist,
  InMemoryAtIngressInteractionStore,
  type LocalAtDidDirectory,
} from '../ingress/AtIngressRelevancePolicy.js';
import { blocksMayHaveFollowedTag, recordHasFollowedTag } from '../../discovery/FollowedTags.js';
import { quotedUriOf } from '../ingress/AtThreadBackfill.js';

const STRANGER = 'did:plc:strangercccccccccccccccc';

const noLocal: LocalAtDidDirectory = { async localDidStatus() { return null; } };

function blocksFor(...records: unknown[]): Uint8Array {
  const parts = records.map((r) => dagCbor.encode(r));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

const tagFacet = (tag: string) => ({ index: { byteStart: 0, byteEnd: tag.length + 1 }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag }] });
const post = (text: string, tags: string[] = []) => ({ $type: 'app.bsky.feed.post', text, facets: tags.map(tagFacet), createdAt: '2026-12-19T00:00:00Z' });

function policyWith(tags: string[]) {
  return new DefaultAtIngressRelevancePolicy({
    allowlist: new InMemoryAtIngressFollowAllowlist(),
    localDirectory: noLocal,
    interactions: new InMemoryAtIngressInteractionStore(),
    followedTags: { tags: new Set(tags) },
  });
}

const commit = (record: unknown, action = 'create') => ({
  eventType: '#commit',
  did: STRANGER,
  body: { blocks: blocksFor(record), ops: [{ action, path: 'app.bsky.feed.post/3kabc', cid: null }] },
});

describe('followed hashtags on the ATProto relays', () => {
  it('takes in a stranger\'s new post with a followed tag, in any case', async () => {
    const decision = await policyWith(['ai']).classifyFrame(commit(post('Reading about #AI today', ['AI'])));
    expect(decision).toEqual({ relevant: true, scope: 'interaction', reason: 'followed_tag_post' });
  });

  it('passes over posts without one, and anything that is not a new post', async () => {
    const policy = policyWith(['ai']);
    expect((await policy.classifyFrame(commit(post('I said hi', [])))).relevant).toBe(false);
    expect((await policy.classifyFrame(commit(post('#AI', ['AI']), 'update'))).relevant).toBe(false);
    expect((await policyWith([]).classifyFrame(commit(post('#AI', ['AI'])))).relevant).toBe(false);
  });

  it('keeps only the verified post whose own tags match', async () => {
    const policy = policyWith(['ai']);
    const decision = { relevant: true, scope: 'interaction' as const, reason: 'followed_tag_post' };
    const tagged = { action: 'create' as const, collection: 'app.bsky.feed.post', rkey: '1', cid: null, record: post('#AI', ['AI']) };
    // The scan matched "#ai" in the text, but the record has no tag facet: not kept.
    const untagged = { action: 'create' as const, collection: 'app.bsky.feed.post', rkey: '2', cid: null, record: post('#ai written but not tagged') };
    const like = { action: 'create' as const, collection: 'app.bsky.feed.like', rkey: '3', cid: null, record: { $type: 'app.bsky.feed.like' } };
    expect(await policy.filterVerifiedOps(STRANGER, decision, [tagged, untagged, like])).toEqual([tagged]);
  });

  it('scans raw bytes for #tag without decoding', () => {
    const tags = new Set(['ai', 'kpop']);
    expect(blocksMayHaveFollowedTag(blocksFor(post('so much #KPop')), tags)).toBe(true);
    expect(blocksMayHaveFollowedTag(blocksFor(post('ai without a hash')), tags)).toBe(false);
    expect(blocksMayHaveFollowedTag(blocksFor(post('#AI')), new Set())).toBe(false);
    expect(recordHasFollowedTag(post('x', ['ArtificialIntelligence']), new Set(['artificialintelligence']))).toBe(true);
  });

  it('lets through record-level tags, which carry no #', async () => {
    const tagged = { $type: 'app.bsky.feed.post', text: 'no hash here', tags: ['Space', 'AI'], createdAt: '2026-12-19T00:00:00Z' };
    expect(blocksMayHaveFollowedTag(blocksFor(tagged), new Set(['ai']))).toBe(true);
    expect(recordHasFollowedTag(tagged, new Set(['ai']))).toBe(true);
    expect(blocksMayHaveFollowedTag(blocksFor(tagged), new Set(['cats']))).toBe(false);
    expect((await policyWith(['ai']).classifyFrame(commit(tagged))).relevant).toBe(true);
  });
});


describe('quoted ATProto posts', () => {
  const QUOTED = 'at://did:plc:quotedaaaaaaaaaaaaaaaaaa/app.bsky.feed.post/3kq';
  it('finds the quoted post in a record embed or a record with media', () => {
    expect(quotedUriOf({ embed: { $type: 'app.bsky.embed.record', record: { uri: QUOTED, cid: 'x' } } })).toBe(QUOTED);
    expect(quotedUriOf({ embed: { $type: 'app.bsky.embed.recordWithMedia', record: { record: { uri: QUOTED, cid: 'x' } }, media: {} } })).toBe(QUOTED);
  });
  it('ignores embeds that are not posts', () => {
    expect(quotedUriOf({ embed: { $type: 'app.bsky.embed.record', record: { uri: 'at://did:plc:quotedaaaaaaaaaaaaaaaaaa/app.bsky.graph.list/1' } } })).toBeNull();
    expect(quotedUriOf({ embed: { $type: 'app.bsky.embed.images', images: [] } })).toBeNull();
    expect(quotedUriOf({})).toBeNull();
  });
});
