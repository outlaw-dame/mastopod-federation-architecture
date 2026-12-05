/**
 * standard.site long-form documents (Leaflet, Offprint, pckt, GreenGale, ...)
 * arriving on at.ingress.v1 become searchable 'article' documents.
 */
import { describe, expect, it } from 'vitest';
import { AtSearchProjector, InMemoryAtSearchConsentStore } from '../projectors/AtSearchProjector.js';
import {
  InMemoryStandardSitePublicationStore,
  readStandardSiteDocument,
  standardSiteDocumentUrl,
} from '../projectors/StandardSiteProjection.js';
import { PublicContentIndexWriter } from '../writer/PublicContentIndexWriter.js';
import { InMemoryOpenSearchClient } from '../writer/OpenSearchClient.js';
import { InMemorySearchDocAliasCache } from '../writer/SearchDocAliasCache.js';
import { DefaultSearchDedupService } from '../aliases/SearchDedupService.js';
import { SearchEventBus } from '../service/SearchEventBus.js';
import { SearchDocIdStrategy } from '../identity/SearchDocIdStrategy.js';
import type { IdentityAliasResolver, ResolvedIdentity } from '../identity/IdentityAliasResolver.js';
import type { AtIngressEvent } from '../../at-adapter/ingress/AtIngressEvents.js';

class PassThroughResolver implements IdentityAliasResolver {
  async resolveByCanonicalId(id: string): Promise<ResolvedIdentity> { return { canonicalId: id }; }
  async resolveByApUri(uri: string): Promise<ResolvedIdentity> { return { apUri: uri }; }
  async resolveByAtDid(did: string): Promise<ResolvedIdentity> { return { atDid: did }; }
}

const DID = 'did:plc:writerwriterwriterwriter';
const PUB = `at://${DID}/site.standard.publication/3mpubpubpubpu`;

function pipeline() {
  const osClient = new InMemoryOpenSearchClient();
  const aliasCache = new InMemorySearchDocAliasCache();
  const writer = new PublicContentIndexWriter(osClient, aliasCache, new DefaultSearchDedupService(aliasCache));
  const bus = new SearchEventBus();
  bus.on('search.public.upsert.v1', async (p) => writer.onUpsert(p as any));
  bus.on('search.public.delete.v1', async (p) => writer.onDelete(p as any));
  bus.on('search.public.delete-by-publication.v1', async (p) => writer.onDeleteByPublication(p as any));
  const projector = new AtSearchProjector(new PassThroughResolver(), bus, new InMemoryAtSearchConsentStore(),
    new InMemoryStandardSitePublicationStore());
  return { osClient, projector };
}

function commit(operation: 'create' | 'update' | 'delete', collection: string, rkey: string,
  record: Record<string, unknown> | null): AtIngressEvent {
  return {
    seq: 1, did: DID, eventType: '#commit', verifiedAt: '2026-12-05T00:00:00.000Z', source: 'wss://relay.example.net',
    commit: { rev: '3kabc', operation, collection, rkey, cid: operation === 'delete' ? null : 'bafyrecord', record, signatureValid: true },
  };
}

const leafletDocument = (title: string, words: string) => ({
  $type: 'site.standard.document',
  site: PUB,
  path: '/3mdocdocdocdo',
  title,
  description: 'A standfirst',
  publishedAt: '2026-12-04T10:00:00.000Z',
  tags: ['#Fediverse', 'atproto'],
  // Leaflet leaves textContent empty; the text sits in plaintext blocks.
  content: {
    $type: 'pub.leaflet.content',
    pages: [{
      $type: 'pub.leaflet.pages.linearDocument',
      blocks: [
        { block: { $type: 'pub.leaflet.blocks.header', plaintext: 'Heading' } },
        { block: { $type: 'pub.leaflet.blocks.text', plaintext: words } },
      ],
    }],
  },
});

describe('standard.site documents in search', () => {
  it('indexes a document with its title, standfirst, body text and web address', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commit('create', 'site.standard.publication', '3mpubpubpubpu', {
      $type: 'site.standard.publication', url: 'https://greengale.app/writer/', name: 'Writer',
    }));
    await projector.onAtIngressEvent(commit('create', 'site.standard.document', '3mdocdocdocdo',
      leafletDocument('Pods on both networks', 'Long-form body text about relays.')));

    const doc = await osClient.get(SearchDocIdStrategy.forRemoteAt(`at://${DID}/site.standard.document/3mdocdocdocdo`));
    expect(doc).toMatchObject({
      contentKind: 'article',
      title: 'Pods on both networks',
      summary: 'A standfirst',
      text: 'Heading\nLong-form body text about relays.',
      // A publication on a sub-path keeps it.
      url: 'https://greengale.app/writer/3mdocdocdocdo',
      tags: ['fediverse', 'atproto'],
      createdAt: '2026-12-04T10:00:00.000Z',
    });
  });

  it('applies an edit to the same document instead of skipping it as a duplicate', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commit('create', 'site.standard.document', '3mdocdocdocdo', leafletDocument('Draft', 'first')));
    await projector.onAtIngressEvent(commit('update', 'site.standard.document', '3mdocdocdocdo', leafletDocument('Final', 'second')));
    const doc = await osClient.get(SearchDocIdStrategy.forRemoteAt(`at://${DID}/site.standard.document/3mdocdocdocdo`));
    expect(doc?.title).toBe('Final');
    expect(doc?.text).toContain('second');
    expect(doc?.createdAt).toBe('2026-12-04T10:00:00.000Z');
  });

  it('keeps documents of a publication that opted out of discovery out of search', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commit('create', 'site.standard.publication', '3mpubpubpubpu', {
      url: 'https://example.com', name: 'Quiet', preferences: { showInDiscover: false },
    }));
    await projector.onAtIngressEvent(commit('create', 'site.standard.document', '3mdocdocdocdo', leafletDocument('Hidden', 'x')));
    expect(await osClient.get(SearchDocIdStrategy.forRemoteAt(`at://${DID}/site.standard.document/3mdocdocdocdo`))).toBeNull();
  });

  it("doesn't let a document borrow another account's publication address", async () => {
    const { osClient, projector } = pipeline();
    const otherPub = 'at://did:plc:someoneelseeeeeeeeeeeeee/site.standard.publication/3mpubpubpubpu';
    await projector.onAtIngressEvent({ ...commit('create', 'site.standard.publication', '3mpubpubpubpu', {
      url: 'https://trusted.example', name: 'Theirs',
    }), did: 'did:plc:someoneelseeeeeeeeeeeeee' });
    await projector.onAtIngressEvent(commit('create', 'site.standard.document', '3mdocdocdocdo',
      { ...leafletDocument('Borrowed', 'x'), site: otherPub }));
    const doc = await osClient.get(SearchDocIdStrategy.forRemoteAt(`at://${DID}/site.standard.document/3mdocdocdocdo`));
    expect(doc?.title).toBe('Borrowed');
    expect(doc?.url).toBeUndefined();
  });

  it("removes a publication's documents when it opts out of discovery later", async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commit('create', 'site.standard.publication', '3mpubpubpubpu', { url: 'https://example.com', name: 'Mine' }));
    await projector.onAtIngressEvent(commit('create', 'site.standard.document', '3mdocdocdocdo', leafletDocument('Was public', 'x')));
    expect(await osClient.get(SearchDocIdStrategy.forRemoteAt(`at://${DID}/site.standard.document/3mdocdocdocdo`))).not.toBeNull();
    await projector.onAtIngressEvent(commit('update', 'site.standard.publication', '3mpubpubpubpu', {
      url: 'https://example.com', name: 'Mine', preferences: { showInDiscover: false },
    }));
    expect(await osClient.get(SearchDocIdStrategy.forRemoteAt(`at://${DID}/site.standard.document/3mdocdocdocdo`))).toBeNull();
  });

  it('removes a deleted document', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commit('create', 'site.standard.document', '3mdocdocdocdo', leafletDocument('Gone soon', 'x')));
    await projector.onAtIngressEvent(commit('delete', 'site.standard.document', '3mdocdocdocdo', null));
    const doc = await osClient.get(SearchDocIdStrategy.forRemoteAt(`at://${DID}/site.standard.document/3mdocdocdocdo`));
    expect(doc === null || doc.isDeleted === true).toBe(true);
  });
});

describe('standard.site record helpers', () => {
  it('joins publication URLs and paths as Bluesky does', () => {
    expect(standardSiteDocumentUrl('https://Example.com/', '/post')).toBe('https://example.com/post');
    expect(standardSiteDocumentUrl('https://example.com/blog', 'post/')).toBe('https://example.com/blog/post');
    expect(standardSiteDocumentUrl('https://example.com', undefined)).toBe('https://example.com/');
    expect(standardSiteDocumentUrl('https://example.com', '//evil.example/x')).toBe('https://example.com/evil.example/x');
    expect(standardSiteDocumentUrl('https://example.com', 'https://evil.example')).toBeNull();
    // No climbing out of the publication's path, plain or percent-encoded, and https only.
    expect(standardSiteDocumentUrl('https://host.example/writer', '../victim/x')).toBeNull();
    expect(standardSiteDocumentUrl('https://host.example/writer', '%2e%2e/victim/x')).toBeNull();
    expect(standardSiteDocumentUrl('http://host.example', '/x')).toBeNull();
  });

  it('takes textContent over the content tree, and refuses records missing required fields', () => {
    expect(readStandardSiteDocument({ site: 'https://a.example', title: 'T', publishedAt: '2026-01-01T00:00:00Z', textContent: 'plain' })?.text).toBe('plain');
    expect(readStandardSiteDocument({ site: 'https://a.example', title: 'T' })).toBeNull();
    expect(readStandardSiteDocument({ site: 'https://a.example', title: 'T', publishedAt: 'not a date' })).toBeNull();
  });
});

describe('edits in search', () => {
  const apUpsert = (objectUri: string, authorApUri: string, text: string) => ({
    stableDocId: `ap:${objectUri}`,
    upsertKind: 'full' as const,
    protocolSource: 'ap' as const,
    sourceKind: 'remote' as const,
    ap: { objectUri },
    author: { apUri: authorApUri },
    content: { text, createdAt: '2026-12-05T00:00:00.000Z' },
    indexedAt: '2026-12-05T00:00:00.000Z',
  });

  it('applies an ActivityPub edit from the author on their own host, and refuses one from another server', async () => {
    const osClient = new InMemoryOpenSearchClient();
    const aliasCache = new InMemorySearchDocAliasCache();
    const writer = new PublicContentIndexWriter(osClient, aliasCache, new DefaultSearchDedupService(aliasCache));
    const id = 'https://social.example/notes/1';
    await writer.onUpsert(apUpsert(id, 'https://social.example/users/ann', 'original'));
    await writer.onUpsert(apUpsert(id, 'https://social.example/users/ann', 'edited'));
    expect((await osClient.get(`ap:${id}`))?.text).toBe('edited');
    await writer.onUpsert(apUpsert(id, 'https://hostile.example/users/mallory', 'hijacked'));
    expect((await osClient.get(`ap:${id}`))?.text).toBe('edited');
  });
});
