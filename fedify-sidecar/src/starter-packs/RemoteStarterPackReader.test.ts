import { describe, expect, it, vi } from 'vitest';
import { blueskyShortLink, noteListLeft, RemotePackUnavailableError, RemoteStarterPackReader } from './RemoteStarterPackReader.js';

const CREATOR = 'did:plc:creatoraaaaaaaaaaaaaaaaa';
const MEMBER_A = 'did:plc:memberaaaaaaaaaaaaaaaaaa';
const MEMBER_B = 'did:plc:memberbbbbbbbbbbbbbbbbbb';
const PACK_URI = `at://${CREATOR}/app.bsky.graph.starterpack/3kpack`;
const LIST_URI = `at://${CREATOR}/app.bsky.graph.list/3klist`;
const FEED = 'at://did:plc:feedgenaaaaaaaaaaaaaaaaa/app.bsky.feed.generator/whats-hot';
const PDS = 'https://pds.example';

class MemoryCache {
  public readonly map = new Map<string, string>();
  public readonly ttls = new Map<string, number>();
  async get(key: string) { return this.map.get(key) ?? null; }
  async set(key: string, value: string, _mode: 'EX', seconds: number) { this.map.set(key, value); this.ttls.set(key, seconds); return 'OK'; }
  public readonly sets = new Map<string, Set<string>>();
  async sadd(key: string, member: string) { this.sets.set(key, (this.sets.get(key) ?? new Set()).add(member)); return 1; }
  async srem(key: string, member: string) { return this.sets.get(key)?.delete(member) ? 1 : 0; }
  async smembers(key: string) { return [...(this.sets.get(key) ?? [])]; }
  async expire(key: string, seconds: number) { this.ttls.set(key, seconds); return 1; }
}

function atDeps(overrides: Record<string, unknown> = {}) {
  const records: Record<string, Record<string, unknown>> = {
    'app.bsky.graph.starterpack/3kpack': {
      $type: 'app.bsky.graph.starterpack',
      name: 'Gardeners',
      description: 'People who <b>grow</b> things',
      list: LIST_URI,
      feeds: [{ uri: FEED }, { uri: 'https://not-a-feed' }],
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    'app.bsky.graph.list/3klist': {
      $type: 'app.bsky.graph.list',
      name: 'Gardeners',
      purpose: 'app.bsky.graph.defs#referencelist',
      avatar: { $type: 'blob', ref: { $link: 'bafkreiavatar' }, mimeType: 'image/jpeg', size: 10 },
    },
  };
  const fetchProvenRecord = vi.fn(async (did: string, collection: string, rkey: string) => {
    const record = did === CREATOR ? records[`${collection}/${rkey}`] : undefined;
    return record ? { status: 'found' as const, rev: 'r', cid: 'c', record } : { status: 'absent' as const, rev: 'r' };
  });
  const item = (rkey: string, list: string, subject: string) => ({
    uri: `at://${CREATOR}/app.bsky.graph.listitem/${rkey}`,
    cid: 'c',
    value: { $type: 'app.bsky.graph.listitem', list, subject, createdAt: '2026-12-02T00:00:00.000Z' },
  });
  const pages = [
    { records: [item('1', LIST_URI, MEMBER_A), item('2', `at://${CREATOR}/app.bsky.graph.list/other`, MEMBER_B)], cursor: 'p2' },
    { records: [item('3', LIST_URI, MEMBER_B), item('4', LIST_URI, MEMBER_A)] },
  ];
  const listOriginRecords = vi.fn(async (_did: string, _collection: string, options: { cursor?: string }) => {
    const page = options.cursor === 'p2' ? pages[1]! : pages[0]!;
    return { status: 'found' as const, ...page, pdsEndpoint: PDS };
  });
  return { cache: new MemoryCache(), fetchProvenRecord, listOriginRecords, ...overrides };
}

describe('reading a Bluesky starter pack from its creator\'s PDS', () => {
  it('reads the pack, its list and only that list\'s members, once', async () => {
    const deps = atDeps();
    const reader = new RemoteStarterPackReader(deps as never);
    const result = await reader.read(PACK_URI);
    expect(result).toEqual({
      state: 'found',
      pack: {
        source: 'atproto',
        uri: PACK_URI,
        curator: CREATOR,
        name: 'Gardeners',
        description: 'People who <b>grow</b> things',
        avatar: `${PDS}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(CREATOR)}&cid=bafkreiavatar`,
        createdAt: '2026-12-01T00:00:00.000Z',
        members: [
          { id: MEMBER_A, featuredAt: '2026-12-02T00:00:00.000Z' },
          { id: MEMBER_B, featuredAt: '2026-12-02T00:00:00.000Z' },
        ],
        memberCount: 2,
        feeds: [FEED],
        complete: true,
      },
    });
    // A second read is one cache read.
    await reader.read(PACK_URI);
    expect(deps.fetchProvenRecord).toHaveBeenCalledTimes(2);
  });

  it('reads the list, its people and who Bluesky shows at the same time', async () => {
    const started = new Set<string>();
    let all = () => {};
    const together = new Promise<void>((resolve) => { all = resolve; });
    // Each waits until the others have begun: read one after another, this would never end.
    const begin = async (what: string) => {
      if (started.add(what).size === 3) all();
      await together;
    };
    const deps = atDeps();
    const { fetchProvenRecord, listOriginRecords } = deps;
    const result = await new RemoteStarterPackReader({
      ...deps,
      fetchProvenRecord: async (did: string, collection: string, rkey: string) => {
        if (collection === 'app.bsky.graph.list') await begin('list');
        return fetchProvenRecord(did, collection, rkey);
      },
      listOriginRecords: async (did: string, collection: string, options: { cursor?: string }) => {
        await begin('people');
        return listOriginRecords(did, collection, options);
      },
      appView: async () => {
        await begin('shown');
        return { list: { uri: LIST_URI }, items: [{ subject: { did: MEMBER_B } }] };
      },
    } as never).read(PACK_URI);
    expect(result.state === 'found' && result.pack.members.map((member) => member.id)).toEqual([MEMBER_B]);
  });

  it('answers absent when the pack is gone, or names a list in another repo', async () => {
    expect(await new RemoteStarterPackReader(atDeps() as never).read(`at://${CREATOR}/app.bsky.graph.starterpack/gone`)).toEqual({ state: 'absent' });
    const deps = atDeps({
      fetchProvenRecord: async () => ({ status: 'found', rev: 'r', cid: 'c', record: { name: 'X', list: `at://${MEMBER_A}/app.bsky.graph.list/3k` } }),
    });
    expect(await new RemoteStarterPackReader(deps as never).read(PACK_URI)).toEqual({ state: 'absent' });
  });

  it('refuses a blocked PDS without remembering it, and throws when the PDS is down', async () => {
    const blocked = atDeps({ fetchProvenRecord: async () => ({ status: 'failed', reason: 'PDS host blocked' }) });
    expect(await new RemoteStarterPackReader(blocked as never).read(PACK_URI)).toMatchObject({ state: 'refused' });
    expect(blocked.cache.map.size).toBe(0);
    const down = atDeps({ fetchProvenRecord: async () => ({ status: 'failed', reason: 'timeout' }) });
    await expect(new RemoteStarterPackReader(down as never).read(PACK_URI)).rejects.toBeInstanceOf(RemotePackUnavailableError);
  });

  it('refuses addresses that are neither a starter pack nor https', async () => {
    const reader = new RemoteStarterPackReader(atDeps() as never);
    expect(await reader.read('http://example.com/c/1')).toMatchObject({ state: 'refused' });
    expect(await reader.read(`at://${CREATOR}/app.bsky.feed.post/3k`)).toMatchObject({ state: 'refused' });
  });
});

describe('who Bluesky shows in a pack', () => {
  const getList = (dids: string[], uri = LIST_URI) => vi.fn(async () => ({ list: { uri }, items: dids.map((did) => ({ subject: { did } })) }));
  const read = async (overrides: Record<string, unknown>) => {
    const result = await new RemoteStarterPackReader(atDeps(overrides) as never).read(PACK_URI);
    if (result.state !== 'found') throw new Error(result.state);
    return { ids: result.pack.members.map((member) => member.id), count: result.pack.memberCount, complete: result.pack.complete };
  };

  it('leaves out members who asked not to be shown', async () => {
    expect(await read({ appView: getList([MEMBER_B]) })).toEqual({ ids: [MEMBER_B], count: 1, complete: true });
  });

  it('keeps everyone, as incomplete, when the AppView is down or has no such list', async () => {
    const all = { ids: [MEMBER_A, MEMBER_B], count: 2, complete: false };
    expect(await read({ appView: async () => { throw new Error('down'); } })).toEqual(all);
    expect(await read({ appView: getList([], 'at://other') })).toEqual(all);
  });

  it('leaves out an account here that just left, before the AppView knows, until it comes back', async () => {
    const deps = atDeps({ appView: getList([MEMBER_A, MEMBER_B]) });
    const reader = new RemoteStarterPackReader(deps as never);
    const pack = { uri: PACK_URI, listUri: LIST_URI };
    await reader.read(PACK_URI);
    await noteListLeft(deps.cache, pack, MEMBER_A, true);
    expect(await reader.read(PACK_URI)).toMatchObject({ pack: { members: [{ id: MEMBER_B }], memberCount: 1 } });
    await noteListLeft(deps.cache, pack, MEMBER_A, false);
    expect(await reader.read(PACK_URI)).toMatchObject({ pack: { memberCount: 2 } });
  });

  it('keeps both of two accounts that leave at the same moment', async () => {
    const deps = atDeps();
    const pack = { uri: PACK_URI, listUri: LIST_URI };
    await Promise.all([MEMBER_A, MEMBER_B].map((did) => noteListLeft(deps.cache, pack, did, true)));
    expect(await new RemoteStarterPackReader(deps as never).read(PACK_URI)).toMatchObject({ pack: { members: [], memberCount: 0 } });
  });

  it('fills the pack past people who left, however many come first', async () => {
    const dids = Array.from({ length: 320 }, (_, n) => `did:plc:${'m'.repeat(20)}${String.fromCharCode(97 + Math.floor(n / 676), 97 + Math.floor(n / 26) % 26, 97 + (n % 26))}a`);
    const records = dids.map((subject, n) => ({
      uri: `at://${CREATOR}/app.bsky.graph.listitem/${n}`, cid: 'c', value: { $type: 'app.bsky.graph.listitem', list: LIST_URI, subject },
    }));
    const listOriginRecords = async () => ({ status: 'found', records, pdsEndpoint: PDS });
    expect(await read({ listOriginRecords, appView: getList(dids.slice(200, 210)) })).toEqual({ ids: dids.slice(200, 210), count: 10, complete: true });
    expect(await read({ listOriginRecords, appView: getList(dids.slice(100)) })).toEqual({ ids: dids.slice(100, 250), count: 220, complete: false });
  });

  it('opens a pack by its page on bsky.app', async () => {
    const resolveHandle = vi.fn(async (handle: string) => (handle === 'creator.example' ? CREATOR : null));
    const reader = new RemoteStarterPackReader(atDeps({ resolveHandle }) as never);
    for (const page of ['https://bsky.app/starter-pack/Creator.example/3kpack', 'https://bsky.app/start/creator.example/3kpack', `https://bsky.app/starter-pack/${CREATOR}/3kpack`]) {
      expect(await reader.read(page)).toMatchObject({ state: 'found', pack: { uri: PACK_URI } });
    }
    expect(await reader.read('https://bsky.app/starter-pack/nobody.example/3kpack')).toEqual({ state: 'absent' });
  });

  it('opens a pack by the short link Bluesky shares', async () => {
    const shortLink = vi.fn(async (code: string) => ({
      aB3xYz: `https://bsky.app/start/${CREATOR}/3kpack?ref=x`, other: 'https://bsky.app/profile/creator.example', evil: `https://evil.example/start/${CREATOR}/3kpack`,
    } as Record<string, string>)[code] ?? null);
    const reader = new RemoteStarterPackReader(atDeps({ shortLink }) as never);
    for (const link of ['https://go.bsky.app/aB3xYz', 'https://go.bsky.app/aB3xYz/', 'https://bsky.app/starter-pack-short/aB3xYz']) {
      expect(await reader.read(link)).toMatchObject({ state: 'found', pack: { uri: PACK_URI } });
    }
    for (const code of ['other', 'evil', 'gone']) expect(await reader.read(`https://go.bsky.app/${code}`)).toEqual({ state: 'absent' });
    const down = new RemoteStarterPackReader(atDeps({ shortLink: async () => { throw new Error('down'); } }) as never);
    await expect(down.read('https://go.bsky.app/aB3xYz')).rejects.toBeInstanceOf(RemotePackUnavailableError);
  });

  it('asks the link service as the Bluesky app does', async () => {
    const answers = [Response.json({ url: 'https://bsky.app/start/x/y' }), new Response('{}', { status: 404 }), new Response('', { status: 503 })];
    const fetchImpl = vi.fn(async () => answers.shift()!);
    const ask = blueskyShortLink('test', fetchImpl as never);
    expect(await ask('abc')).toBe('https://bsky.app/start/x/y');
    expect(await ask('abc')).toBeNull();
    await expect(ask('abc')).rejects.toThrow('503');
    expect(fetchImpl).toHaveBeenCalledWith('https://go.bsky.app/abc', expect.objectContaining({ headers: expect.objectContaining({ accept: 'application/json' }) }));
  });
});

// ---- ActivityPub ----------------------------------------------------------

const COLLECTION = 'https://masto.example/collections/42';
const CURATOR = 'https://masto.example/users/alice';
const BOB = 'https://other.example/users/bob';
const CAROL = 'https://third.example/users/carol';
const DAVE = 'https://fourth.example/users/dave';

function apDeps(documents: Record<string, unknown>, failing: Set<string> = new Set()) {
  const apFetch = vi.fn(async ({ url }: { url: string }) => {
    if (failing.has(url)) return { ok: false as const, status: 503, reason: 'network' as const };
    const body = documents[url];
    return body
      ? { ok: true as const, status: 200 as const, contentType: 'application/activity+json', body, finalUrl: url, cached: false }
      : { ok: false as const, status: 404, reason: 'remote-status' as const };
  });
  return { cache: new MemoryCache(), apFetch };
}

function authorization(id: string, member: string, collection = COLLECTION) {
  return { id, type: 'FeatureAuthorization', interactingObject: collection, interactionTarget: member };
}

function collection(items: unknown[]) {
  return {
    id: COLLECTION,
    type: 'FeaturedCollection',
    attributedTo: CURATOR,
    name: 'Rustaceans',
    summaryMap: { en: '<p>People who write Rust</p>' },
    topic: { type: 'Hashtag', name: '#Rust' },
    icon: { type: 'Image', url: 'https://masto.example/media/icon.png' },
    image: { type: 'Image', url: 'https://elsewhere.example/banner.png' },
    sensitive: false,
    published: '2026-12-01T00:00:00Z',
    totalItems: items.length,
    orderedItems: items,
  };
}

describe('reading a Mastodon collection from its server', () => {
  it('keeps only members whose own server holds their consent to this collection', async () => {
    const items = [
      { type: 'FeaturedItem', featuredObject: BOB, featureAuthorization: 'https://other.example/auth/1', published: '2026-12-02T00:00:00Z' },
      // Consent claimed on the collection's server, not Carol's: never counted.
      { type: 'FeaturedItem', featuredObject: CAROL, featureAuthorization: 'https://masto.example/auth/2' },
      // Dave's server holds a consent to another collection.
      { type: 'FeaturedItem', featuredObject: DAVE, featureAuthorization: 'https://fourth.example/auth/3' },
    ];
    const deps = apDeps({
      [COLLECTION]: collection(items),
      'https://other.example/auth/1': authorization('https://other.example/auth/1', BOB),
      'https://fourth.example/auth/3': authorization('https://fourth.example/auth/3', DAVE, 'https://masto.example/collections/7'),
    });
    const result = await new RemoteStarterPackReader(deps as never).read(COLLECTION);
    expect(result).toEqual({
      state: 'found',
      pack: {
        source: 'activitypub',
        uri: COLLECTION,
        curator: CURATOR,
        name: 'Rustaceans',
        description: 'People who write Rust',
        topic: 'rust',
        language: 'en',
        avatar: 'https://masto.example/media/icon.png',
        banner: 'https://elsewhere.example/banner.png',
        createdAt: '2026-12-01T00:00:00.000Z',
        members: [{ id: BOB, featuredAt: '2026-12-02T00:00:00.000Z' }],
        // Carol and Dave aren't counted either.
        memberCount: 1,
        feeds: [],
        complete: true,
      },
    });
  });

  it('shows the members it could check and says the rest could not be checked yet', async () => {
    const items = [
      { type: 'FeaturedItem', featuredObject: BOB, featureAuthorization: 'https://other.example/auth/1' },
      { type: 'FeaturedItem', featuredObject: CAROL, featureAuthorization: 'https://third.example/auth/2' },
    ];
    const deps = apDeps(
      { [COLLECTION]: collection(items), 'https://other.example/auth/1': authorization('https://other.example/auth/1', BOB) },
      new Set(['https://third.example/auth/2']),
    );
    const result = await new RemoteStarterPackReader(deps as never).read(COLLECTION);
    expect(result).toMatchObject({ state: 'found', pack: { members: [{ id: BOB }], complete: false } });
    // Bob's verdict is remembered; Carol's is not, so she is checked again next time.
    const authKeys = [...deps.cache.map.keys()].filter((key) => key.includes(':auth:'));
    expect(authKeys).toHaveLength(1);
  });

  it('answers absent for something that is not a collection, or whose curator is on another server', async () => {
    const notCollection = apDeps({ [COLLECTION]: { id: COLLECTION, type: 'Note', attributedTo: CURATOR, name: 'x' } });
    expect(await new RemoteStarterPackReader(notCollection as never).read(COLLECTION)).toEqual({ state: 'absent' });
    const foreign = apDeps({ [COLLECTION]: { ...collection([]), attributedTo: BOB } });
    expect(await new RemoteStarterPackReader(foreign as never).read(COLLECTION)).toEqual({ state: 'absent' });
  });

  it('passes on a blocked server as refused, and an unreachable one as unavailable', async () => {
    const blocked = { cache: new MemoryCache(), apFetch: async () => ({ ok: false, status: 403, reason: 'domain-blocked' }) };
    expect(await new RemoteStarterPackReader(blocked as never).read(COLLECTION)).toEqual({ state: 'refused', reason: 'domain-blocked' });
    const down = apDeps({}, new Set([COLLECTION]));
    await expect(new RemoteStarterPackReader(down as never).read(COLLECTION)).rejects.toBeInstanceOf(RemotePackUnavailableError);
  });
});

describe('following pages and applying blocks made after a read', () => {
  it('follows a paged collection on its own server and says when more remains', async () => {
    const page1 = 'https://masto.example/collections/42?page=1';
    const page2 = 'https://masto.example/collections/42?page=2';
    const paged = { ...collection([]), totalItems: 3, orderedItems: undefined, first: page1 };
    const deps = apDeps({
      [COLLECTION]: paged,
      [page1]: { id: page1, type: 'OrderedCollectionPage', next: page2, orderedItems: [{ type: 'FeaturedItem', featuredObject: BOB, featureAuthorization: 'https://other.example/auth/1' }] },
      [page2]: { id: page2, type: 'OrderedCollectionPage', orderedItems: [{ type: 'FeaturedItem', featuredObject: CAROL, featureAuthorization: 'https://third.example/auth/2' }] },
      'https://other.example/auth/1': authorization('https://other.example/auth/1', BOB),
      'https://third.example/auth/2': authorization('https://third.example/auth/2', CAROL),
    });
    const result = await new RemoteStarterPackReader(deps as never).read(COLLECTION);
    // Both pages read; the collection says three and only two came back, so it is not complete.
    expect(result).toMatchObject({ state: 'found', pack: { members: [{ id: BOB }, { id: CAROL }], memberCount: 3, complete: false } });
  });

  it('applies a block made after the pack was remembered', async () => {
    const items = [
      { type: 'FeaturedItem', featuredObject: BOB, featureAuthorization: 'https://other.example/auth/1' },
      { type: 'FeaturedItem', featuredObject: CAROL, featureAuthorization: 'https://third.example/auth/2' },
    ];
    const deps = apDeps({
      [COLLECTION]: collection(items),
      'https://other.example/auth/1': authorization('https://other.example/auth/1', BOB),
      'https://third.example/auth/2': authorization('https://third.example/auth/2', CAROL),
    });
    const blocked = new Set<string>();
    const reader = new RemoteStarterPackReader({
      ...deps,
      screen: { isDomainBlocked: async (host: string) => blocked.has(host) },
    } as never);
    expect(await reader.read(COLLECTION)).toMatchObject({ state: 'found', pack: { members: [{ id: BOB }, { id: CAROL }] } });
    blocked.add('third.example');
    expect(await reader.read(COLLECTION)).toMatchObject({ state: 'found', pack: { members: [{ id: BOB }] } });
    blocked.add('masto.example');
    expect(await reader.read(COLLECTION)).toEqual({ state: 'refused', reason: 'policy' });
    // Read once from the origin; the rest from memory, screened each time.
    expect(deps.apFetch.mock.calls.filter(([request]) => request.url === COLLECTION)).toHaveLength(1);
  });

  it('refuses a remembered Bluesky pack once its PDS is blocked', async () => {
    const deps = atDeps();
    const blocked = new Set<string>();
    const reader = new RemoteStarterPackReader({ ...deps, screen: { isDomainBlocked: async (host: string) => blocked.has(host) } } as never);
    expect(await reader.read(PACK_URI)).toMatchObject({ state: 'found' });
    blocked.add('pds.example');
    expect(await reader.read(PACK_URI)).toEqual({ state: 'refused', reason: 'this server is blocked here' });
  });
});

describe('a member whose consent cannot be read because of a block here', () => {
  it('is left out without being remembered as having no consent', async () => {
    const items = [{ type: 'FeaturedItem', featuredObject: BOB, featureAuthorization: 'https://other.example/auth/1' }];
    let blocked = true;
    const documents: Record<string, unknown> = {
      [COLLECTION]: collection(items),
      'https://other.example/auth/1': authorization('https://other.example/auth/1', BOB),
    };
    const cache = new MemoryCache();
    const apFetch = vi.fn(async ({ url }: { url: string }) => {
      if (blocked && url.startsWith('https://other.example/')) return { ok: false as const, status: 403, reason: 'domain-blocked' as const };
      return { ok: true as const, status: 200 as const, contentType: 'application/activity+json', body: documents[url], finalUrl: url, cached: false };
    });
    const reader = new RemoteStarterPackReader({ cache, apFetch } as never);
    expect(await reader.read(COLLECTION)).toMatchObject({ state: 'found', pack: { members: [] } });
    expect([...cache.map.keys()].filter((key) => key.includes(':auth:'))).toHaveLength(0);
    blocked = false;
    for (const key of [...cache.map.keys()]) cache.map.delete(key); // the pack itself expires
    expect(await reader.read(COLLECTION)).toMatchObject({ state: 'found', pack: { members: [{ id: BOB }] } });
  });
});

describe('a page given only by reference', () => {
  it('is read from its address', async () => {
    const page1 = 'https://masto.example/collections/42?page=1';
    const paged = { ...collection([]), totalItems: 1, orderedItems: undefined, first: { id: page1, type: 'OrderedCollectionPage' } };
    const deps = apDeps({
      [COLLECTION]: paged,
      [page1]: { id: page1, type: 'OrderedCollectionPage', orderedItems: [{ type: 'FeaturedItem', featuredObject: BOB, featureAuthorization: 'https://other.example/auth/1' }] },
      'https://other.example/auth/1': authorization('https://other.example/auth/1', BOB),
    });
    expect(await new RemoteStarterPackReader(deps as never).read(COLLECTION)).toMatchObject({
      state: 'found',
      pack: { members: [{ id: BOB }], complete: true },
    });
  });
});

describe('images given as Link objects', () => {
  it('takes the href of a nested Link (as FEP-7aa9 shows it)', async () => {
    const deps = apDeps({
      [COLLECTION]: { ...collection([]), icon: { type: 'Image', url: { type: 'Link', href: 'https://masto.example/media/icon.png', mediaType: 'image/png' } } },
    });
    expect(await new RemoteStarterPackReader(deps as never).read(COLLECTION)).toMatchObject({
      state: 'found',
      pack: { avatar: 'https://masto.example/media/icon.png' },
    });
  });
});

describe('plain text stays as written', () => {
  it('keeps angle brackets in a Bluesky pack\'s name and description', async () => {
    const deps = atDeps({
      fetchProvenRecord: async (did: string, collection: string) => ({
        status: 'found',
        rev: 'r',
        cid: 'c',
        record: collection === 'app.bsky.graph.starterpack'
          ? { name: '<Developers>', description: 'For people comparing x < y and y > z', list: LIST_URI }
          : { name: '<Developers>' },
      }),
    });
    expect(await new RemoteStarterPackReader(deps as never).read(PACK_URI)).toMatchObject({
      state: 'found',
      pack: { name: '<Developers>', description: 'For people comparing x < y and y > z' },
    });
  });
});

describe('collections by their page, and items by their address', () => {
  const PAGE = 'https://masto.example/@alice/collections/42';
  const ITEM = 'https://masto.example/items/1';
  const item = { id: ITEM, type: 'FeaturedItem', featuredObject: BOB, featureAuthorization: 'https://other.example/auth/1' };
  const auth = { 'https://other.example/auth/1': authorization('https://other.example/auth/1', BOB) };

  it('reads the collection again from the address its page names', async () => {
    const deps = apDeps({ [PAGE]: collection([item]), [COLLECTION]: collection([item]), ...auth });
    expect(await new RemoteStarterPackReader(deps as never).read(PAGE)).toMatchObject({ state: 'found', pack: { uri: COLLECTION, members: [{ id: BOB }] } });
  });

  it('does not let a page speak for a collection on another server', async () => {
    const fake = { ...collection([]), name: 'Not theirs' };
    const own = apDeps({ 'https://evil.example/x': fake, [COLLECTION]: collection([]) });
    expect(await new RemoteStarterPackReader(own as never).read('https://evil.example/x')).toMatchObject({ pack: { name: 'Rustaceans' } });
    const gone = apDeps({ 'https://evil.example/x': fake });
    expect(await new RemoteStarterPackReader(gone as never).read('https://evil.example/x')).toEqual({ state: 'absent' });
  });

  it('follows items given by address, on the same server only', async () => {
    const found = apDeps({ [COLLECTION]: collection([ITEM]), [ITEM]: item, ...auth });
    expect(await new RemoteStarterPackReader(found as never).read(COLLECTION)).toMatchObject({ pack: { members: [{ id: BOB }], complete: true } });
    const elsewhere = apDeps({ [COLLECTION]: collection(['https://else.example/items/1']) });
    expect(await new RemoteStarterPackReader(elsewhere as never).read(COLLECTION)).toMatchObject({ pack: { members: [], complete: false } });
    expect(elsewhere.apFetch).toHaveBeenCalledTimes(1);
  });
});

describe('people on the other network', () => {
  const NATIVE = 'did:plc:nativeaaaaaaaaaaaaaaaaaa';

  it('shows ATProto accounts a pack on another ActivityPods server names, by DID or bridged address, once', async () => {
    const deps = apDeps({
      [COLLECTION]: collection([
        // As packDocument (activity-pods, lib/starter-packs.mts) serves a Bluesky member.
        { id: 'https://pods.example/alice/data/starter-pack-items/1', type: 'FeaturedItem', featuredObject: MEMBER_A, published: '2026-12-02T00:00:00.000Z' },
        { type: 'FeaturedItem', featuredObject: `https://bsky.brid.gy/ap/${MEMBER_A}` },
        { type: 'FeaturedItem', featuredObject: `https://bsky.brid.gy/ap/${NATIVE}` },
        // Anyone else still needs their own server's word.
        { type: 'FeaturedItem', featuredObject: BOB },
        { type: 'FeaturedItem', featuredObject: 'did:key:z6Mk' },
      ]),
    });
    const originals = vi.fn(async () => new Map<string, string>());
    const result = await new RemoteStarterPackReader({ ...deps, originals } as never).read(COLLECTION);
    expect(result).toMatchObject({ state: 'found', pack: { members: [{ id: MEMBER_A, featuredAt: '2026-12-02T00:00:00.000Z' }, { id: NATIVE }] } });
    expect((result as { pack: { members: unknown[] } }).pack.members).toHaveLength(2);
  });

  it('shows the fediverse account of someone a Bluesky pack lists by their bridged copy', async () => {
    const originals = vi.fn(async () => new Map([[MEMBER_A, BOB]]));
    const isSubjectRefused = vi.fn(async () => false);
    const screen = { isDomainBlocked: vi.fn(async () => false), isSubjectRefused };
    const reader = new RemoteStarterPackReader({ ...atDeps(), originals, screen } as never);
    const result = await reader.read(PACK_URI) as { pack: { members: Array<{ id: string }>; memberCount: number } };
    expect(result.pack.members.map(({ id }) => id)).toEqual([BOB, MEMBER_B]);
    expect(result.pack.memberCount).toBe(2);
    // Remembered with the pack, and a block here on their own server leaves them out.
    isSubjectRefused.mockResolvedValue(true);
    const again = await reader.read(PACK_URI) as { pack: { members: Array<{ id: string }> } };
    expect(again.pack.members.map(({ id }) => id)).toEqual([MEMBER_B]);
    expect(originals).toHaveBeenCalledTimes(1);
  });
});
