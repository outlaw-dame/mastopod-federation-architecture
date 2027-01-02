import { Client as OpenSearchNativeClient } from '@opensearch-project/opensearch';
import { randomBytes } from 'node:crypto';
import { DefaultPublicSearchService } from '../src/search/queries/PublicSearchService.js';
import { DefaultFeedCandidateService } from '../src/search/queries/FeedCandidateService.js';
import { PeopleSearch } from '../src/discovery/PeopleSearch.js';
import { PopularPosts } from '../src/discovery/PopularPosts.js';
import { Trending } from '../src/discovery/Trending.js';
import { HybridQueryBuilder } from '../src/search/queries/HybridQueryBuilder.js';
import {
  OpenSearchBootstrapService,
  type OpenSearchBootstrapConfig,
} from '../src/search/service/OpenSearchBootstrapService.js';
import { PublicContentMapping } from '../src/search/mappings/PublicContentMapping.js';
import {
  DefaultOpenSearchAuthorClient,
  DefaultOpenSearchClient,
} from '../src/search/writer/OpenSearchClient.js';
import { PublicContentIndexWriter } from '../src/search/writer/PublicContentIndexWriter.js';
import { InMemorySearchDocAliasCache } from '../src/search/writer/SearchDocAliasCache.js';
import { DefaultSearchDedupService } from '../src/search/aliases/SearchDedupService.js';

const url = process.env['OPENSEARCH_URL'] ?? 'http://127.0.0.1:19200';
const native = new OpenSearchNativeClient({ node: url });

const bootstrapConfig: OpenSearchBootstrapConfig = {
  opensearchUrl: url,
  opensearchSslVerify: false,
  maxRetries: 10,
  baseRetryDelayMs: 250,
  maxRetryDelayMs: 2_000,
  bootstrapTimeoutMs: 60_000,
  freshIndexCodec: process.env['OPENSEARCH_FRESH_INDEX_CODEC'] === 'zstd' ? 'zstd' : 'default',
};

const bootstrap = new OpenSearchBootstrapService(bootstrapConfig);
const contentStore = new DefaultOpenSearchClient(native);
const authorStore = new DefaultOpenSearchAuthorClient(native);
const aliasCache = new InMemorySearchDocAliasCache();
const contentWriter = new PublicContentIndexWriter(
  contentStore,
  aliasCache,
  new DefaultSearchDedupService(aliasCache),
);

try {
  const info = await native.info();
  const version = String(info.body?.version?.number ?? '');
  assert(version === '3.10.1', `expected OpenSearch 3.10.1, got ${version}`);

  await bootstrap.bootstrap();
  await assertFreshLexicalMapping();
  if (bootstrapConfig.freshIndexCodec === 'zstd') {
    for (const index of ['public-content-v1', 'public-author-v1']) {
      const settings = await native.indices.getSettings({ index, flat_settings: true });
      const actual = settings.body?.[index]?.settings as Record<string, unknown> | undefined;
      assert(actual?.['index.codec'] === 'zstd', 'fresh index codec must be zstd');
      assert(String(actual?.['index.codec.compression_level']) === '1', 'fresh index compression level must be 1');
    }
  }
  await exerciseRepositoryWriterAndClients();
  await exerciseLexicalSearchBoundary();
  await exerciseLifecycleDeletionReceipt();
  await exerciseHashtagOnlyPosts();
  await exerciseRemovalOrder();
  await exerciseDiscovery();
  await assertLegacyPipelineMigration();

  console.log(JSON.stringify({
    openSearchVersion: version,
    realContentWriter: 'passed',
    lexicalQuery: 'passed',
    lexicalBoundaryWithFixtureEligibility: 'passed',
    lifecycleDeletionReceipt: 'passed',
    contentCrud: 'passed',
    authorCrud: 'passed',
    discoveryQueries: 'passed',
    scriptedUpdate: 'passed',
    vectorFieldsPresent: false,
    freshDefaultPipelinePresent: false,
    legacyDefaultPipelineCleared: true,
  }, null, 2));
} finally {
  await bootstrap.close().catch(() => undefined);
  await native.close().catch(() => undefined);
}

async function assertFreshLexicalMapping(): Promise<void> {
  const mappingResponse = await native.indices.getMapping({ index: 'public-content-v1' });
  const contentMapping = mappingResponse.body?.['public-content-v1']?.mappings as any;
  assert(contentMapping, 'public-content-v1 mapping missing');
  assert(contentMapping.properties?.embedding === undefined, 'active mapping must not contain embedding');
  assert(contentMapping.properties?.embeddingStatus === undefined, 'active mapping must not contain embeddingStatus');
  assert(contentMapping.properties?.embeddingUpdatedAt === undefined, 'active mapping must not contain embeddingUpdatedAt');

  const settingsResponse = await native.indices.getSettings({ index: 'public-content-v1' });
  const indexSettings = settingsResponse.body?.['public-content-v1']?.settings?.index as Record<string, unknown> | undefined;
  assert(indexSettings, 'public-content-v1 settings missing');
  assert(indexSettings['knn'] !== 'true', 'active index must not enable k-NN');
  assert(indexSettings['default_pipeline'] === undefined, 'fresh active index must not require an ingest pipeline');
}

async function exerciseRepositoryWriterAndClients(): Promise<void> {
  const now = new Date().toISOString();

  // Use the real writer rather than a hand-built store upsert. This is the
  // contract that caught the OS3 review regression where embeddingStatus was
  // still projected into the new strict lexical-only mapping.
  await contentWriter.onUpsert({
    upsertKind: 'full',
    stableDocId: 'os3-doc-1',
    // Match the test's expected stable ID while still exercising the writer's
    // canonical-ID preference in DefaultSearchDedupService.
    canonicalContentId: 'os3-doc-1',
    protocolSource: 'ap',
    sourceKind: 'remote',
    ap: { objectUri: 'https://example.test/posts/os3-doc-1' },
    author: {
      canonicalId: 'os3-author-1',
      apUri: 'https://example.test/users/os3-author-1',
    },
    content: {
      text: 'OS3 lexical compatibility sentinel kiwi-orbit',
      createdAt: now,
      langs: ['en'],
      tags: ['os3'],
    },
    media: { hasMedia: false, mediaCount: 0 },
    indexedAt: now,
  });

  await authorStore.upsert('os3-author-1', {
    stableAuthorId: 'os3-author-1',
    canonicalAccountId: 'os3-author-1',
    apUri: 'https://example.test/users/os3-author-1',
    handle: 'os3-author@example.test',
    displayName: 'OS3 Search Author',
    summaryText: 'OpenSearch 3.10.1 smoke fixture',
    labels: [],
    langs: ['en'],
    searchConsentPublic: true,
    searchConsentExplicit: true,
    searchConsentSource: 'fixture',
    protocolPresence: ['activitypub'],
    sourceKind: 'remote',
    updatedAt: now,
  } as any);

  await native.indices.refresh({ index: 'public-content-v1,public-author-v1' });

  const stored = await contentStore.get('os3-doc-1');
  assert(stored?.text?.includes('kiwi-orbit'), 'content writer failed round-trip');
  assert((stored as any).embeddingStatus === undefined, 'real writer reintroduced embeddingStatus');
  assert((stored as any).embedding === undefined, 'real writer reintroduced embedding');

  const author = await authorStore.get('os3-author-1');
  assert(author?.displayName === 'OS3 Search Author', 'author wrapper failed round-trip');

  const lexical = await native.search({
    index: 'public-content-v1',
    body: {
      size: 5,
      query: {
        bool: {
          must: [{ match: { text: 'kiwi-orbit' } }],
          filter: [{ term: { isDeleted: false } }],
        },
      },
    },
  });
  const lexicalIds = (lexical.body?.hits?.hits ?? []).map((hit: any) => String(hit._id));
  assert(lexicalIds.includes('os3-doc-1'), 'lexical query did not return smoke document');

  await contentWriter.onPartialUpdate({
    stableDocId: 'os3-doc-1',
    updateKind: 'engagement_delta',
    deltas: { likeCount: 2 },
    indexedAt: new Date().toISOString(),
  });
  await native.indices.refresh({ index: 'public-content-v1' });
  const updated = await contentStore.get('os3-doc-1');
  assert(updated?.engagement?.likeCount === 2, 'writer scripted update failed');

  await contentWriter.onDelete({
    stableDocId: 'os3-doc-1',
    reason: 'moderation',
    deleteMode: 'hard',
    deletedAt: new Date().toISOString(),
  });
  await authorStore.delete('os3-author-1');
  await native.indices.refresh({ index: 'public-content-v1,public-author-v1' });
  assert((await contentStore.get('os3-doc-1')) === null, 'writer content delete failed');
  assert((await authorStore.get('os3-author-1')) === null, 'author delete failed');
}

/** Real OpenSearch client, writer, mapping and search_after contract. The
 * eligibility authority is a controlled fixture, NOT a production authority.
 * Run only in this existing disposable-cluster compatibility smoke. */
async function exerciseLexicalSearchBoundary(): Promise<void> {
  const now = new Date().toISOString();
  const ids = ['os3-boundary-a', 'os3-boundary-b', 'os3-boundary-c', 'os3-boundary-deleted', 'os3-boundary-other-language'];
  const allowed = new Set<string>();
  const observed: string[][] = [];
  const service = new DefaultPublicSearchService(
    { search: params => native.search(params as any) },
    new HybridQueryBuilder(),
    {
      cursorKey: randomBytes(32),
      readEligibility: async (candidates, signal) => {
        signal.throwIfAborted();
        observed.push([...candidates]);
        return new Map(candidates.map(id => [id, allowed.has(id)]));
      },
    },
  );
  try {
    for (const id of ids) {
      await contentWriter.onUpsert({
        upsertKind: 'full', stableDocId: id, canonicalContentId: id,
        protocolSource: 'ap', sourceKind: 'remote',
        ap: { objectUri: `https://example.test/posts/${id}` },
        author: { apUri: 'https://example.test/users/boundary' },
        content: {
          text: 'papelboundarysentinel', createdAt: now,
          langs: [id.endsWith('other-language') ? 'fr' : 'en'], tags: ['boundary'],
        },
        indexedAt: now,
      });
    }
    await contentWriter.onDelete({
      stableDocId: ids[3]!, reason: 'ap_tombstone', deleteMode: 'soft', deletedAt: now,
    });
    await native.indices.refresh({ index: 'public-content-v1' });
    const query = { query: 'papelboundarysentinel', langs: ['en'], tags: ['boundary'], limit: 2 };
    // BM25 scores can differ across shards even for identical fixture text.
    // Establish the real backend's sorted reference page rather than assuming
    // equal scores or forcing all documents onto one shard.
    const reference = await native.search({
      index: 'public-content-v1', allow_partial_search_results: false,
      body: {
        ...new HybridQueryBuilder().buildLexicalQuery(query.query, [
          { terms: { langs: query.langs } }, { terms: { tags: query.tags } },
        ]),
        size: 3, _source: false, track_total_hits: false, timeout: '2s',
        sort: [{ _score: 'desc' }, { createdAt: 'desc' }, { stableDocId: 'asc' }],
      },
    });
    const ordered = reference.body.hits.hits.map((hit: any) => String(hit._id));
    assert(ordered.length === 3 && new Set(ordered).size === 3 &&
      ids.slice(0, 3).every(id => ordered.includes(id)), 'unexpected real lexical reference set');
    const first = ordered[0]!, rejected = ordered[1]!, last = ordered[2]!;
    allowed.add(first); allowed.add(last);
    const page = await service.search(query);
    assert(page.results.length === 1 && page.results[0]?.stableDocId === first, 'first lexical page leaked or missed a candidate');
    assert(page.cursor, 'first page lacks continuation after filtering');
    assert(JSON.stringify(observed[0]) === JSON.stringify(ordered.slice(0, 2)), 'real candidate order/filter contract changed');
    assert(!Buffer.from(page.cursor, 'base64url').toString('utf8').includes(rejected), 'cursor disclosed rejected ID');
    const second = await service.search({ ...query, cursor: page.cursor });
    assert(second.results.length === 1 && second.results[0]?.stableDocId === last && !second.cursor,
      'real search_after did not terminate at the expected eligible candidate');
    // A subsequent decision must be applied even before index deletion catches up.
    allowed.delete(first);
    const withdrawn = await service.search(query);
    assert(withdrawn.results.length === 0 && Boolean(withdrawn.cursor), 'withdrawn candidate escaped current eligibility');
    assert(observed.every(pageIds => !pageIds.includes(ids[3]!) && !pageIds.includes(ids[4]!)),
      'deleted or wrong-language record reached eligibility check');
  } finally {
    for (const id of ids) {
      await contentWriter.onDelete({
        stableDocId: id, reason: 'moderation', deleteMode: 'hard', deletedAt: new Date().toISOString(),
      });
    }
    await native.indices.refresh({ index: 'public-content-v1' });
  }
}

/** Verify a recently indexed document is included in a lifecycle purge
 * without relying on the periodic refresh interval or an explicit caller refresh. */
async function exerciseLifecycleDeletionReceipt(): Promise<void> {
  const now = new Date().toISOString();
  const ids = ['os3-purge-author', 'os3-purge-publication', 'os3-purge-retained'];
  try {
    for (const id of ids) {
      await contentStore.upsert(id, {
        stableDocId: id, text: 'papellifecyclepurgesentinel',
        author: { canonicalId: id === ids[0] ? 'os3-purge-owner' : 'os3-retained-owner' },
        ...(id === ids[1] ? { publicationUri: 'at://did:plc:example/site.standard.publication/one' } : {}),
        createdAt: now, indexedAt: now, isDeleted: false,
      });
    }
    await contentStore.deleteByAuthor({ canonicalId: 'os3-purge-owner' });
    await contentStore.deleteByPublication('at://did:plc:example/site.standard.publication/one');
    // Repeat an already completed purge; a valid zero-match receipt is success.
    await contentStore.deleteByAuthor({ canonicalId: 'os3-purge-owner' });
    const visible = await native.search({
      index: 'public-content-v1',
      body: { size: 10, query: { match: { text: 'papellifecyclepurgesentinel' } }, _source: false },
    });
    const found = visible.body.hits.hits.map((hit: any) => String(hit._id));
    assert(found.length === 1 && found[0] === ids[2], 'lifecycle purge did not remove only its qualified scope');
  } finally {
    for (const id of ids) await contentStore.delete(id);
    await native.indices.refresh({ index: 'public-content-v1' });
  }
}

/** An author who turns account search off: hashtagged posts stay, for hashtag lookups only. */
async function exerciseHashtagOnlyPosts(): Promise<void> {
  const now = new Date().toISOString();
  const tag = 'papelhashtagsentinel';
  const author = { canonicalId: 'os3-hashtag-owner' };
  const ids = ['os3-hashtag-tagged', 'os3-hashtag-untagged', 'os3-hashtag-own-choice', 'os3-hashtag-other'];
  const lexical = async () => {
    const response = await native.search({
      index: 'public-content-v1',
      body: { ...new HybridQueryBuilder().buildLexicalQuery(tag, []), size: 10, _source: false },
    });
    return response.body.hits.hits.map((hit: any) => String(hit._id)).sort();
  };
  try {
    for (const id of ids) {
      await contentStore.upsert(id, {
        stableDocId: id, text: tag, createdAt: now, indexedAt: now, isDeleted: false,
        author: id === ids[3] ? { canonicalId: 'os3-hashtag-other-owner' } : author,
        ...(id === ids[1] ? {} : { tags: [tag] }),
        ...(id === ids[2] ? { searchableByPost: true } : {}),
      });
    }
    const options = { keepSearchableByPost: true, keepHashtagged: true };
    await contentStore.deleteByAuthor(author, options);
    await contentStore.deleteByAuthor(author, options); // a retry changes nothing
    assert((await contentStore.get(ids[0]!))?.hashtagOnly === true, 'hashtagged post was not narrowed');
    assert((await contentStore.get(ids[1]!)) === null, 'post without hashtags survived the opt-out');
    assert((await contentStore.get(ids[2]!))?.hashtagOnly !== true, 'post marked searchable was narrowed');
    assert(JSON.stringify(await lexical()) === JSON.stringify([ids[2], ids[3]].sort()),
      'keyword search returned a hashtag-only post or missed a searchable one');

    const feed = new DefaultFeedCandidateService(native);
    const byTag = await feed.getCandidates({ viewerCanonicalId: 'smoke', feedType: 'topic', interests: [tag], limit: 50 });
    const found = byTag.candidates.map(item => item.stableDocId);
    assert([ids[0], ids[2], ids[3]].every(id => found.includes(id!)), 'hashtag lookup missed a hashtagged post');
    const withoutTag = await feed.getCandidates({ viewerCanonicalId: 'smoke', feedType: 'home', followedIds: [author.canonicalId], limit: 50 });
    assert(withoutTag.candidates.every(item => item.stableDocId !== ids[0]), 'hashtag-only post reached another feed');

    await contentStore.deleteByAuthor(author); // an opt-out tag keeps nothing
    assert((await contentStore.get(ids[0]!)) === null, 'full opt-out left a hashtag-only post');
  } finally {
    for (const id of ids) await contentStore.delete(id);
    await native.indices.refresh({ index: 'public-content-v1' });
  }
}

/** Trending counts and people search, as the explore endpoints run them. */
async function exerciseDiscovery(): Promise<void> {
  const tag = 'os3trendsentinel';
  const rising = 'os3risesentinel';
  const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  const posts = [
    // The hashtags beside it, in at least two posts, give the trend its category; the likes make a post popular.
    { id: 'os3-trend-ap-1', apUri: 'https://example.test/users/trend-1', hoursAgo: 1, tags: [tag, 'astronomy'], likes: 9 },
    { id: 'os3-trend-ap-2', apUri: 'https://bsky.brid.gy/ap/did:plc:os3trendone', hoursAgo: 1 },
    { id: 'os3-trend-ap-1-again', apUri: 'https://example.test/users/trend-1', hoursAgo: 2, tags: [tag, 'astronomy'] },
    { id: 'os3-trend-at-1', did: 'did:plc:os3trendone', hoursAgo: 3 },
    { id: 'os3-trend-at-2', did: 'did:plc:os3trendtwo', hoursAgo: 4 },
    { id: 'os3-trend-last-week', did: 'did:plc:os3trendtwo', hoursAgo: 72 },
    // Nobody used this one last week, when the index did have posts from its network: it rises.
    ...['a', 'b', 'c', 'd'].map(name => ({ id: `os3-rise-${name}`, did: `did:plc:os3rise${name}`, hoursAgo: 1, tags: [rising], langs: ['en'] })),
  ];
  type Fixture = { id: string; hoursAgo: number; apUri?: string; did?: string; tags?: string[]; langs?: string[]; likes?: number };
  const authorId = 'os3-people-author';
  const actorUri = 'https://example.test/users/os3-people';
  const cache = { get: async () => null, set: async () => 'OK' };
  try {
    for (const { id, hoursAgo, tags, langs, likes, ...author } of posts as Fixture[]) {
      await contentStore.upsert(id, {
        stableDocId: id, text: 'trend fixture', createdAt: at(hoursAgo), indexedAt: at(0), isDeleted: false, tags: tags ?? [tag], ...(langs ? { langs } : {}),
        ...(likes ? { protocolPresence: ['ap'], ap: { objectUri: `https://example.test/${id}` }, engagement: { likeCount: likes, repostCount: 1 } } : {}),
        author: { canonicalId: author.did ?? author.apUri!, ...author },
      });
    }
    await authorStore.upsert(authorId, {
      stableAuthorId: authorId, canonicalAccountId: authorId, apUri: actorUri, handle: 'quillsentinel@example.test',
      displayName: 'Marlowe Quillsentinel', summaryText: 'Bookbinder', labels: [], langs: ['en'],
      searchConsentPublic: true, searchConsentExplicit: true, searchConsentSource: 'actor_indexable',
      protocolPresence: ['ap'], sourceKind: 'remote', updatedAt: at(0),
    });
    await native.indices.refresh({ index: 'public-content-v1,public-author-v1' });

    const trending = new Trending({ content: native as any, cache: cache as any, minPeople: 3 });
    const risen = await trending.list(25);
    assert(JSON.stringify(risen.find((entry) => entry.tag === rising)?.langs) === '["en"]', `a rising tag is missing or has no language: ${JSON.stringify(risen)}`);
    assert(!risen.some((entry) => entry.tag === tag), 'a tag as busy as last week trends');
    const trend = (await trending.popular(25)).find((entry) => entry.tag === tag);
    assert(trend?.people === 3 && trend.posts === 5, `trend counts are wrong: ${JSON.stringify(trend)}`);
    assert(JSON.stringify(trend!.networks) === JSON.stringify(['ap', 'at']), 'trend networks are wrong');

    assert(trend!.category === 'science', `trend category is wrong: ${trend!.category}`);

    const allowed = async () => ({ ok: true, account: {} }) as any;
    const popular = await new PopularPosts({
      content: native as any, cache: cache as any, consent: { checkActor: allowed, checkDid: allowed }, appView: async () => ({ posts: [] }),
    }).list(10);
    assert(popular.some((post) => post.uri === 'https://example.test/os3-trend-ap-1' && post.category === 'science'), `popular posts are wrong: ${JSON.stringify(popular)}`);

    const people = new PeopleSearch({
      sources: [], content: native as any, cache: cache as any,
      consent: {
        checkActor: async (uri: string) => ({
          ok: true,
          account: {
            protocol: 'ap', actorUri: uri, did: null, handle: 'quillsentinel@example.test',
            displayName: null, avatarUrl: null, summary: null, featuredTags: [],
          },
        }),
        checkDid: async () => ({ ok: false, reason: 'unreadable' }),
      } as any,
      profiles: { read: async () => [] } as any,
      ap: { fetch: async () => ({ ok: false, status: 404, reason: 'fixture' }) },
      appView: async () => ({}),
    });
    for (const query of ['quillsent', 'Marlowe Quill', 'bookbinder']) {
      const found = await people.search(query, 10);
      assert(found.accounts.some((account) => account.actorUri === actorUri), `people search missed "${query}"`);
    }
  } finally {
    for (const { id } of posts) await contentStore.delete(id);
    await authorStore.delete(authorId);
    await native.indices.refresh({ index: 'public-content-v1,public-author-v1' });
  }
}

/** A removal read before, or long after, the versions of the post it applies to. */
async function exerciseRemovalOrder(): Promise<void> {
  const aliases = new InMemorySearchDocAliasCache();
  const writer = new PublicContentIndexWriter(contentStore, aliases, new DefaultSearchDedupService(aliases));
  const actorUri = 'https://example.test/users/removal-order';
  const objectUri = `${actorUri}/posts/1`;
  const id = `ap:${objectUri}`;
  const start = Date.now();
  const version = (at: number, uri = objectUri) => ({
    upsertKind: 'full' as const, stableDocId: `ap:${uri}`, protocolSource: 'ap' as const, sourceKind: 'remote' as const,
    ap: { objectUri: uri }, author: { apUri: actorUri }, observedAt: at, authorSent: 'edit' as const,
    content: { text: 'papelremovalordersentinel', createdAt: new Date(start).toISOString() },
    indexedAt: new Date(start).toISOString(),
  });
  const madePrivate = (at: number) => writer.onDelete({
    stableDocId: id, reason: 'visibility_narrowed', deleteMode: 'hard', deletedAt: new Date().toISOString(),
    removedAt: at, apOwner: { objectUri, actorUri },
  });
  try {
    await madePrivate(start + 1);
    await writer.onUpsert(version(start));
    assert((await contentStore.get(id)) === null, 'an older public version brought back a post made private');
    await writer.onUpsertBatch([version(start), version(start, `${objectUri}0`)]);
    assert((await contentStore.get(id)) === null, 'a batch brought back a post made private');
    assert((await contentStore.get(`${id}0`)) !== null, 'a batch lost the post next to a removed one');
    await writer.onUpsert(version(start + 2));
    await madePrivate(start + 1);
    assert((await contentStore.get(id)) !== null, 'a late removal hid a post made public again');
    await writer.onUpsert(version(start + 4)); // unchanged text: only its date moves
    await madePrivate(start + 3);
    assert((await contentStore.get(id)) !== null, 'a late removal hid a post its author confirmed as public');
    await madePrivate(start + 5);
    assert((await contentStore.get(id)) === null, 'the newest removal did not apply');
  } finally {
    await contentStore.delete(id);
    await contentStore.delete(`${id}0`);
  }
}

async function assertLegacyPipelineMigration(): Promise<void> {
  await native.indices.delete({ index: 'public-content-v1' });
  await native.ingest.putPipeline({
    id: 'os3-legacy-embedding-pipeline',
    body: {
      description: 'OS3 migration smoke legacy pipeline',
      processors: [{ set: { field: 'embeddingStatus', value: 'legacy-pipeline-ran' } }],
    },
  });

  await native.indices.create({
    index: 'public-content-v1',
    body: {
      settings: {
        ...PublicContentMapping.settings,
        index: {
          ...PublicContentMapping.settings.index,
          default_pipeline: 'os3-legacy-embedding-pipeline',
        },
      },
      mappings: PublicContentMapping.mappings,
    },
  });

  const before = await native.indices.getSettings({ index: 'public-content-v1' });
  const beforePipeline = before.body?.['public-content-v1']?.settings?.index?.['default_pipeline'];
  assert(beforePipeline === 'os3-legacy-embedding-pipeline', 'failed to construct legacy default-pipeline fixture');

  await bootstrap.bootstrap();

  const after = await native.indices.getSettings({ index: 'public-content-v1' });
  const afterPipeline = after.body?.['public-content-v1']?.settings?.index?.['default_pipeline'];
  assert(afterPipeline === '_none', `legacy default pipeline was not disabled; got ${String(afterPipeline)}`);

  await contentWriter.onUpsert({
    upsertKind: 'full',
    stableDocId: 'os3-migrated-doc',
    protocolSource: 'ap',
    sourceKind: 'remote',
    author: { canonicalId: 'os3-migrated-author' },
    content: {
      text: 'migration sentinel',
      createdAt: new Date().toISOString(),
    },
    indexedAt: new Date().toISOString(),
  });
  await native.indices.refresh({ index: 'public-content-v1' });
  const migrated = await contentStore.get('os3-migrated-doc');
  assert(migrated, 'migrated content writer failed');
  assert((migrated as any).embeddingStatus === undefined, 'legacy ingest pipeline still mutated new content');

  await native.ingest.deletePipeline({ id: 'os3-legacy-embedding-pipeline' });
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
