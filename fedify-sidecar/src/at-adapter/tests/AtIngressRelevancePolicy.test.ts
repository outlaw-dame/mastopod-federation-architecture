import { describe, expect, it, vi } from 'vitest';
import { encode } from 'cborg';
import * as dagCbor from '@ipld/dag-cbor';
import {
  DefaultAtIngressRelevancePolicy,
  InMemoryAtIngressStandardSiteBudget,
  IdentityBindingLocalAtDidDirectory,
  InMemoryAtIngressFollowAllowlist,
  InMemoryAtIngressInteractionStore,
  RedisAtIngressFollowAllowlist,
  RedisAtIngressInteractionStore,
  buildAtIngressRelevance,
  collectDidReferences,
  extractDidCandidatesFromBytes,
  resolveAtIngressRelevanceMode,
  type LocalAtDidDirectory,
} from '../ingress/AtIngressRelevancePolicy.js';
import { DefaultAtIngressVerifier, type AtCommitVerifier, type AtSyncRebuilder } from '../ingress/AtIngressVerifier.js';
import { DefaultAtFirehoseDecoder } from '../ingress/AtFirehoseDecoder.js';
import { InMemoryAtIngressEventClassifier } from '../ingress/AtIngressEventClassifier.js';
import { InMemoryAtIngressAuditPublisher } from '../ingress/AtIngressAuditPublisher.js';
import type { AtFirehoseRawEnvelope } from '../ingress/AtIngressEvents.js';
import { DefaultCanonicalClientWriteService } from '../writes/DefaultCanonicalClientWriteService.js';

const LOCAL = 'did:plc:localaliceaaaaaaaaaaaaaa';
const LOCAL_EXTERNAL = 'did:plc:localexternalbbbbbbbbbbb';
const STRANGER = 'did:plc:strangercccccccccccccccc';
const FOLLOWED = 'did:plc:followedddddddddddddddddd';
const OTHER = 'did:plc:otherpersoneeeeeeeeeeeee';
const WEB_LOCAL = 'did:web:pod.example.com';

function directory(map: Record<string, 'hosted' | 'external'>): LocalAtDidDirectory & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async localDidStatus(did: string) {
      calls.push(did);
      return map[did] ?? null;
    },
  };
}

function blocksFor(...records: unknown[]): Uint8Array {
  const parts = records.map((r) => dagCbor.encode(r));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total + 8);
  let offset = 4; // a little framing noise before the blocks
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

function makePolicy(options: { followed?: string[]; local?: Record<string, 'hosted' | 'external'> } = {}) {
  const allowlist = new InMemoryAtIngressFollowAllowlist();
  for (const did of options.followed ?? []) {
    void allowlist.observeLocalFollow({ action: 'create', followRefId: `follow:${did}`, subjectDid: did });
  }
  const dir = directory(options.local ?? { [LOCAL]: 'hosted', [WEB_LOCAL]: 'hosted', [LOCAL_EXTERNAL]: 'external' });
  const interactions = new InMemoryAtIngressInteractionStore();
  const policy = new DefaultAtIngressRelevancePolicy({ allowlist, localDirectory: dir, interactions });
  return { policy, allowlist, dir, interactions };
}

describe('DID reference extraction', () => {
  it('finds DIDs stored as text and inside at:// URIs in raw DAG-CBOR, without parsing the CAR', () => {
    const reply = {
      $type: 'app.bsky.feed.post',
      text: 'hi',
      reply: {
        root: { uri: `at://${LOCAL}/app.bsky.feed.post/3kroot`, cid: 'x' },
        parent: { uri: `at://${OTHER}/app.bsky.feed.post/3kparent`, cid: 'y' },
      },
    };
    const follow = { $type: 'app.bsky.graph.follow', subject: WEB_LOCAL, createdAt: '2026-01-01T00:00:00Z' };
    const found = extractDidCandidatesFromBytes(blocksFor(reply, follow));
    expect(found).toContain(LOCAL);
    expect(found).toContain(OTHER);
    expect(found).toContain(WEB_LOCAL);
  });

  it('finds nothing in a plain post', () => {
    const post = { $type: 'app.bsky.feed.post', text: 'just words, did: nothing here', createdAt: '2026-01-01T00:00:00Z' };
    expect(extractDidCandidatesFromBytes(blocksFor(post)).size).toBe(0);
  });

  it('collects DID references from decoded records (mention facets, quotes, subjects)', () => {
    const refs = collectDidReferences({
      text: '@alice',
      facets: [{ features: [{ $type: 'app.bsky.richtext.facet#mention', did: LOCAL }] }],
      embed: { $type: 'app.bsky.embed.record', record: { uri: `at://${OTHER}/app.bsky.feed.post/3k` } },
    });
    expect([...refs].sort()).toEqual([LOCAL, OTHER].sort());
  });
});

describe('DefaultAtIngressRelevancePolicy', () => {
  it('admits a followed repo as a whole', async () => {
    const { policy } = makePolicy({ followed: [FOLLOWED] });
    const decision = await policy.classifyFrame({ eventType: '#commit', did: FOLLOWED, body: {} });
    expect(decision).toMatchObject({ relevant: true, scope: 'author' });
    expect((await policy.classifyFrame({ eventType: '#sync', did: FOLLOWED, body: {} })).relevant).toBe(true);
  });

  it('drops echoes of repos this server hosts, but admits local accounts hosted elsewhere', async () => {
    const { policy } = makePolicy();
    expect((await policy.classifyFrame({ eventType: '#commit', did: LOCAL, body: {} })).relevant).toBe(false);
    expect(await policy.classifyFrame({ eventType: '#commit', did: LOCAL_EXTERNAL, body: {} }))
      .toMatchObject({ relevant: true, scope: 'author' });
  });

  it('drops unrelated repos cheaply and admits records that reference a local account', async () => {
    const { policy } = makePolicy();
    const plain = { blocks: blocksFor({ $type: 'app.bsky.feed.post', text: 'hello' }), ops: [{ action: 'create' }] };
    expect((await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body: plain })).relevant).toBe(false);

    const like = {
      blocks: blocksFor({ $type: 'app.bsky.feed.like', subject: { uri: `at://${LOCAL}/app.bsky.feed.post/3k`, cid: 'c' } }),
      ops: [{ action: 'create' }],
    };
    expect(await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body: like }))
      .toMatchObject({ relevant: true, scope: 'interaction', reason: 'references_local_account' });
  });

  it('never re-verifies identity, account or sync frames of unrelated repos', async () => {
    const { policy } = makePolicy();
    for (const eventType of ['#identity', '#account', '#sync']) {
      expect((await policy.classifyFrame({ eventType, did: STRANGER, body: {} })).relevant).toBe(false);
    }
  });

  it('admits deletes and state changes of a repo that interacted, until the marker expires', async () => {
    const { policy } = makePolicy();
    const del = { blocks: blocksFor({ $type: 'x' }), ops: [{ action: 'delete', path: 'app.bsky.feed.like/3k' }] };
    expect((await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body: del })).relevant).toBe(false);

    await policy.noteInteractionPublished(STRANGER);
    expect((await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body: del })).relevant).toBe(true);
    expect((await policy.classifyFrame({ eventType: '#account', did: STRANGER, body: {} })).relevant).toBe(true);
    // A full repo rebuild is still not worth it for a one-off interaction.
    expect((await policy.classifyFrame({ eventType: '#sync', did: STRANGER, body: {} })).relevant).toBe(false);
  });

  it('admits profile changes from a repo that interacted, so a consent revocation reaches search', async () => {
    const { policy } = makePolicy();
    const profile = {
      blocks: blocksFor({ $type: 'app.bsky.actor.profile', labels: { values: [{ val: '!no-unauthenticated' }] } }),
      ops: [{ action: 'update', path: 'app.bsky.actor.profile/self', cid: 'c' }],
    };
    expect((await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body: profile })).relevant).toBe(false);

    await policy.noteInteractionPublished(STRANGER);
    const decision = await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body: profile });
    expect(decision).toMatchObject({ relevant: true, scope: 'interaction', reason: 'profile_from_interacting_repo' });

    const ops = [
      { action: 'update' as const, collection: 'app.bsky.actor.profile', rkey: 'self', cid: 'c', record: { $type: 'app.bsky.actor.profile' } },
      { action: 'create' as const, collection: 'app.bsky.feed.post', rkey: 'p', cid: 'c', record: { text: 'unrelated' } },
    ];
    expect((await policy.filterVerifiedOps(STRANGER, decision, ops)).map((op) => op.rkey)).toEqual(['self']);
    // A repo that never interacted gets no profile through either gate.
    expect((await policy.filterVerifiedOps(OTHER, decision, ops)).map((op) => op.rkey)).toEqual([]);
  });

  it('takes standard.site long-form documents from any repo, and only those ops', async () => {
    const { policy } = makePolicy();
    const body = {
      blocks: blocksFor({ $type: 'site.standard.document', title: 'Essay' }),
      ops: [
        { action: 'create', path: 'site.standard.document/3mdoc', cid: 'c' },
        { action: 'create', path: 'app.bsky.feed.post/3mpost', cid: 'd' },
      ],
    };
    const decision = await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body });
    expect(decision).toMatchObject({ relevant: true, scope: 'interaction', reason: 'standard_site_document' });
    const ops = [
      { action: 'create' as const, collection: 'site.standard.document', rkey: '3mdoc', cid: 'c', record: { title: 'Essay' } },
      { action: 'create' as const, collection: 'app.bsky.feed.post', rkey: '3mpost', cid: 'd', record: { text: 'unrelated' } },
      { action: 'delete' as const, collection: 'site.standard.publication', rkey: '3mpub', cid: null, record: null },
    ];
    expect((await policy.filterVerifiedOps(STRANGER, decision, ops)).map((op) => op.rkey)).toEqual(['3mdoc', '3mpub']);
  });

  it('takes WhiteWind entries and older Leaflet and pckt records from any repo too', async () => {
    const { policy } = makePolicy();
    for (const collection of ['com.whtwnd.blog.entry', 'pub.leaflet.document', 'pub.leaflet.publication', 'blog.pckt.post']) {
      const body = { blocks: blocksFor({ title: 'Essay' }), ops: [{ action: 'update', path: `${collection}/3mdoc`, cid: 'c' }] };
      const decision = await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body });
      expect(decision).toMatchObject({ relevant: true, reason: 'standard_site_document' });
      const ops = [{ action: 'update' as const, collection, rkey: '3mdoc', cid: 'c', record: { title: 'Essay' } }];
      expect((await policy.filterVerifiedOps(STRANGER, decision, ops)).map((op) => op.rkey)).toEqual(['3mdoc']);
    }
  });

  it('takes starter pack records, their deletes too, from any repo on a budget, and only those ops', async () => {
    let now = Date.UTC(2026, 11, 21, 10, 0, 0);
    const policy = new DefaultAtIngressRelevancePolicy({
      allowlist: new InMemoryAtIngressFollowAllowlist(), localDirectory: directory({}),
      interactions: new InMemoryAtIngressInteractionStore(),
      starterPackBudget: new InMemoryAtIngressStandardSiteBudget(2, () => now),
    });
    const body = {
      blocks: blocksFor({ $type: 'app.bsky.graph.starterpack', name: 'AI folks' }),
      ops: [
        { action: 'create', path: 'app.bsky.graph.starterpack/3mpack', cid: 'c' },
        { action: 'create', path: 'app.bsky.feed.post/3mpost', cid: 'd' },
      ],
    };
    const decision = await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body });
    expect(decision).toMatchObject({ relevant: true, scope: 'interaction', reason: 'starter_pack_record' });
    const ops = [
      { action: 'create' as const, collection: 'app.bsky.graph.starterpack', rkey: '3mpack', cid: 'c', record: { name: 'AI folks' } },
      { action: 'create' as const, collection: 'app.bsky.feed.post', rkey: '3mpost', cid: 'd', record: { text: 'unrelated' } },
      { action: 'delete' as const, collection: 'app.bsky.graph.starterpack', rkey: '3mold', cid: null, record: null },
    ];
    expect((await policy.filterVerifiedOps(STRANGER, decision, ops)).map((op) => op.rkey)).toEqual(['3mpack', '3mold']);
    expect((await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body })).reason).toBe('starter_pack_record');
    expect((await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body })).reason).toBe('starter_pack_over_budget');
    now += 3_600_000;
    expect((await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body })).reason).toBe('starter_pack_record');
  });

  it('leaves starter pack records from unfollowed repos out when turned off', async () => {
    const policy = new DefaultAtIngressRelevancePolicy({
      allowlist: new InMemoryAtIngressFollowAllowlist(), localDirectory: directory({}),
      interactions: new InMemoryAtIngressInteractionStore(), starterPacks: false,
    });
    const body = { blocks: blocksFor({ name: 'AI folks' }), ops: [{ action: 'create', path: 'app.bsky.graph.starterpack/3mpack', cid: 'c' }] };
    expect((await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body })).relevant).toBe(false);
  });

  it('caps standard.site frames from one unfollowed repo per hour', async () => {
    let now = Date.UTC(2026, 11, 5, 10, 0, 0);
    const policy = new DefaultAtIngressRelevancePolicy({
      allowlist: new InMemoryAtIngressFollowAllowlist(), localDirectory: directory({}),
      interactions: new InMemoryAtIngressInteractionStore(),
      standardSiteBudget: new InMemoryAtIngressStandardSiteBudget(2, () => now),
    });
    const body = { blocks: blocksFor({ title: 'Essay' }), ops: [{ action: 'create', path: 'site.standard.document/3mdoc', cid: 'c' }] };
    const reasons = [];
    for (let i = 0; i < 3; i++) reasons.push((await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body })).reason);
    expect(reasons).toEqual(['standard_site_document', 'standard_site_document', 'standard_site_over_budget']);
    // Another repo has its own budget, and the next hour starts afresh.
    expect((await policy.classifyFrame({ eventType: '#commit', did: OTHER, body })).relevant).toBe(true);
    now += 3_600_000;
    expect((await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body })).relevant).toBe(true);
  });

  it('leaves standard.site from unrelated repos out when switched off', async () => {
    const allowlist = new InMemoryAtIngressFollowAllowlist();
    const policy = new DefaultAtIngressRelevancePolicy({
      allowlist, localDirectory: directory({}), interactions: new InMemoryAtIngressInteractionStore(), standardSite: false,
    });
    const body = { blocks: blocksFor({ title: 'Essay' }), ops: [{ action: 'create', path: 'site.standard.document/3mdoc', cid: 'c' }] };
    expect((await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body })).relevant).toBe(false);
  });

  it('keeps only ops that reference a local account in the interaction scope', async () => {
    const { policy } = makePolicy();
    const decision = { relevant: true, scope: 'interaction' as const, reason: 'x' };
    const ops = [
      { action: 'create' as const, collection: 'app.bsky.feed.post', rkey: 'a', cid: 'c', record: { text: 'unrelated' } },
      { action: 'create' as const, collection: 'app.bsky.graph.follow', rkey: 'b', cid: 'c', record: { subject: LOCAL } },
      { action: 'delete' as const, collection: 'app.bsky.feed.post', rkey: 'c', cid: null, record: null },
    ];
    expect((await policy.filterVerifiedOps(STRANGER, decision, ops)).map((op) => op.rkey)).toEqual(['b']);
    await policy.noteInteractionPublished(STRANGER);
    expect((await policy.filterVerifiedOps(STRANGER, decision, ops)).map((op) => op.rkey)).toEqual(['b', 'c']);
  });

  it('sees a new local follow immediately despite its cache', async () => {
    const { policy, allowlist } = makePolicy();
    expect((await policy.classifyFrame({ eventType: '#identity', did: FOLLOWED, body: {} })).relevant).toBe(false);
    await allowlist.observeLocalFollow({ action: 'create', followRefId: 'f1', subjectDid: FOLLOWED });
    expect((await policy.classifyFrame({ eventType: '#identity', did: FOLLOWED, body: {} })).relevant).toBe(true);
  });

  it('caches local-directory lookups for hot DIDs', async () => {
    const { policy, dir } = makePolicy();
    const body = { blocks: blocksFor({ subject: { uri: `at://${OTHER}/app.bsky.feed.post/3k` } }), ops: [] };
    await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body });
    await policy.classifyFrame({ eventType: '#commit', did: STRANGER, body });
    expect(dir.calls.filter((d) => d === OTHER)).toHaveLength(1);
    expect(dir.calls.filter((d) => d === STRANGER)).toHaveLength(1);
  });
});

describe('relevance mode and identity directory', () => {
  it('defaults to local and accepts all only explicitly', () => {
    expect(resolveAtIngressRelevanceMode(undefined)).toBe('local');
    expect(resolveAtIngressRelevanceMode('ALL')).toBe('all');
    expect(() => resolveAtIngressRelevanceMode('maybe')).toThrow();
  });

  it('classifies identity bindings as hosted or external, with one EXISTS for strangers', async () => {
    const identities = {
      didExists: vi.fn(async (did: string) => did !== STRANGER),
      getByAtprotoDid: vi.fn(async (did: string) => did === LOCAL_EXTERNAL
        ? { atprotoSource: 'external' as const, atprotoManaged: false }
        : { atprotoSource: 'local' as const, atprotoManaged: true }),
    };
    const dir = new IdentityBindingLocalAtDidDirectory(identities);
    expect(await dir.localDidStatus(STRANGER)).toBeNull();
    expect(identities.getByAtprotoDid).not.toHaveBeenCalled();
    expect(await dir.localDidStatus(LOCAL)).toBe('hosted');
    expect(await dir.localDidStatus(LOCAL_EXTERNAL)).toBe('external');
  });
});

function fakeRedis() {
  const strings = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const ttls = new Map<string, number>();
  return {
    strings, sets, ttls,
    exists: vi.fn(async (...keys: string[]) => keys.filter((k) => strings.has(k) || (sets.get(k)?.size ?? 0) > 0).length),
    get: vi.fn(async (key: string) => strings.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, ...args: Array<string | number>) => {
      strings.set(key, value);
      if (args[0] === 'EX') ttls.set(key, Number(args[1]));
      return 'OK';
    }),
    del: vi.fn(async (...keys: string[]) => keys.filter((k) => strings.delete(k) || sets.delete(k)).length),
    sadd: vi.fn(async (key: string, ...members: string[]) => {
      const set = sets.get(key) ?? new Set<string>();
      members.forEach((m) => set.add(m));
      sets.set(key, set);
      return members.length;
    }),
    srem: vi.fn(async (key: string, ...members: string[]) => {
      const set = sets.get(key);
      members.forEach((m) => set?.delete(m));
      if (set && set.size === 0) sets.delete(key);
      return members.length;
    }),
  };
}

describe('RedisAtIngressFollowAllowlist', () => {
  it('keeps a repo relevant until its last local follower unfollows', async () => {
    const redis = fakeRedis();
    const allowlist = new RedisAtIngressFollowAllowlist(redis);
    await allowlist.observeLocalFollow({ action: 'create', followRefId: 'alice-follows', subjectDid: FOLLOWED });
    await allowlist.observeLocalFollow({ action: 'create', followRefId: 'bob-follows', subjectDid: FOLLOWED });
    expect(await allowlist.isFollowedOrPinned(FOLLOWED)).toBe(true);

    // The delete does not carry the subject: it is found from the create.
    await allowlist.observeLocalFollow({ action: 'delete', followRefId: 'alice-follows' });
    expect(await allowlist.isFollowedOrPinned(FOLLOWED)).toBe(true);
    await allowlist.observeLocalFollow({ action: 'delete', followRefId: 'bob-follows' });
    expect(await allowlist.isFollowedOrPinned(FOLLOWED)).toBe(false);
    expect(redis.strings.size).toBe(0);
    expect(redis.sets.size).toBe(0);
  });

  it('honours the operator pin key and never throws on bad input', async () => {
    const redis = fakeRedis();
    redis.strings.set(`at:ingress:allowlist:did:${OTHER}`, '1');
    const allowlist = new RedisAtIngressFollowAllowlist(redis, { warn: vi.fn() });
    expect(await allowlist.isFollowedOrPinned(OTHER)).toBe(true);
    expect(await allowlist.isFollowedOrPinned('not-a-did')).toBe(false);
    await expect(allowlist.observeLocalFollow({ action: 'create', followRefId: 'x', subjectDid: 'nope' })).resolves.toBeUndefined();
  });

  it('backfills from active local follow aliases only', async () => {
    const redis = fakeRedis();
    const allowlist = new RedisAtIngressFollowAllowlist(redis);
    const result = await allowlist.backfillFromAliases({
      listActive: async () => [
        { canonicalRefId: 'f1', canonicalType: 'follow', subjectDid: FOLLOWED } as any,
        { canonicalRefId: 'p1', canonicalType: 'post' } as any,
        { canonicalRefId: 'f2', canonicalType: 'follow', subjectDid: OTHER, deletedAt: '2026-01-01' } as any,
      ],
    });
    expect(result.recorded).toBe(1);
    expect(await allowlist.isFollowedOrPinned(FOLLOWED)).toBe(true);
    expect(await allowlist.isFollowedOrPinned(OTHER)).toBe(false);
  });

  it('expires interaction markers', async () => {
    const redis = fakeRedis();
    const store = new RedisAtIngressInteractionStore(redis, 3600);
    await store.markInteracted(STRANGER);
    expect(await store.hasInteracted(STRANGER)).toBe(true);
    expect([...redis.ttls.values()]).toEqual([3600]);
  });

  it('builds accept-all in "all" mode, and the bounded policy otherwise', () => {
    const identities = { didExists: vi.fn(), getByAtprotoDid: vi.fn() };
    expect(buildAtIngressRelevance({ mode: 'all', redis: fakeRedis(), identities }).followAllowlist).toBeNull();
    const built = buildAtIngressRelevance({ mode: 'local', redis: fakeRedis(), identities });
    expect(built.policy.mode).toBe('local');
    expect(built.followAllowlist).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Verifier integration: the filter runs before any verification work.
// ---------------------------------------------------------------------------

function frame(header: Record<string, unknown>, body: Record<string, unknown>): string {
  const h = encode(header);
  const b = encode(body);
  const out = new Uint8Array(h.length + b.length);
  out.set(h, 0);
  out.set(b, h.length);
  return Buffer.from(out).toString('base64');
}

function commitEnvelope(did: string, seq: number, records: unknown[], ops: Array<Record<string, unknown>>): AtFirehoseRawEnvelope {
  return {
    seq,
    source: 'wss://relay.example.net',
    receivedAt: '2026-01-01T00:00:00.000Z',
    eventType: '#commit',
    did,
    rawCborBase64: frame({ t: '#commit', op: 1 }, { seq, repo: did, rev: '3kabc', blocks: blocksFor(...records), ops }),
  };
}

function buildVerifier(policy: DefaultAtIngressRelevancePolicy, ops: any[], requiresSync = false) {
  const published: Array<{ topic: string; event: any }> = [];
  const eventPublisher = {
    publish: vi.fn(async (topic: string, event: any) => { published.push({ topic, event }); }),
    publishBatch: vi.fn(),
  };
  const commitVerifier: AtCommitVerifier = {
    verifyCommit: vi.fn(async () => ({ isValid: true, requiresSync, ops })),
  };
  const identityResolver = { resolveIdentity: vi.fn(async () => ({ success: true, didDocument: { id: 'x' } })) };
  const syncRebuilder: AtSyncRebuilder = { rebuildRepo: vi.fn(async () => ({ success: true })) };
  const verifier = new DefaultAtIngressVerifier(
    new DefaultAtFirehoseDecoder(),
    new InMemoryAtIngressEventClassifier(),
    new InMemoryAtIngressAuditPublisher(),
    eventPublisher as any,
    commitVerifier,
    identityResolver,
    syncRebuilder,
    undefined,
    undefined,
    policy,
  );
  return { verifier, published, commitVerifier, identityResolver, syncRebuilder };
}

describe('DefaultAtIngressVerifier with the relevance policy', () => {
  const likeOfLocal = { $type: 'app.bsky.feed.like', subject: { uri: `at://${LOCAL}/app.bsky.feed.post/3k`, cid: 'c' } };

  it('drops an unrelated relay commit before CAR/signature verification and DID resolution', async () => {
    const { policy } = makePolicy();
    const { verifier, published, commitVerifier, identityResolver } = buildVerifier(policy, []);
    await expect(verifier.handleRawEvent(commitEnvelope(STRANGER, 1, [{ text: 'hello' }], [{ action: 'create', path: 'app.bsky.feed.post/3k' }])))
      .resolves.toBe(true);
    expect(commitVerifier.verifyCommit).not.toHaveBeenCalled();
    expect(identityResolver.resolveIdentity).not.toHaveBeenCalled();
    expect(published).toHaveLength(0);
  });

  it('verifies an interaction without keeping a repo head and publishes only the matching records', async () => {
    const { policy, interactions } = makePolicy();
    const ops = [
      { action: 'create', collection: 'app.bsky.feed.like', rkey: 'l1', cid: 'c1', record: likeOfLocal },
      { action: 'create', collection: 'app.bsky.feed.post', rkey: 'p1', cid: 'c2', record: { text: 'unrelated' } },
    ];
    const { verifier, published, commitVerifier } = buildVerifier(policy, ops);
    await verifier.handleRawEvent(commitEnvelope(STRANGER, 2, [likeOfLocal], [{ action: 'create', path: 'app.bsky.feed.like/l1' }]));
    expect(commitVerifier.verifyCommit).toHaveBeenCalledWith(expect.anything(), { persistHead: false });
    expect(published.filter((p) => p.topic === 'at.ingress.v1').map((p) => p.event.commit.rkey)).toEqual(['l1']);
    expect(await interactions.hasInteracted(STRANGER)).toBe(true);
  });

  it('never rebuilds a whole repo for an interaction-only commit', async () => {
    const { policy } = makePolicy();
    const { verifier, syncRebuilder, published } = buildVerifier(policy, [], true);
    await verifier.handleRawEvent(commitEnvelope(STRANGER, 3, [likeOfLocal], [{ action: 'create', path: 'app.bsky.feed.like/l1' }]));
    expect(syncRebuilder.rebuildRepo).not.toHaveBeenCalled();
    expect(published).toHaveLength(0);
  });

  it('processes a followed repo fully, keeping its head', async () => {
    const { policy } = makePolicy({ followed: [FOLLOWED] });
    const ops = [{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'p1', cid: 'c', record: { text: 'news' } }];
    const { verifier, published, commitVerifier } = buildVerifier(policy, ops);
    await verifier.handleRawEvent(commitEnvelope(FOLLOWED, 4, [{ text: 'news' }], [{ action: 'create', path: 'app.bsky.feed.post/p1' }]));
    expect(commitVerifier.verifyCommit).toHaveBeenCalledWith(expect.anything(), undefined);
    expect(published.map((p) => p.event.commit.rkey)).toEqual(['p1']);
  });
});

// ---------------------------------------------------------------------------
// Local follow writes keep the allowlist current.
// ---------------------------------------------------------------------------

describe('local follow writes feed the allowlist', () => {
  it('records a follow on create and drops it on delete', async () => {
    const allowlist = new InMemoryAtIngressFollowAllowlist();
    const aliases = new Map<string, any>();
    const service = new DefaultCanonicalClientWriteService({
      projectionWorker: {
        onFollowCreated: vi.fn(async () => {
          aliases.set('follow-1', { canonicalRefId: 'follow-1', subjectDid: FOLLOWED, atUri: 'at://x', cid: 'c' });
        }),
        onFollowDeleted: vi.fn(async () => undefined),
      } as any,
      aliasStore: {
        getByCanonicalRefId: vi.fn(async (id: string) => aliases.get(id) ?? null),
        listByDid: vi.fn(async () => []),
      } as any,
      resultStore: { publishResult: vi.fn() } as any,
      identityRepo: { getByAtprotoDid: vi.fn(async () => null) } as any,
      followObserver: allowlist,
    });

    await service.applyClientMutation({
      clientMutationId: 'm1',
      canonicalAccountId: 'acct:alice',
      mutationType: 'follow_create',
      payload: { _bridgeCanonicalRefId: 'follow-1', subject: FOLLOWED },
      submittedAt: '2026-01-01T00:00:00.000Z',
      source: 'xrpc_client',
    } as any);
    expect(await allowlist.isFollowedOrPinned(FOLLOWED)).toBe(true);

    await service.applyClientMutation({
      clientMutationId: 'm2',
      canonicalAccountId: 'acct:alice',
      mutationType: 'follow_delete',
      payload: { _bridgeCanonicalRefId: 'follow-1' },
      submittedAt: '2026-01-01T00:00:01.000Z',
      source: 'xrpc_client',
    } as any);
    expect(await allowlist.isFollowedOrPinned(FOLLOWED)).toBe(false);
  });
});
