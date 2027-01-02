/**
 * Bridged copies: each piece of content is indexed once, as its origin post,
 * with Bridgy Fed's copies on the other network kept as aliases of it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApSearchProjector } from '../projectors/ApSearchProjector.js';
import { AtSearchProjector } from '../projectors/AtSearchProjector.js';
import { PublicContentIndexWriter } from '../writer/PublicContentIndexWriter.js';
import { InMemoryOpenSearchClient } from '../writer/OpenSearchClient.js';
import { InMemorySearchDocAliasCache } from '../writer/SearchDocAliasCache.js';
import { DefaultSearchDedupService } from '../aliases/SearchDedupService.js';
import { detectBridgedCopy, type BridgedCopyClaim, type BridgedOriginLocator } from '../aliases/BridgedCopy.js';
import { HttpBridgedOriginLocator } from '../aliases/BridgedOriginLocator.js';
import { BridgedOriginPuller } from '../aliases/BridgedOriginPull.js';
import { InMemoryBridgedCopyStore } from '../aliases/BridgedCopyStore.js';
import type { IdentityAliasResolver, ResolvedIdentity } from '../identity/IdentityAliasResolver.js';
import type { EventPublisher } from '../../core-domain/events/CoreIdentityEvents.js';
import type { SearchPublicDeleteV1, SearchPublicUpsertV1 } from '../events/SearchEvents.js';

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
// Erin posts on Bluesky; Bridgy shows her post on the fediverse.
const ERIN_DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const ERIN_POST = `at://${ERIN_DID}/app.bsky.feed.post/3kerin1`;
const ERIN_COPY = `https://bsky.brid.gy/convert/ap/${ERIN_POST}`;
const ERIN_BRIDGED_ACTOR = `https://bsky.brid.gy/ap/${ERIN_DID}`;
// Dave posts on mstdn.social; Bridgy shows his post on Bluesky.
const DAVE = 'https://mstdn.social/users/dave';
const DAVE_POST = 'https://mstdn.social/users/dave/statuses/1';
const DAVE_POST_URL = 'https://mstdn.social/@dave/1';
const DAVE_BRIDGED_DID = 'did:plc:bridgeddavebridgeddavebr';
const DAVE_COPY = `at://${DAVE_BRIDGED_DID}/app.bsky.feed.post/3kdave1`;

class Resolver implements IdentityAliasResolver {
  async resolveByCanonicalId(canonicalId: string): Promise<ResolvedIdentity> {
    return { canonicalId };
  }
  async resolveByApUri(apUri: string): Promise<ResolvedIdentity> {
    return { apUri };
  }
  async resolveByAtDid(did: string): Promise<ResolvedIdentity> {
    return { atDid: did, ...(did === DAVE_BRIDGED_DID ? { atHandle: 'dave.mstdn.social.ap.brid.gy' } : {}) };
  }
}

class Direct implements EventPublisher {
  constructor(private readonly writer: PublicContentIndexWriter) {}
  async publish(topic: string, event: any): Promise<void> {
    if (topic === 'search.public.upsert.v1') await this.writer.onUpsert(event as SearchPublicUpsertV1);
    if (topic === 'search.public.delete.v1') await this.writer.onDelete(event as SearchPublicDeleteV1);
  }
  async publishBatch(events: any[]): Promise<void> {
    for (const { topic, event } of events) await this.publish(topic, event);
  }
}

function apCreate(object: Record<string, unknown>, actor: string) {
  return {
    origin: 'remote',
    activity: { id: `${object['id']}/activity`, type: 'Create', actor: { id: actor, indexable: true }, object, to: [PUBLIC] },
  };
}

function atCreate(did: string, uri: string, record: Record<string, unknown>) {
  return {
    did,
    canonicalAccountId: '',
    rev: '',
    commitCid: '',
    prevCommitCid: null,
    repoVersion: 3 as const,
    ops: [{ action: 'create' as const, collection: 'app.bsky.feed.post', rkey: uri.split('/').pop()!, uri, cid: 'bafycid', record }],
    emittedAt: '2026-12-12T18:00:00.000Z',
  };
}

const erinCopy = (content = '<p>hello from bluesky</p>') =>
  apCreate(
    { id: ERIN_COPY, type: 'Note', attributedTo: ERIN_BRIDGED_ACTOR, content, to: [PUBLIC], published: '2026-12-12T18:00:00Z' },
    ERIN_BRIDGED_ACTOR,
  );
const erinOriginal = (text = 'hello from bluesky') =>
  atCreate(ERIN_DID, ERIN_POST, { $type: 'app.bsky.feed.post', text, createdAt: '2026-12-12T18:00:00Z' });

describe('detecting a bridged copy', () => {
  const upsert = (ap: { objectUri: string }, apUri: string): SearchPublicUpsertV1 => ({
    upsertKind: 'full',
    stableDocId: `ap:${ap.objectUri}`,
    protocolSource: 'ap',
    sourceKind: 'remote',
    ap,
    author: { apUri },
    content: { text: 'x', createdAt: '2026-12-12T18:00:00Z' },
    indexedAt: '2026-12-12T18:00:00Z',
  });

  it('reads the original at-uri out of a Bridgy copy of a Bluesky post', () => {
    expect(detectBridgedCopy(upsert({ objectUri: ERIN_COPY }, ERIN_BRIDGED_ACTOR))).toMatchObject({
      copy: { protocol: 'ap', uri: ERIN_COPY },
      original: { protocol: 'at', uri: ERIN_POST, did: ERIN_DID },
      verified: true,
    });
    const encoded = `https://bsky.brid.gy/convert/ap/${encodeURIComponent(ERIN_POST)}`;
    expect(detectBridgedCopy(upsert({ objectUri: encoded }, ERIN_BRIDGED_ACTOR))?.original).toMatchObject({ uri: ERIN_POST });
  });

  it('takes no claim from any other host, author or record type', () => {
    // A look-alike on another server proves nothing: anyone can choose that path.
    expect(detectBridgedCopy(upsert({ objectUri: `https://evil.example/convert/ap/${ERIN_POST}` }, ERIN_BRIDGED_ACTOR))).toBeNull();
    // The copy's author must be Bridgy's actor for the same DID.
    expect(detectBridgedCopy(upsert({ objectUri: ERIN_COPY }, 'https://bsky.brid.gy/ap/did:plc:zzzzzzzzzzzzzzzzzzzzzzzz'))).toBeNull();
    expect(detectBridgedCopy(upsert({ objectUri: ERIN_COPY }, 'https://evil.example/ap/' + ERIN_DID))).toBeNull();
    const like = `https://bsky.brid.gy/convert/ap/at://${ERIN_DID}/app.bsky.feed.like/3k`;
    expect(detectBridgedCopy(upsert({ objectUri: like }, ERIN_BRIDGED_ACTOR))).toBeNull();
    expect(detectBridgedCopy({ ...upsert({ objectUri: ERIN_COPY }, ERIN_BRIDGED_ACTOR), sourceKind: 'local' })).toBeNull();
  });
});

describe('indexing bridged copies', () => {
  let store: InMemoryOpenSearchClient;
  let aliases: InMemorySearchDocAliasCache;
  let ap: ApSearchProjector;
  let at: AtSearchProjector;
  let standIns: Array<{ claim: BridgedCopyClaim; docId: string }>;
  let copyStore: InMemoryBridgedCopyStore;
  let copyEdits: Array<{ claim: BridgedCopyClaim; docId: string }>;

  function build(locator?: BridgedOriginLocator) {
    store = new InMemoryOpenSearchClient();
    aliases = new InMemorySearchDocAliasCache();
    standIns = [];
    copyEdits = [];
    copyStore = new InMemoryBridgedCopyStore();
    const writer = new PublicContentIndexWriter(store, aliases, new DefaultSearchDedupService(aliases), {
      copyStore,
      ...(locator ? { locator } : {}),
      onStandIn: (claim, docId) => standIns.push({ claim, docId }),
      onCopyEdited: (claim, docId) => copyEdits.push({ claim, docId }),
    });
    ap = new ApSearchProjector(new Resolver(), new Direct(writer));
    at = new AtSearchProjector(new Resolver(), new Direct(writer));
    return writer;
  }

  beforeEach(() => {
    build();
  });

  it('keeps the plain letters of a styled text beside it, for search, and drops them when an edit needs none', async () => {
    const styled = '𝗕𝗿𝗲𝗮𝗸𝗶𝗻𝗴 ｎｅｗｓ';
    await at.onAtCommitEvent(erinOriginal(styled), 'remote');
    const [doc] = store.getAll();
    expect(doc).toMatchObject({ text: styled, searchText: 'Breaking news' });
    await at.onAtCommitEvent({ ...erinOriginal('plain now'), ops: [{ ...erinOriginal('plain now').ops[0]!, action: 'update' as const }] } as any, 'remote');
    expect((store.getAll())[0]).toMatchObject({ text: 'plain now', searchText: null });
  });

  it('folds a copy that arrives after its original into the original, which keeps its own text', async () => {
    await at.onAtCommitEvent(erinOriginal('native text'), 'remote');
    await ap.onApFirehoseEvent(erinCopy('<p>copy text</p>'));

    const docs = store.getAll();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      stableDocId: `at:${ERIN_POST}`,
      text: 'native text',
      protocolPresence: ['at'],
      bridge: { copies: [{ protocol: 'ap', uri: ERIN_COPY }] },
    });
    expect(await aliases.getByApUri(ERIN_COPY)).toBe(`at:${ERIN_POST}`);
  });

  it('lets a copy that arrives first stand in, asks for the original, and gives way to it', async () => {
    await ap.onApFirehoseEvent(erinCopy('<p>copy text</p>'));
    let docs = store.getAll();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      stableDocId: `at:${ERIN_POST}`,
      at: { uri: ERIN_POST, did: ERIN_DID },
      author: { did: ERIN_DID },
      bridge: { standIn: true, copies: [{ protocol: 'ap', uri: ERIN_COPY }] },
    });
    expect(docs[0]?.ap).toBeUndefined();
    expect(standIns).toEqual([{ claim: expect.objectContaining({ original: expect.objectContaining({ uri: ERIN_POST }) }), docId: `at:${ERIN_POST}` }]);

    // The same copy again asks for nothing new.
    await ap.onApFirehoseEvent(erinCopy('<p>copy text</p>'));
    expect(standIns).toHaveLength(1);

    await at.onAtCommitEvent(erinOriginal('native text'), 'remote');
    docs = store.getAll();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      text: 'native text',
      bridge: { standIn: false, copies: [{ protocol: 'ap', uri: ERIN_COPY }] },
    });
  });

  it('removes only the copy when the copy is deleted, and drops a stand-in whose only copy is gone', async () => {
    let writer = build();
    await at.onAtCommitEvent(erinOriginal(), 'remote');
    await ap.onApFirehoseEvent(erinCopy());
    await writer.onDelete({ stableDocId: `ap:${ERIN_COPY}`, reason: 'ap_tombstone', deleteMode: 'soft', deletedAt: 'x' });
    let doc = store.getAll()[0]!;
    expect(doc.isDeleted).toBe(false);
    expect(doc.bridge?.copies).toEqual([]);

    writer = build();
    await ap.onApFirehoseEvent(erinCopy());
    await writer.onDelete({ stableDocId: `ap:${ERIN_COPY}`, reason: 'ap_tombstone', deleteMode: 'soft', deletedAt: 'x' });
    doc = store.getAll()[0]!;
    expect(doc.isDeleted).toBe(true);
  });

  it('keeps a deleted original\'s copy ids, so a later copy delete leaves its tombstone', async () => {
    const writer = build();
    await at.onAtCommitEvent(erinOriginal('native text'), 'remote');
    await ap.onApFirehoseEvent(erinCopy());
    await writer.onDelete({ stableDocId: `at:${ERIN_POST}`, reason: 'at_delete', deleteMode: 'soft', deletedAt: 'x' });
    let [doc] = store.getAll();
    expect(doc).toMatchObject({ isDeleted: true, text: '', bridge: { copies: [{ protocol: 'ap', uri: ERIN_COPY }] } });

    await writer.onDelete({ stableDocId: `ap:${ERIN_COPY}`, reason: 'search_consent_revoked', deleteMode: 'hard', deletedAt: 'y' });
    [doc] = store.getAll();
    expect(doc).toMatchObject({ stableDocId: `at:${ERIN_POST}`, isDeleted: true });

    // A late replay of the original stays deleted.
    await at.onAtCommitEvent(erinOriginal('native text'), 'remote');
    [doc] = store.getAll();
    expect(doc).toMatchObject({ isDeleted: true, text: '' });
  });

  it('a repeated delete of a copy leaves the original alone', async () => {
    for (const deleteMode of ['soft', 'hard'] as const) {
      const writer = build();
      await at.onAtCommitEvent(erinOriginal('native text'), 'remote');
      await ap.onApFirehoseEvent(erinCopy());
      const del = { stableDocId: `ap:${ERIN_COPY}`, reason: 'ap_tombstone' as const, deleteMode, deletedAt: 'x' };
      await writer.onDelete(del);
      await writer.onDelete(del);
      const docs = store.getAll();
      expect(docs).toHaveLength(1);
      expect(docs[0]).toMatchObject({ stableDocId: `at:${ERIN_POST}`, text: 'native text', isDeleted: false });
    }
  });

  it('drops the stand-in an untraced copy left once a later delivery traces it', async () => {
    let traced = false;
    build({ locate: async () => (traced ? { docId: `ap:${DAVE_POST}` } : null) });
    const copy = () =>
      at.onAtCommitEvent(
        atCreate(DAVE_BRIDGED_DID, DAVE_COPY, { $type: 'app.bsky.feed.post', text: 'copy', createdAt: '2026-12-12T18:00:00Z', bridgyOriginalUrl: DAVE_POST_URL }),
        'remote',
      );
    await copy();
    expect(store.getAll().map((d) => d.stableDocId)).toEqual([`at:${DAVE_COPY}`]);

    await ap.onApFirehoseEvent(apCreate({ id: DAVE_POST, type: 'Note', attributedTo: DAVE, content: '<p>native</p>', to: [PUBLIC] }, DAVE));
    traced = true;
    await copy();
    const docs = store.getAll();
    expect(docs.map((d) => d.stableDocId)).toEqual([`ap:${DAVE_POST}`]);
    expect(docs[0]).toMatchObject({ text: 'native', bridge: { copies: [{ protocol: 'at', uri: DAVE_COPY }] } });
    expect(await aliases.getByAtUri(DAVE_COPY)).toBe(`ap:${DAVE_POST}`);
  });

  it('a batch with a new copy and then its original ends with the original, not the stand-in', async () => {
    const writer = build();
    const copyUpsert: SearchPublicUpsertV1 = {
      upsertKind: 'full',
      stableDocId: `ap:${ERIN_COPY}`,
      protocolSource: 'ap',
      sourceKind: 'remote',
      ap: { objectUri: ERIN_COPY },
      author: { apUri: ERIN_BRIDGED_ACTOR },
      content: { text: 'copy text', createdAt: '2026-12-12T18:00:00Z' },
      indexedAt: '2026-12-12T18:00:00Z',
    };
    const original: SearchPublicUpsertV1 = {
      upsertKind: 'full',
      stableDocId: `at:${ERIN_POST}`,
      protocolSource: 'at',
      sourceKind: 'remote',
      at: { uri: ERIN_POST, did: ERIN_DID, cid: 'bafycid' },
      author: { did: ERIN_DID },
      content: { text: 'native text', createdAt: '2026-12-12T18:00:00Z' },
      indexedAt: '2026-12-12T18:00:01Z',
    };
    await writer.onUpsertBatch([copyUpsert, original]);
    const docs = store.getAll();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ text: 'native text', bridge: { standIn: false } });
  });

  it('indexes a look-alike on another server as an ordinary post', async () => {
    const fake = `https://evil.example/convert/ap/${ERIN_POST}`;
    await at.onAtCommitEvent(erinOriginal('native text'), 'remote');
    await ap.onApFirehoseEvent(
      apCreate({ id: fake, type: 'Note', attributedTo: 'https://evil.example/users/m', content: 'spoof', to: [PUBLIC] }, 'https://evil.example/users/m'),
    );
    const docs = store.getAll();
    expect(docs).toHaveLength(2);
    expect(docs.find((d) => d.stableDocId === `at:${ERIN_POST}`)?.bridge).toBeUndefined();
  });

  it('folds an ATProto copy of a fediverse post into the original once the locator traces it', async () => {
    const locator = { locate: vi.fn(async () => ({ docId: `ap:${DAVE_POST}` })) };
    build(locator);
    await ap.onApFirehoseEvent(apCreate({ id: DAVE_POST, type: 'Note', attributedTo: DAVE, content: '<p>native</p>', to: [PUBLIC] }, DAVE));
    await at.onAtCommitEvent(
      atCreate(DAVE_BRIDGED_DID, DAVE_COPY, { $type: 'app.bsky.feed.post', text: 'copy', createdAt: '2026-12-12T18:00:00Z', bridgyOriginalUrl: DAVE_POST_URL }),
      'remote',
    );
    expect(locator.locate).toHaveBeenCalledWith(expect.objectContaining({ original: { protocol: 'ap', url: DAVE_POST_URL } }));
    const docs = store.getAll();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ text: 'native', bridge: { copies: [{ protocol: 'at', uri: DAVE_COPY }] } });
    expect(await aliases.getByAtUri(DAVE_COPY)).toBe(`ap:${DAVE_POST}`);
  });

  it('asks for the original again when its ATProto copy comes back edited, and only then', async () => {
    build({ locate: async () => ({ docId: `ap:${DAVE_POST}` }) });
    await ap.onApFirehoseEvent(apCreate({ id: DAVE_POST, type: 'Note', attributedTo: DAVE, content: '<p>native</p>', to: [PUBLIC] }, DAVE));
    const copy = (cid: string) => {
      const commit = atCreate(DAVE_BRIDGED_DID, DAVE_COPY, { $type: 'app.bsky.feed.post', text: 'copy', createdAt: '2026-12-12T18:00:00Z', bridgyOriginalUrl: DAVE_POST_URL });
      commit.ops[0] = { ...commit.ops[0]!, cid };
      return commit;
    };
    await at.onAtCommitEvent(copy('bafycid'), 'remote');
    expect(copyEdits).toEqual([]);
    // The same copy again is not an edit.
    await at.onAtCommitEvent(copy('bafycid'), 'remote');
    expect(copyEdits).toEqual([]);
    // A new CID means the original was edited and the bridge passed it on.
    await at.onAtCommitEvent(copy('bafyedited'), 'remote');
    expect(copyEdits).toEqual([{ claim: expect.objectContaining({ copy: expect.objectContaining({ uri: DAVE_COPY }) }), docId: `ap:${DAVE_POST}` }]);
  });

  it('records each copy, with its CID, for interactions sent to the other network', async () => {
    build({ locate: async () => ({ docId: `ap:${DAVE_POST}` }) });
    await ap.onApFirehoseEvent(erinCopy());
    expect(await copyStore.getCopy({ protocol: 'at', id: ERIN_POST })).toEqual({ protocol: 'ap', uri: ERIN_COPY });
    expect(await copyStore.isAccountMarkedBridged({ protocol: 'at', id: ERIN_DID })).toBe(true);

    await at.onAtCommitEvent(
      atCreate(DAVE_BRIDGED_DID, DAVE_COPY, { $type: 'app.bsky.feed.post', text: 'copy', createdAt: '2026-12-12T18:00:00Z', bridgyOriginalUrl: DAVE_POST_URL }),
      'remote',
    );
    expect(await copyStore.getCopy({ protocol: 'ap', id: DAVE_POST })).toEqual({ protocol: 'at', uri: DAVE_COPY, cid: 'bafycid' });
  });

  it('keeps an untraced ATProto copy under its own id, marked as a bridged stand-in', async () => {
    build({ locate: async () => null });
    await at.onAtCommitEvent(
      atCreate(DAVE_BRIDGED_DID, DAVE_COPY, { $type: 'app.bsky.feed.post', text: 'copy', createdAt: '2026-12-12T18:00:00Z', bridgyOriginalUrl: DAVE_POST_URL }),
      'remote',
    );
    expect(store.getAll()[0]).toMatchObject({
      stableDocId: `at:${DAVE_COPY}`,
      bridge: { standIn: true, originalUrl: DAVE_POST_URL },
    });
  });

  it('sends a batch holding a copy down the ordered path', async () => {
    const writer = build();
    await at.onAtCommitEvent(erinOriginal('native text'), 'remote');
    const copyUpsert: SearchPublicUpsertV1 = {
      upsertKind: 'full',
      stableDocId: `ap:${ERIN_COPY}`,
      protocolSource: 'ap',
      sourceKind: 'remote',
      ap: { objectUri: ERIN_COPY },
      author: { apUri: ERIN_BRIDGED_ACTOR },
      content: { text: 'copy', createdAt: '2026-12-12T18:00:00Z' },
      indexedAt: '2026-12-12T18:00:00Z',
    };
    const other: SearchPublicUpsertV1 = { ...copyUpsert, stableDocId: 'ap:https://x.example/n/1', ap: { objectUri: 'https://x.example/n/1' }, author: { apUri: 'https://x.example/u/a' } };
    await writer.onUpsertBatch([copyUpsert, other]);
    expect(store.getAll()).toHaveLength(2);
    expect(store.getAll().find((d) => d.stableDocId === `at:${ERIN_POST}`)?.text).toBe('native text');
  });
});

describe('counts of a bridged post: the origin plus what each copy collected', () => {
  const daveOriginal = (engagement: { likeCount?: number; repostCount?: number; replyCount?: number }): SearchPublicUpsertV1 => ({
    upsertKind: 'full',
    stableDocId: `ap:${DAVE_POST}`,
    protocolSource: 'ap',
    sourceKind: 'remote',
    ap: { objectUri: DAVE_POST },
    author: { apUri: DAVE },
    content: { text: 'native', createdAt: '2026-12-12T18:00:00Z' },
    engagement,
    indexedAt: '2026-12-12T18:00:00Z',
  });
  const daveCopy = (engagement: { likeCount?: number; repostCount?: number; replyCount?: number }) => ({
    commit: atCreate(DAVE_BRIDGED_DID, DAVE_COPY, {
      $type: 'app.bsky.feed.post',
      text: 'copy',
      createdAt: '2026-12-12T18:00:00Z',
      bridgyOriginalUrl: DAVE_POST_URL,
    }),
    engagement,
  });

  function setup() {
    const store = new InMemoryOpenSearchClient();
    const aliases = new InMemorySearchDocAliasCache();
    const writer = new PublicContentIndexWriter(store, aliases, new DefaultSearchDedupService(aliases), {
      locator: { locate: async () => ({ docId: `ap:${DAVE_POST}` }) },
    });
    const at = new AtSearchProjector(new Resolver(), new Direct(writer));
    const deliverCopy = (engagement: Parameters<typeof daveCopy>[0]) => {
      const { commit } = daveCopy(engagement);
      return at.onAtCommitEvent(commit, 'remote', { engagement });
    };
    const doc = () => store.getAll().find((d) => d.stableDocId === `ap:${DAVE_POST}`)!;
    return { store, writer, deliverCopy, doc };
  }

  it('adds the likes and reposts the copy collected to the origin\'s, and keeps the origin\'s replies', async () => {
    const { writer, deliverCopy, doc } = setup();
    await writer.onUpsert(daveOriginal({ likeCount: 5, repostCount: 1, replyCount: 2 }));
    await deliverCopy({ likeCount: 3, repostCount: 2, replyCount: 7 });
    expect(doc().engagement).toEqual({ likeCount: 8, repostCount: 3, replyCount: 2 });
    expect(doc().bridge?.originEngagement).toEqual({ likeCount: 5, repostCount: 1, replyCount: 2 });

    // The origin's newer counts and the copy's newer counts each replace their own part.
    await writer.onUpsert(daveOriginal({ likeCount: 6, repostCount: 1, replyCount: 2 }));
    expect(doc().engagement).toEqual({ likeCount: 9, repostCount: 3, replyCount: 2 });
    await deliverCopy({ likeCount: 4, repostCount: 2 });
    expect(doc().engagement).toEqual({ likeCount: 10, repostCount: 3, replyCount: 2 });
    // The same copy again adds nothing twice.
    await deliverCopy({ likeCount: 4, repostCount: 2 });
    expect(doc().engagement).toEqual({ likeCount: 10, repostCount: 3, replyCount: 2 });

    // The copy deleted: back to the origin's own counts.
    await writer.onDelete({ stableDocId: `at:${DAVE_COPY}`, reason: 'at_delete', deleteMode: 'soft', deletedAt: 'x' });
    expect(doc().engagement).toEqual({ likeCount: 6, repostCount: 1, replyCount: 2 });
  });

  it('keeps an engagement delta through the next delivery that states no counts', async () => {
    const { writer, deliverCopy, doc } = setup();
    await writer.onUpsert(daveOriginal({ likeCount: 5, repostCount: 1, replyCount: 2 }));
    await deliverCopy({ likeCount: 3, repostCount: 2 });
    await writer.onPartialUpdate({
      stableDocId: `ap:${DAVE_POST}`,
      updateKind: 'engagement_delta',
      deltas: { likeCount: 1 },
      indexedAt: '2026-12-12T18:01:00Z',
    });
    expect(doc().engagement).toMatchObject({ likeCount: 9 });
    const { engagement: _none, ...countFree } = daveOriginal({});
    await writer.onUpsert(countFree);
    expect(doc().engagement).toEqual({ likeCount: 9, repostCount: 3, replyCount: 2 });
  });

  it('a copy that stands in shows its own counts, and the origin adds its own when it arrives', async () => {
    const { writer, deliverCopy, doc } = setup();
    await deliverCopy({ likeCount: 3, repostCount: 2, replyCount: 7 });
    expect(doc()).toMatchObject({ bridge: { standIn: true }, engagement: { likeCount: 3, repostCount: 2, replyCount: 7 } });

    await writer.onUpsert(daveOriginal({ likeCount: 5, repostCount: 1, replyCount: 2 }));
    expect(doc()).toMatchObject({ text: 'native', bridge: { standIn: false } });
    expect(doc().engagement).toEqual({ likeCount: 8, repostCount: 3, replyCount: 2 });
  });

  it('leaves the counts of a post without copies as the origin states them', async () => {
    const { writer, doc } = setup();
    await writer.onUpsert(daveOriginal({ likeCount: 5, repostCount: 1, replyCount: 2 }));
    await writer.onUpsert(daveOriginal({ likeCount: 7 }));
    expect(doc().engagement).toEqual({ likeCount: 7, repostCount: 1, replyCount: 2 });
    expect(doc().bridge).toBeUndefined();
  });
});

describe('tracing an ATProto copy to its fediverse original', () => {
  const claim = {
    bridge: 'bridgy' as const,
    copy: { protocol: 'at' as const, uri: DAVE_COPY, did: DAVE_BRIDGED_DID },
    original: { protocol: 'ap' as const, url: DAVE_POST_URL },
    verified: false as const,
  };
  const identity = (overrides: Record<string, unknown> = {}) => ({
    didDocument: { id: DAVE_BRIDGED_DID, alsoKnownAs: ['at://dave.mstdn.social.ap.brid.gy', DAVE] },
    handle: 'dave.mstdn.social.ap.brid.gy',
    pdsEndpoint: 'https://atproto.brid.gy',
    ...overrides,
  });
  const original = { id: DAVE_POST, type: 'Note', attributedTo: DAVE };

  it('accepts a copy on the bridge PDS, with a bridge handle, linked to the author', async () => {
    const fetch = vi.fn(async () => original);
    const locator = new HttpBridgedOriginLocator({ resolveDidDocument: async () => identity(), fetchActivityPubObject: fetch });
    await expect(locator.locate(claim)).resolves.toEqual({ docId: `ap:${DAVE_POST}` });
    // Cached: a second post by the same account costs nothing.
    await locator.locate(claim);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses a copy on another PDS, with another handle, without the link, or by another author', async () => {
    const cases = [
      { identity: identity({ pdsEndpoint: 'https://pds.evil.example' }), object: original },
      { identity: identity({ handle: 'mallory.bsky.social' }), object: original },
      { identity: identity({ didDocument: { id: DAVE_BRIDGED_DID, alsoKnownAs: ['at://dave.mstdn.social.ap.brid.gy'] } }), object: original },
      { identity: identity(), object: { ...original, attributedTo: 'https://mstdn.social/users/someone-else' } },
      { identity: identity(), object: { ...original, id: 'https://evil.example/notes/1' } },
    ];
    for (const c of cases) {
      const locator = new HttpBridgedOriginLocator({
        resolveDidDocument: async () => c.identity as any,
        fetchActivityPubObject: async () => c.object,
      });
      await expect(locator.locate(claim)).resolves.toBeNull();
    }
  });
});

describe('pulling the original of a copy that came first', () => {
  it('reads a Bluesky original from its PDS and checks it is the post asked for', async () => {
    const projectAtPost = vi.fn(async () => undefined);
    const getJson = vi.fn(async (url: string): Promise<Record<string, unknown> | null> => {
      expect(url).toBe(`https://pds.example/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(ERIN_DID)}&collection=app.bsky.feed.post&rkey=3kerin1`);
      return { uri: ERIN_POST, cid: 'bafy', value: { $type: 'app.bsky.feed.post', text: 'native' } };
    });
    const puller = new BridgedOriginPuller({
      resolvePds: async () => 'https://pds.example',
      getJson,
      fetchActivityPubObject: async () => null,
      projectAtPost,
      projectApOriginRead: vi.fn(),
    });
    const claim = { bridge: 'bridgy', copy: { protocol: 'ap', uri: ERIN_COPY }, original: { protocol: 'at', uri: ERIN_POST, did: ERIN_DID }, verified: true } as const;
    expect(puller.request(claim, `at:${ERIN_POST}`)).toBe(true);
    expect(puller.request(claim, `at:${ERIN_POST}`)).toBe(false);
    await puller.idle();
    expect(projectAtPost).toHaveBeenCalledWith({
      did: ERIN_DID, uri: ERIN_POST, rkey: '3kerin1', cid: 'bafy', record: { $type: 'app.bsky.feed.post', text: 'native' },
    });

    projectAtPost.mockClear();
    getJson.mockImplementationOnce(async () => ({ uri: `at://${ERIN_DID}/app.bsky.feed.post/other`, value: { $type: 'app.bsky.feed.post' } }));
    puller.request(claim, `at:${ERIN_POST}`);
    await puller.idle();
    expect(projectAtPost).not.toHaveBeenCalled();
  });

  it('reads a fediverse original from its own server as an origin read', async () => {
    const projectApOriginRead = vi.fn(async () => undefined);
    const puller = new BridgedOriginPuller({
      resolvePds: async () => null,
      getJson: async () => null,
      fetchActivityPubObject: async () => ({ id: DAVE_POST, attributedTo: DAVE, type: 'Note' }),
      projectAtPost: vi.fn(),
      projectApOriginRead,
    });
    const claim = { bridge: 'bridgy', copy: { protocol: 'at', uri: DAVE_COPY, did: DAVE_BRIDGED_DID }, original: { protocol: 'ap', url: DAVE_POST_URL }, verified: false } as const;
    puller.request(claim, `ap:${DAVE_POST}`);
    await puller.idle();
    expect(projectApOriginRead).toHaveBeenCalledWith({ object: expect.objectContaining({ id: DAVE_POST }), objectId: DAVE_POST, authorUri: DAVE });
  });
});
