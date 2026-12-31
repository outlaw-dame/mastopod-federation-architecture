/**
 * standard.site long-form documents (Leaflet, Offprint, pckt, GreenGale, ...)
 * arriving on at.ingress.v1 become searchable 'article' documents.
 */
import { describe, expect, it } from 'vitest';
import { ApSearchProjector } from '../projectors/ApSearchProjector.js';
import { AtSearchProjector, InMemoryAtSearchConsentStore } from '../projectors/AtSearchProjector.js';
import {
  HttpStandardSitePublicationFetcher,
  InMemoryStandardSitePublicationStore,
  RedisStandardSitePublicationStore,
  type StandardSitePublicationFetcher,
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

function pipeline(fetcher?: StandardSitePublicationFetcher) {
  const osClient = new InMemoryOpenSearchClient();
  const aliasCache = new InMemorySearchDocAliasCache();
  const writer = new PublicContentIndexWriter(osClient, aliasCache, new DefaultSearchDedupService(aliasCache));
  const bus = new SearchEventBus();
  bus.on('search.public.upsert.v1', async (p) => writer.onUpsert(p as any));
  bus.on('search.public.delete.v1', async (p) => writer.onDelete(p as any));
  bus.on('search.public.delete-by-publication.v1', async (p) => writer.onDeleteByPublication(p as any));
  const projector = new AtSearchProjector(new PassThroughResolver(), bus, new InMemoryAtSearchConsentStore(),
    new InMemoryStandardSitePublicationStore(), fetcher);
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

describe('standard.site publications we never saw on the firehose', () => {
  const docId = SearchDocIdStrategy.forRemoteAt(`at://${DID}/site.standard.document/3mdocdocdocdo`);

  it("looks the publication up at the author's PDS once, and links the article", async () => {
    const calls: string[] = [];
    const fetcher: StandardSitePublicationFetcher = {
      async fetch(uri) { calls.push(uri); return { url: 'https://writer.example/blog', showInDiscover: true }; },
    };
    const { osClient, projector } = pipeline(fetcher);
    await projector.onAtIngressEvent(commit('create', 'site.standard.document', '3mdocdocdocdo', leafletDocument('One', 'x')));
    await projector.onAtIngressEvent(commit('update', 'site.standard.document', '3mdocdocdocdo', leafletDocument('Two', 'y')));
    expect((await osClient.get(docId))?.url).toBe('https://writer.example/blog/3mdocdocdocdo');
    expect(calls).toEqual([PUB]);
  });

  it('honours an opt-out it finds there', async () => {
    const { osClient, projector } = pipeline({ async fetch() { return { url: 'https://w.example', showInDiscover: false }; } });
    await projector.onAtIngressEvent(commit('create', 'site.standard.document', '3mdocdocdocdo', leafletDocument('Hidden', 'x')));
    expect(await osClient.get(docId)).toBeNull();
  });

  it('remembers a missing publication and indexes the article without a link', async () => {
    let calls = 0;
    const { osClient, projector } = pipeline({ async fetch() { calls++; return 'missing'; } });
    await projector.onAtIngressEvent(commit('create', 'site.standard.document', '3mdocdocdocdo', leafletDocument('One', 'x')));
    await projector.onAtIngressEvent(commit('update', 'site.standard.document', '3mdocdocdocdo', leafletDocument('Two', 'y')));
    const doc = await osClient.get(docId);
    expect(doc?.title).toBe('Two');
    expect(doc?.url).toBeUndefined();
    expect(calls).toBe(1);
  });

  it('asks again later when the PDS could not be reached', async () => {
    let calls = 0;
    const { osClient, projector } = pipeline({ async fetch() { calls++; return null; } });
    await projector.onAtIngressEvent(commit('create', 'site.standard.document', '3mdocdocdocdo', leafletDocument('One', 'x')));
    await projector.onAtIngressEvent(commit('update', 'site.standard.document', '3mdocdocdocdo', leafletDocument('Two', 'y')));
    expect((await osClient.get(docId))?.title).toBe('Two');
    expect(calls).toBe(2);
  });
});

describe('HttpStandardSitePublicationFetcher', () => {
  const body = (value: unknown, status = 200) => ({ statusCode: status, body: Buffer.from(JSON.stringify(value)), truncated: false });

  it("reads the record from the PDS that the DID document names", async () => {
    const urls: string[] = [];
    const fetcher = new HttpStandardSitePublicationFetcher({
      resolvePds: async () => 'https://pds.example',
      get: async (url) => { urls.push(url); return body({ uri: PUB, value: { url: 'https://w.example', name: 'W' } }); },
    });
    expect(await fetcher.fetch(PUB)).toEqual({ url: 'https://w.example/', showInDiscover: true });
    expect(urls).toEqual([`https://pds.example/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(DID)}&collection=site.standard.publication&rkey=3mpubpubpubpu`]);
  });

  it('shares one lookup among simultaneous asks', async () => {
    let gets = 0;
    const fetcher = new HttpStandardSitePublicationFetcher({
      resolvePds: async () => 'https://pds.example',
      get: async () => { gets++; await new Promise((r) => setTimeout(r, 5)); return body({ uri: PUB, value: { url: 'https://w.example', name: 'W' } }); },
    });
    await Promise.all([fetcher.fetch(PUB), fetcher.fetch(PUB), fetcher.fetch(PUB)]);
    expect(gets).toBe(1);
  });

  it('tells a missing record from an answer it cannot trust', async () => {
    const make = (answer: ReturnType<typeof body> | null, pds: string | null = 'https://pds.example') =>
      new HttpStandardSitePublicationFetcher({ resolvePds: async () => pds, get: async () => answer });
    expect(await make(body({ error: 'RecordNotFound' }, 400)).fetch(PUB)).toBe('missing');
    expect(await make(body({}, 404)).fetch(PUB)).toBe('missing');
    expect(await make(body({ uri: PUB, value: { name: 'no url' } })).fetch(PUB)).toBe('missing');
    // Another record's answer, a server error, no answer, no PDS, a cut body: ask again later.
    expect(await make(body({ uri: `at://${DID}/site.standard.publication/other`, value: { url: 'https://x.example', name: 'X' } })).fetch(PUB)).toBeNull();
    expect(await make(body({}, 502)).fetch(PUB)).toBeNull();
    expect(await make(null).fetch(PUB)).toBeNull();
    expect(await make(body({}), null).fetch(PUB)).toBeNull();
    expect(await make({ ...body({ uri: PUB, value: { url: 'https://w.example', name: 'W' } }), truncated: true }).fetch(PUB)).toBeNull();
    expect(await make(body({})).fetch('https://not-an-at-uri')).toBe('missing');
  });
});

describe('long-form formats from before standard.site', () => {
  const id = (collection: string, rkey = '3mdocdocdocdo') => SearchDocIdStrategy.forRemoteAt(`at://${DID}/${collection}/${rkey}`);
  const leafletPub = `at://${DID}/pub.leaflet.publication/3mpubpubpubpu`;
  const oldLeaflet = (title: string) => ({
    $type: 'pub.leaflet.document', title, author: DID, publishedAt: '2025-06-01T00:00:00.000Z', publication: leafletPub,
    description: 'Old standfirst', tags: ['notes'],
    pages: [{ $type: 'pub.leaflet.pages.linearDocument', blocks: [
      { block: { $type: 'pub.leaflet.blocks.text', plaintext: 'Body from before the move.' } },
      { block: { $type: 'pub.leaflet.blocks.unorderedList', children: [{ content: { $type: 'pub.leaflet.blocks.text', plaintext: 'A list item' } }] } },
    ] }],
  });

  it('indexes a WhiteWind entry with its own address, and keeps drafts and unlisted entries out', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commit('create', 'com.whtwnd.blog.entry', '3mdocdocdocdo', {
      $type: 'com.whtwnd.blog.entry', content: '# Running a pod\n\nMarkdown body.', createdAt: '2026-02-16T00:00:00.000Z',
    }));
    const doc = await osClient.get(id('com.whtwnd.blog.entry'));
    expect(doc?.title).toBe('Running a pod');
    expect(doc?.url).toBe(`https://whtwnd.com/${DID}/3mdocdocdocdo`);
    expect(doc?.contentKind).toBe('article');
    // Made unlisted later: it leaves search.
    await projector.onAtIngressEvent(commit('update', 'com.whtwnd.blog.entry', '3mdocdocdocdo', {
      content: 'x', visibility: 'url',
    }));
    expect(await osClient.get(id('com.whtwnd.blog.entry'))).toBeNull();
    await projector.onAtIngressEvent(commit('create', 'com.whtwnd.blog.entry', '3mdraftdraftd', { content: 'draft', isDraft: true }));
    expect(await osClient.get(id('com.whtwnd.blog.entry', '3mdraftdraftd'))).toBeNull();
  });

  it('indexes an old Leaflet document at its publication address, with list text', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commit('create', 'pub.leaflet.publication', '3mpubpubpubpu', { name: 'Lab', base_path: 'lab.leaflet.pub' }));
    await projector.onAtIngressEvent(commit('update', 'pub.leaflet.document', '3mdocdocdocdo', oldLeaflet('Old post')));
    const doc = await osClient.get(id('pub.leaflet.document'));
    expect(doc?.url).toBe('https://lab.leaflet.pub/3mdocdocdocdo');
    expect(doc?.text).toContain('A list item');
    expect(doc?.summary).toBe('Old standfirst');
  });

  it('keeps one copy when the same post exists in both formats, whichever arrives first', async () => {
    const first = pipeline();
    await first.projector.onAtIngressEvent(commit('update', 'pub.leaflet.document', '3mdocdocdocdo', oldLeaflet('Old')));
    expect(await first.osClient.get(id('pub.leaflet.document'))).not.toBeNull();
    await first.projector.onAtIngressEvent(commit('create', 'site.standard.document', '3mdocdocdocdo', leafletDocument('New', 'x')));
    expect(await first.osClient.get(id('pub.leaflet.document'))).toBeNull();
    expect(await first.osClient.get(id('site.standard.document'))).not.toBeNull();

    const second = pipeline();
    await second.projector.onAtIngressEvent(commit('create', 'site.standard.document', '3mdocdocdocdo', leafletDocument('New', 'x')));
    await second.projector.onAtIngressEvent(commit('update', 'pub.leaflet.document', '3mdocdocdocdo', oldLeaflet('Old')));
    expect(await second.osClient.get(id('pub.leaflet.document'))).toBeNull();
  });

  it('notes a standard.site document for two weeks, and an older form for longer', async () => {
    const kept = new Map<string, { value: string; seconds: number }>();
    const store = new RedisStandardSitePublicationStore({
      get: async (key) => kept.get(key)?.value ?? null,
      set: async (key, value, _ex, seconds) => { kept.set(key, { value, seconds: Number(seconds) }); },
    });
    await store.noteLongForm(DID, 'a', 'pub.leaflet.document');
    expect([...kept.values()]).toEqual([{ value: 'pub.leaflet.document', seconds: 180 * 86_400 }]);
    await store.noteLongForm(DID, 'a', 'site.standard.document');
    await store.noteLongForm(DID, 'a', 'pub.leaflet.document');
    expect([...kept.values()]).toEqual([{ value: 'site.standard.document', seconds: 14 * 86_400 }]);
  });

  it('removes an old Leaflet document that goes back to being a draft', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commit('update', 'pub.leaflet.document', '3mdocdocdocdo', oldLeaflet('Was published')));
    expect(await osClient.get(id('pub.leaflet.document'))).not.toBeNull();
    const draft: Record<string, unknown> = { ...oldLeaflet('Draft again') };
    delete draft['publishedAt'];
    await projector.onAtIngressEvent(commit('update', 'pub.leaflet.document', '3mdocdocdocdo', draft));
    expect(await osClient.get(id('pub.leaflet.document'))).toBeNull();
  });

  it('honours an old Leaflet publication that opted out of discovery', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commit('create', 'pub.leaflet.publication', '3mpubpubpubpu', {
      name: 'Lab', base_path: 'lab.leaflet.pub', preferences: { showInDiscover: false },
    }));
    await projector.onAtIngressEvent(commit('update', 'pub.leaflet.document', '3mdocdocdocdo', oldLeaflet('Hidden')));
    expect(await osClient.get(id('pub.leaflet.document'))).toBeNull();
  });

  it("believes a pckt post's address only on pckt's own domain", async () => {
    const { osClient, projector } = pipeline();
    const post = (url: string) => ({ title: 'A pckt post', url, blog: { uri: 'at://x', cid: 'y' }, blocks: [], bodyPlain: 'Plain body' });
    await projector.onAtIngressEvent(commit('update', 'blog.pckt.post', '3mdocdocdocdo', post('https://writer.pckt.blog/a-post')));
    expect((await osClient.get(id('blog.pckt.post')))?.url).toBe('https://writer.pckt.blog/a-post');
    await projector.onAtIngressEvent(commit('update', 'blog.pckt.post', '3motherothero', post('https://evil.example/a-post')));
    const other = await osClient.get(id('blog.pckt.post', '3motherothero'));
    expect(other?.text).toBe('Plain body');
    expect(other?.url).toBeUndefined();
  });

  it('refuses a Leaflet publication whose base path is not a host name', async () => {
    const { readLeafletPublication } = await import('../projectors/StandardSiteProjection.js');
    expect(readLeafletPublication({ name: 'x', base_path: 'lab.leaflet.pub' })?.url).toBe('https://lab.leaflet.pub/');
    for (const bad of ['localhost', 'evil.example/../x', 'user@host.example', 'host.example:8080', '']) {
      expect(readLeafletPublication({ name: 'x', base_path: bad })).toBeNull();
    }
  });
});

describe('shared source metadata edits', () => {
  it('preserves Standard.site self-label and cover-only revisions', async () => {
    const { osClient, projector } = pipeline();
    const rkey = '3mdocdocdocdo';
    const uri = `at://${DID}/site.standard.document/${rkey}`;
    const original = leafletDocument('Title', 'Body');
    const cover = { $type: 'blob', ref: { $link: 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy' }, mimeType: 'image/jpeg' };
    await projector.onAtIngressEvent(commit('create', 'site.standard.document', rkey, {
      ...original, coverImage: cover, labels: { $type: 'com.atproto.label.defs#selfLabels', values: [{ val: 'sexual' }] },
    }));
    const id = SearchDocIdStrategy.forRemoteAt(uri);
    expect(await osClient.get(id)).toMatchObject({ sourceSafety: { sensitive: null, contentWarning: null, selfLabels: ['sexual'] }, hasMedia: true, mediaCount: 1 });
    const cover2 = { ...cover, ref: { $link: 'bafkreidivzimqfqtoqxkrpge6bjyhlvxqs3rhe73owtmdulaxr5do5in7u' } };
    await projector.onAtIngressEvent(commit('update', 'site.standard.document', rkey, {
      ...original, coverImage: cover2, labels: { $type: 'com.atproto.label.defs#selfLabels', values: [] },
    }));
    expect(await osClient.get(id)).toMatchObject({ sourceSafety: { selfLabels: [] }, mediaItems: [{ atCid: cover2.ref.$link }] });
    await projector.onAtIngressEvent(commit('update', 'site.standard.document', rkey, original));
    expect(await osClient.get(id)).toMatchObject({ hasMedia: false, mediaCount: 0, mediaItems: [], sourceSafety: { selfLabels: null } });
  });
  it('preserves AP article identity and sensitive summary through an edit', async () => {
    const osClient = new InMemoryOpenSearchClient();
    const aliasCache = new InMemorySearchDocAliasCache();
    const writer = new PublicContentIndexWriter(osClient, aliasCache, new DefaultSearchDedupService(aliasCache));
    const bus = new SearchEventBus();
    bus.on('search.public.upsert.v1', async p => writer.onUpsert(p as any));
    const projector = new ApSearchProjector(new PassThroughResolver(), bus);
    const actor = 'https://social.example/users/ann';
    const id = 'https://social.example/articles/one';
    const pub = 'https://www.w3.org/ns/activitystreams#Public';
    const object = { id, type: 'Article', attributedTo: actor, to: [pub],
      content: '<p>Body</p>', name: 'Title', summary: 'Content warning', sensitive: true,
      searchableBy: [pub], published: '2026-12-05T00:00:00Z' };
    const send = (type: string, obj: object) => projector.onApFirehoseEvent({
      origin: 'remote', actorUri: actor, activity: { id: id + '/' + type, type, actor, object: obj },
    });
    await send('Create', object);
    const key = SearchDocIdStrategy.forRemoteAp(id);
    expect(await osClient.get(key)).toMatchObject({ contentKind: 'article', title: 'Title', sourceSafety: { sensitive: true, contentWarning: 'Content warning' } });
    await send('Update', { ...object, sensitive: false, summary: 'Standfirst' });
    expect(await osClient.get(key)).toMatchObject({ sourceSafety: { sensitive: false, contentWarning: null }, summary: 'Standfirst' });
  });
});
