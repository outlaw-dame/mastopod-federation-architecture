/**
 * Test harness: the sidecar's whole hosted-account ATProto path wired to a fake Pod repository shard that speaks the
 * merged activity-pods internal HTTP API with real signed commits (fakePodRepoShard.ts).
 *
 * XRPC (Fastify) -> write gateway -> canonical client write service -> projection worker -> AtRepoCommitService ->
 * HttpPodRepoClient -> shard HTTP; reads: XRPC -> PodRepoClient -> shard HTTP.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { DefaultAtAccountResolver } from '../../auth/DefaultAtAccountResolver.js';
import { DefaultAtSessionService } from '../../auth/DefaultAtSessionService.js';
import { DefaultAtSessionTokenService } from '../../auth/DefaultAtSessionTokenService.js';
import type { AtPasswordVerifier } from '../../auth/AtSessionTypes.js';
import { SequencerFirehoseSubscriptionManager } from '../../firehose/AtFirehoseSubscriptionManager.js';
import { PodSequencerClient } from '../../firehose/PodSequencerClient.js';
import { DefaultHandleResolutionReader } from '../../identity/HandleResolutionReader.js';
import { DefaultAtProjectionWorker } from '../../projection/AtProjectionWorker.js';
import { DefaultAtProjectionPolicy } from '../../projection/AtProjectionPolicy.js';
import { DefaultEmbedBuilder } from '../../projection/serializers/EmbedBuilder.js';
import { DefaultFacetBuilder } from '../../projection/serializers/FacetBuilder.js';
import { DefaultFollowRecordSerializer } from '../../projection/serializers/FollowRecordSerializer.js';
import { DefaultImageEmbedBuilder } from '../../projection/serializers/ImageEmbedBuilder.js';
import { DefaultLikeRecordSerializer } from '../../projection/serializers/LikeRecordSerializer.js';
import { DefaultPostRecordSerializer } from '../../projection/serializers/PostRecordSerializer.js';
import { DefaultProfileRecordSerializer } from '../../projection/serializers/ProfileRecordSerializer.js';
import { DefaultRepostRecordSerializer } from '../../projection/serializers/RepostRecordSerializer.js';
import { DefaultStandardDocumentRecordSerializer } from '../../projection/serializers/StandardDocumentRecordSerializer.js';
import { DefaultVideoEmbedBuilder } from '../../projection/serializers/VideoEmbedBuilder.js';
import { InMemoryAtAliasStore } from '../../repo/AtAliasStore.js';
import { DefaultAtRecordRefResolver } from '../../repo/AtRecordRefResolver.js';
import { DefaultAtRkeyService } from '../../repo/AtRkeyService.js';
import { DefaultAtSubjectResolver } from '../../identity/AtSubjectResolver.js';
import { DefaultAtTargetAliasResolver } from '../../repo/AtTargetAliasResolver.js';
import { AtRepoCommitService } from '../../repo/AtRepoCommitService.js';
import { AtprotoRepositoryReadiness } from '../../repo/AtprotoRepositoryReadiness.js';
import { HttpPodRepoClient } from '../../repo/PodRepoClient.js';
import { parsePodRepoShardMap } from '../../repo/PodRepoShardMap.js';
import { FakePodRepoShard } from '../../repo/tests/fakePodRepoShard.js';
import { DefaultAtBlobStore } from '../../blob/AtBlobStore.js';
import { DefaultBlobReferenceMapper } from '../../blob/BlobReferenceMapper.js';
import { DefaultAtBlobUploadService } from '../../blob/AtBlobUploadService.js';
import { DefaultAtWriteGateway } from '../../writes/DefaultAtWriteGateway.js';
import { InMemoryAtWriteResultStore } from '../../writes/AtWriteResultStore.js';
import { DefaultAtWriteNormalizer } from '../../writes/DefaultAtWriteNormalizer.js';
import { DefaultAtWritePolicyGate } from '../../writes/DefaultAtWritePolicyGate.js';
import { DefaultCanonicalClientWriteService } from '../../writes/DefaultCanonicalClientWriteService.js';
import { registerAtXrpcRoutes, type AtXrpcFastifyBridgeOptions } from '../../xrpc/AtXrpcFastifyBridge.js';
import { DefaultAtXrpcServer, type AtXrpcServerDeps } from '../../xrpc/AtXrpcServer.js';
import type { AtBlockRelationService } from '../../blocks/AtBlockRelationService.js';
import type { AtLocalFollowObserver } from '../../ingress/AtIngressRelevancePolicy.js';
import type { EventPublisher } from '../../../core-domain/events/CoreIdentityEvents.js';
import type { IdentityBinding } from '../../../core-domain/identity/IdentityBinding.js';
import type { IdentityBindingRepository } from '../../../core-domain/identity/IdentityBindingRepository.js';

export const HARNESS_TOKEN = 'harness-internal-token-not-a-secret';
export const TEST_DID = 'did:plc:harnessaliceaaaaaaaaaaaa';
export const TEST_HANDLE = 'alice.test.pods';
export const TEST_CANONICAL_ID = 'https://pods.test/users/alice';
export const TEST_ACTOR_URI = 'https://pods.test/users/alice';
const TEST_CONTEXT_ID = 'pods.test';
export const TEST_PASSWORD = 'harness-password';
const AT_SESSION_SECRET = 'pod-repo-harness-secret-at-least-32chars';

export class InMemoryIdentityBindingRepository implements IdentityBindingRepository {
  private readonly store = new Map<string, IdentityBinding>();
  private readonly byDid = new Map<string, string>();
  private readonly byHandle = new Map<string, string>();
  private readonly byActor = new Map<string, string>();
  private readonly byWebId = new Map<string, string>();

  async getByCanonicalAccountId(id: string): Promise<IdentityBinding | null> {
    return this.store.get(id) ?? null;
  }

  async getByAtprotoDid(did: string): Promise<IdentityBinding | null> {
    const id = this.byDid.get(did);
    return id ? this.store.get(id) ?? null : null;
  }

  async getByAtprotoHandle(handle: string): Promise<IdentityBinding | null> {
    const id = this.byHandle.get(handle.toLowerCase());
    return id ? this.store.get(id) ?? null : null;
  }

  async findByHandle(handle: string): Promise<IdentityBinding | null> {
    return this.getByAtprotoHandle(handle);
  }

  async getByActivityPubActorUri(uri: string): Promise<IdentityBinding | null> {
    const id = this.byActor.get(uri);
    return id ? this.store.get(id) ?? null : null;
  }

  async getByWebId(webId: string): Promise<IdentityBinding | null> {
    const id = this.byWebId.get(webId);
    return id ? this.store.get(id) ?? null : null;
  }

  async getByContextAndUsername(contextId: string, username: string): Promise<IdentityBinding | null> {
    for (const binding of this.store.values()) {
      if (binding.contextId !== contextId) continue;
      const slug = binding.activityPubActorUri.split('/').filter(Boolean).pop();
      if (slug === username) return binding;
    }
    return null;
  }

  async create(binding: IdentityBinding): Promise<void> {
    this.write(binding);
  }

  async update(binding: IdentityBinding): Promise<void> {
    this.write(binding);
  }

  async upsert(binding: IdentityBinding): Promise<void> {
    this.write(binding);
  }

  async delete(id: string): Promise<boolean> {
    return this.store.delete(id);
  }

  async listByContext(contextId: string, limit = 100, offset = 0): Promise<IdentityBinding[]> {
    return [...this.store.values()].filter((binding) => binding.contextId === contextId).slice(offset, offset + limit);
  }

  async listByStatus(status: IdentityBinding['status'], limit = 100, offset = 0): Promise<IdentityBinding[]> {
    return [...this.store.values()].filter((binding) => binding.status === status).slice(offset, offset + limit);
  }

  async listWithPendingPlcUpdates(_limit = 100, _offset = 0): Promise<IdentityBinding[]> {
    return [];
  }

  async countByContext(contextId: string): Promise<number> {
    return [...this.store.values()].filter((binding) => binding.contextId === contextId).length;
  }

  async exists(id: string): Promise<boolean> {
    return this.store.has(id);
  }

  async didExists(did: string): Promise<boolean> {
    return this.byDid.has(did);
  }

  async handleExists(handle: string): Promise<boolean> {
    return this.byHandle.has(handle.toLowerCase());
  }

  async actorUriExists(uri: string): Promise<boolean> {
    return this.byActor.has(uri);
  }

  async getBatch(ids: string[]): Promise<Map<string, IdentityBinding>> {
    const result = new Map<string, IdentityBinding>();
    for (const id of ids) {
      const binding = this.store.get(id);
      if (binding) result.set(id, binding);
    }
    return result;
  }

  async transaction<T>(callback: (repo: IdentityBindingRepository) => Promise<T>): Promise<T> {
    return callback(this);
  }

  async health(): Promise<boolean> {
    return true;
  }

  private write(binding: IdentityBinding): void {
    this.store.set(binding.canonicalAccountId, binding);
    if (binding.atprotoDid) this.byDid.set(binding.atprotoDid, binding.canonicalAccountId);
    if (binding.atprotoHandle) this.byHandle.set(binding.atprotoHandle.toLowerCase(), binding.canonicalAccountId);
    if (binding.activityPubActorUri) this.byActor.set(binding.activityPubActorUri, binding.canonicalAccountId);
    if (binding.webId) this.byWebId.set(binding.webId, binding.canonicalAccountId);
  }
}


export interface PublishedEvent {
  topic: string;
  event: Record<string, unknown>;
}

export interface PodRepoHarness {
  app: FastifyInstance;
  shard: FakePodRepoShard;
  podRepo: HttpPodRepoClient;
  readiness: AtprotoRepositoryReadiness;
  aliasStore: InMemoryAtAliasStore;
  identityRepo: InMemoryIdentityBindingRepository;
  projectionWorker: DefaultAtProjectionWorker;
  writeGateway: DefaultAtWriteGateway;
  accountResolver: DefaultAtAccountResolver;
  events: PublishedEvent[];
  createAccessJwt: () => Promise<string>;
  close: () => Promise<void>;
}

export function testBinding(overrides: Partial<IdentityBinding> = {}): IdentityBinding {
  const now = new Date().toISOString();
  return {
    canonicalAccountId: TEST_CANONICAL_ID,
    contextId: TEST_CONTEXT_ID,
    webId: TEST_CANONICAL_ID,
    activityPubActorUri: TEST_ACTOR_URI,
    atprotoDid: TEST_DID,
    atprotoHandle: TEST_HANDLE,
    atprotoSource: 'local',
    atprotoManaged: true,
    canonicalDidMethod: 'did:plc',
    atprotoPdsEndpoint: null,
    apSigningKeyRef: 'https://pods.test/keys/ap-signing',
    atSigningKeyRef: 'https://pods.test/keys/at-signing',
    atRotationKeyRef: 'https://pods.test/keys/at-rotation',
    plc: {
      opCid: null,
      rotationKeyRef: 'https://pods.test/keys/at-rotation',
      plcUpdateState: null,
      lastSubmittedAt: null,
      lastConfirmedAt: null,
      lastError: null,
    },
    didWeb: null,
    accountLinks: { apAlsoKnownAs: [], atAlsoKnownAs: [], relMe: [], webIdSameAs: [], webIdAccounts: [] },
    status: 'active',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as IdentityBinding;
}

export async function buildPodRepoHarness(
  options: {
    createRepo?: boolean;
    shardToken?: string;
    followObserver?: AtLocalFollowObserver;
    blockRelations?: (identityRepo: IdentityBindingRepository) => AtBlockRelationService;
    /** Another account than Alice, for example one whose DID a real directory knows. */
    binding?: Partial<IdentityBinding> & { atprotoDid: string; atprotoHandle: string };
    /** More of the server than repositories and sessions. */
    xrpc?: (parts: { identityRepo: InMemoryIdentityBindingRepository }) => Partial<AtXrpcServerDeps>;
    bridge?: (parts: {
      identityRepo: InMemoryIdentityBindingRepository;
      shard: FakePodRepoShard;
    }) => Partial<AtXrpcFastifyBridgeOptions>;
  } = {},
): Promise<PodRepoHarness> {
  const shard = await FakePodRepoShard.start(options.shardToken ?? HARNESS_TOKEN);
  const binding = testBinding(options.binding);
  const did = binding.atprotoDid!;
  const handle = binding.atprotoHandle!;
  if (options.createRepo !== false) await shard.createRepo(did);

  const identityRepo = new InMemoryIdentityBindingRepository();
  await identityRepo.create(binding);
  const aliasStore = new InMemoryAtAliasStore();
  const events: PublishedEvent[] = [];
  const eventPublisher: EventPublisher = {
    publish: async (topic: string, event: unknown) => {
      events.push({ topic, event: JSON.parse(JSON.stringify(event)) as Record<string, unknown> });
    },
    publishBatch: async () => {},
  } as EventPublisher;

  const podRepo = new HttpPodRepoClient({
    shardMap: parsePodRepoShardMap(JSON.stringify({ 0: { vshards: '00-ff', url: shard.url } })),
    token: HARNESS_TOKEN,
    backoffBaseMs: 1,
    backoffMaxMs: 2,
  });
  const readiness = new AtprotoRepositoryReadiness(podRepo, { readyTtlMs: 0, notReadyTtlMs: 0 });
  const { followObserver } = options;
  const blockObserver = options.blockRelations?.(identityRepo);
  const commitService = new AtRepoCommitService(podRepo, aliasStore, eventPublisher, readiness, {
    ...(followObserver ? { follows: followObserver } : {}),
    ...(blockObserver ? { blocks: blockObserver } : {}),
  });

  const passwordVerifier: AtPasswordVerifier = {
    verify: async (_canonicalAccountId, password) => {
      if (password !== TEST_PASSWORD) {
        const error = new Error('Invalid credentials') as Error & { status?: number; code?: string };
        error.status = 401;
        error.code = 'AUTH_FAILED';
        throw error;
      }
      return 'full';
    },
  };
  const tokenService = new DefaultAtSessionTokenService({ secret: AT_SESSION_SECRET });
  const accountResolver = new DefaultAtAccountResolver(identityRepo);
  const sessionService = new DefaultAtSessionService(accountResolver, passwordVerifier, tokenService);
  const blobUploadService = new DefaultAtBlobUploadService(new DefaultAtBlobStore(), new DefaultBlobReferenceMapper());
  const attachmentMediaResolver = { resolveMedia: async () => null };

  const projectionWorker = new DefaultAtProjectionWorker(
    new DefaultAtProjectionPolicy(),
    identityRepo,
    commitService,
    new DefaultProfileRecordSerializer(),
    new DefaultPostRecordSerializer(),
    new DefaultStandardDocumentRecordSerializer(),
    new DefaultAtRkeyService(),
    aliasStore,
    eventPublisher,
    {
      mediaResolver: { resolveAvatarBlob: async () => null, resolveBannerBlob: async () => null },
      facetBuilder: new DefaultFacetBuilder(),
      embedBuilder: new DefaultEmbedBuilder(
        new DefaultImageEmbedBuilder(blobUploadService, attachmentMediaResolver as never),
        new DefaultVideoEmbedBuilder(blobUploadService, attachmentMediaResolver as never),
      ),
      recordRefResolver: new DefaultAtRecordRefResolver(aliasStore),
      subjectResolver: new DefaultAtSubjectResolver(identityRepo),
      targetAliasResolver: new DefaultAtTargetAliasResolver(aliasStore),
      followSerializer: new DefaultFollowRecordSerializer(),
      likeSerializer: new DefaultLikeRecordSerializer(),
      repostSerializer: new DefaultRepostRecordSerializer(),
    },
  );

  const resultStore = new InMemoryAtWriteResultStore();
  const writeService = new DefaultCanonicalClientWriteService({
    projectionWorker,
    aliasStore,
    resultStore,
    identityRepo,
    ...(followObserver ? { followObserver } : {}),
    ...(blockObserver ? { blockObserver } : {}),
  });
  const writeGateway = new DefaultAtWriteGateway({
    normalizer: new DefaultAtWriteNormalizer(),
    policyGate: new DefaultAtWritePolicyGate(identityRepo, aliasStore),
    writeService,
    resultStore,
  });

  const handleResolutionReader = new DefaultHandleResolutionReader(identityRepo);
  const xrpcServer = new DefaultAtXrpcServer({
    podRepo,
    repoReadiness: readiness,
    handleResolutionReader,
    firehoseSubscriptions: new SequencerFirehoseSubscriptionManager(new PodSequencerClient({ podRepo, shardId: '0' })),
    identityRepo,
    serverConfig: { hostname: 'localhost', inviteCodeRequired: false, acceptsNewAccounts: false },
    sessionService,
    accountResolver,
    passwordVerifier,
    writeGateway,
    ...options.xrpc?.({ identityRepo }),
  });

  const app = Fastify({ logger: false });
  registerAtXrpcRoutes(app, { xrpcServer, sessionService, ...options.bridge?.({ identityRepo, shard }) });
  await app.ready();

  return {
    app,
    shard,
    podRepo,
    readiness,
    aliasStore,
    identityRepo,
    projectionWorker,
    writeGateway,
    accountResolver,
    events,
    createAccessJwt: async () =>
      tokenService.mintAccessToken({
        canonicalAccountId: TEST_CANONICAL_ID,
        did,
        handle,
        scope: 'full',
      }),
    close: async () => {
      await app.close();
      await shard.close();
    },
  };
}
