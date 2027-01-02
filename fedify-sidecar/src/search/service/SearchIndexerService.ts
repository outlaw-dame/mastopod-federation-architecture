/**
 * Dedicated public search projection consumer.
 *
 * OS4 designates this TypeScript projector as the canonical Redpanda -> public
 * search ingestion path. OS4b opportunistically batches only consecutive AP
 * Create/Note projections already present in the same Kafka batch. No timer is
 * introduced: low-volume events are processed immediately, while high-volume
 * batches use the measured 100-document OpenSearch bulk knee.
 */

import { Kafka, Consumer, Producer, EachBatchPayload, IHeaders, logLevel } from 'kafkajs';
import { HttpAtIdentityResolver } from '../../at-adapter/ingress/HttpAtIdentityResolver.js';
import { parsePublicHttpUrl, safeGet } from '../../utils/safeHttp.js';
import { Client as OpenSearchNativeClient } from '@opensearch-project/opensearch';
import { openSearchClientOptions, readOpenSearchTransportConfig, type OpenSearchTransportConfig } from './OpenSearchTransport.js';
import { logger } from '../../utils/logger.js';
import { resolveSearchBackend, type SearchBackend } from '../../config/v6-config.js';
import { ApSearchProjector } from '../projectors/ApSearchProjector.js';
import {
  AtSearchProjector,
  InMemoryAtSearchConsentStore,
  type AtSearchConsentStore,
} from '../projectors/AtSearchProjector.js';
import { PublicContentBatchError, PublicContentIndexWriter } from '../writer/PublicContentIndexWriter.js';
import { InMemoryRemovalMarkerStore, RedisRemovalMarkerStore } from '../writer/RemovalMarkerStore.js';
import { PublicAuthorIndexWriter } from '../writer/PublicAuthorIndexWriter.js';
import { DefaultOpenSearchClient, DefaultOpenSearchAuthorClient, OpenSearchBulkItemError, OpenSearchIncompleteOperationError } from '../writer/OpenSearchClient.js';
import { DefaultSearchDedupService } from '../aliases/SearchDedupService.js';
import { HttpBridgedOriginLocator } from '../aliases/BridgedOriginLocator.js';
import { BridgedOriginPuller } from '../aliases/BridgedOriginPull.js';
import { InMemoryBridgedCopyStore, RedisBridgedCopyStore } from '../aliases/BridgedCopyStore.js';
import { fetchRemoteActivityPubDocument } from '../../federation/fep8fcf/RemoteKeyDocumentFetcher.js';
import {
  InMemorySearchDocAliasCache,
  RedisSearchDocAliasCache,
  type SearchDocAliasCache,
} from '../writer/SearchDocAliasCache.js';
import { SearchEventBus } from './SearchEventBus.js';
import { collectApFirehoseEvents, type CollectedSearchEvent } from './ApSearchProjectionCollector.js';
import { collectAtIngressEvents, isBatchableAtIngressEvent } from './AtSearchProjectionCollector.js';
import {
  HttpStandardSitePublicationFetcher,
  InMemoryStandardSitePublicationStore,
  RedisStandardSitePublicationStore,
  type StandardSitePublicationFetcher,
} from '../projectors/StandardSiteProjection.js';
import type { IdentityAliasResolver, ResolvedIdentity } from '../identity/IdentityAliasResolver.js';
import type {
  SearchPublicUpsertV1,
  SearchPublicDeleteV1,
  SearchPublicDeleteByAuthorV1,
  SearchAuthorUpsertV1,
  SearchAuthorDeleteV1,
} from '../events/SearchEvents.js';
import { OutboxIntentDeduper, extractOutboxIntentId } from '../../utils/OutboxIntentDeduper.js';
import { normalizePublicSearchConsent } from '../../utils/searchConsent.js';
import { ensureRedpandaCompressionCodec } from '../../streams/kafka-compression.js';
import { packChangeFromActivity, packChangeFromAtCommit, type PackChange } from '../../discovery/PackIndex.js';

export interface SearchIndexerServiceConfig extends OpenSearchTransportConfig {
  brokers: string[];
  clientId: string;
  groupId: string;
  firehoseTopic: string;
  tombstoneTopic: string;
  /**
   * Verified remote ATProto events (relay intake / Jetstream). Indexed into
   * the same public-content index as ActivityPub so both protocols are
   * searchable; null turns AT indexing off (SEARCH_INDEXER_AT_ENABLED=false).
   */
  atIngressTopic?: string | null;
  /** Local ATProto repo commits; null to skip. */
  atCommitTopic?: string | null;
  dlqTopic: string;
  searchBackend: SearchBackend;
  redis: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, ...args: Array<string | number>): Promise<unknown>;
    del?(key: string): Promise<unknown>;
  } | null;
  backpressureRetryDelayMs: number;
  maxProcessingAttempts: number;
  maxBatchSize: number;
  outboxIntentDedupTtlSec: number;
  /**
   * Look up a standard.site publication we never saw on the firehose at its
   * author's PDS, so the article gets its link. On by default;
   * SEARCH_STANDARD_SITE_PUBLICATION_FETCH=false turns it off.
   */
  standardSitePublicationFetch?: boolean;
  /**
   * Trace Bridgy Fed copies to their originals over the network (DID documents,
   * the original's own server) and pull an original that a copy beat here.
   * On by default; false keeps copies folding only where the copy names its
   * original outright (Bluesky posts bridged to the fediverse).
   */
  bridgedCopyTracing?: boolean;
  /** Tests: replaces the PDS lookup. */
  standardSitePublicationFetcher?: StandardSitePublicationFetcher;
  /**
   * Public starter packs and collections, indexed for interest matching (discovery/PackIndex): ActivityPub
   * FeaturedCollections from the firehose topic and ATProto starterpack records from the AT ingress topic.
   * Null leaves packs out.
   */
  packIndex?: { apply(change: PackChange): Promise<void> } | null;
  /** Looks at public posts for links to packs nobody announces (discovery/PackLinks). Never throws or waits. */
  packLinks?: { observeActivity(activity: unknown): void } | null;
}

class PassThroughIdentityAliasResolver implements IdentityAliasResolver {
  async resolveByCanonicalId(canonicalId: string): Promise<ResolvedIdentity> { return { canonicalId }; }
  async resolveByApUri(apUri: string): Promise<ResolvedIdentity> { return { apUri }; }
  async resolveByAtDid(did: string): Promise<ResolvedIdentity> { return { atDid: did }; }
}

type KafkaBatchMessage = EachBatchPayload['batch']['messages'][number];

/**
 * Milliseconds from the oldest record's Redpanda timestamp to `now`, or null
 * when no record carries a usable timestamp. Negative skew counts as zero.
 */
export function maxRecordLagMs(messages: Array<{ timestamp?: string }>, now: number): number | null {
  let oldest = Number.POSITIVE_INFINITY;
  for (const message of messages) {
    const ts = Number(message.timestamp);
    if (Number.isFinite(ts) && ts > 0 && ts < oldest) oldest = ts;
  }
  return Number.isFinite(oldest) ? Math.max(0, now - oldest) : null;
}

// Only classified backend failures retain the source offset indefinitely. Unknown
// projection errors keep the existing governed poison-record policy.
function isOpenSearchAvailabilityFailure(error: unknown): boolean {
  for (let depth = 0; depth < 4; depth++) {
    if (error instanceof PublicContentBatchError) {
      if (error.causeValue === undefined && error.message === 'OpenSearch bulk result cardinality mismatch') return true;
      error = error.causeValue;
      continue;
    }
    if (error instanceof OpenSearchIncompleteOperationError) return true;
    if (error instanceof OpenSearchBulkItemError) {
      if (availabilityStatus(error.statusCode)) return true;
      error = error.detail;
      continue;
    }
    if (typeof error !== 'object' || error === null) return false;
    const detail = error as Record<string, unknown>;
    if (typeof detail['name'] === 'string' && ['ConnectionError', 'TimeoutError', 'NoLivingConnectionsError'].includes(detail['name'])) return true;
    if (detail['name'] === 'ResponseError') {
      const meta = detail['meta'] as Record<string, unknown> | undefined;
      if (availabilityStatus(meta?.['statusCode'])) return true;
      const body = meta?.['body'] as Record<string, unknown> | undefined;
      error = body?.['error'];
      continue;
    }
    if (typeof detail['type'] === 'string' && [
      'no_shard_available_action_exception', 'unavailable_shards_exception',
      'cluster_block_exception', 'circuit_breaking_exception', 'es_rejected_execution_exception',
      'index_not_found_exception', 'cluster_manager_not_discovered_exception',
      'master_not_discovered_exception', 'security_exception',
    ].includes(detail['type'])) return true;
    error = detail['caused_by'];
  }
  return false;
}

function availabilityStatus(status: unknown): boolean {
  return typeof status === 'number' && Number.isInteger(status)
    && (status === 401 || status === 403 || status === 408 || status === 429 || (status >= 500 && status <= 599));
}

interface ContentPlan {
  message: KafkaBatchMessage;
  raw: string;
  retryKey: string;
  outboxIntentId?: string;
  upsert?: SearchPublicUpsertV1;
  alreadyCompleted?: boolean;
  event?: Record<string, unknown>;
}

export class SearchIndexerService {
  private readonly config: SearchIndexerServiceConfig;
  private readonly kafka: Kafka;
  private readonly consumer: Consumer;
  private readonly producer: Producer;
  /** The configured Redpanda codec, used for the DLQ like every other sidecar producer. */
  private readonly compression: ReturnType<typeof ensureRedpandaCompressionCodec>;
  private readonly bus: SearchEventBus;
  private readonly projector: ApSearchProjector;
  private readonly atProjector: AtSearchProjector;
  private readonly atConsentStore: AtSearchConsentStore;
  private readonly identityResolver: IdentityAliasResolver;
  private readonly writer: PublicContentIndexWriter;
  private readonly authorWriter: PublicAuthorIndexWriter;
  private readonly contentStore: DefaultOpenSearchClient;
  private readonly authorStore: DefaultOpenSearchAuthorClient;
  /**
   * Completion markers are scoped per source topic. The outbox intent worker
   * publishes a public lifecycle Delete to both the firehose and the tombstone
   * topic under the same outboxIntentId, and the firehose copy is a projection
   * no-op. A marker shared across topics would let a firehose completion
   * suppress the paired tombstone and leave deleted content searchable.
   * The firehose keeps the original key prefix so markers written before this
   * split remain valid; tombstones use their own prefix.
   */
  private readonly outboxIntentDeduper: OutboxIntentDeduper;
  private readonly tombstoneOutboxIntentDeduper: OutboxIntentDeduper;
  private readonly processingAttempts = new Map<string, number>();
  private availabilityRetry: { key: string; attempts: number } | null = null;
  private isRunning = false;
  private backpressureActive = false;

  constructor(config: SearchIndexerServiceConfig, identityResolver?: IdentityAliasResolver) {
    // Validate programmatic callers as well as the environment entry point.
    if (config.searchBackend !== 'opensearch') throw new Error('Search indexer requires the OpenSearch runtime');
    this.config = config;
    this.identityResolver = identityResolver ?? new PassThroughIdentityAliasResolver();
    this.compression = ensureRedpandaCompressionCodec();
    this.kafka = new Kafka({ clientId: config.clientId, brokers: config.brokers, logLevel: logLevel.WARN });
    this.consumer = this.kafka.consumer({ groupId: config.groupId });
    this.producer = this.kafka.producer();

    const osNative = new OpenSearchNativeClient(openSearchClientOptions(config));
    this.contentStore = new DefaultOpenSearchClient(osNative);
    this.authorStore = new DefaultOpenSearchAuthorClient(osNative);

    const aliasCache: SearchDocAliasCache = config.redis
      ? new RedisSearchDocAliasCache(config.redis)
      : new InMemorySearchDocAliasCache();
    const dedupService = new DefaultSearchDedupService(
      aliasCache,
      async (docId) => (await this.contentStore.get(docId)) !== null,
    );
    this.outboxIntentDeduper = new OutboxIntentDeduper({
      prefix: 'search:completed-outbox-intent:v1',
      ttlSeconds: config.outboxIntentDedupTtlSec,
      store: config.redis,
    });
    this.tombstoneOutboxIntentDeduper = new OutboxIntentDeduper({
      prefix: 'search:completed-outbox-intent:tombstone:v1',
      ttlSeconds: config.outboxIntentDedupTtlSec,
      store: config.redis,
    });

    this.bus = new SearchEventBus();
    const bridged = config.bridgedCopyTracing === false ? null : createBridgedCopyTracing(() => ({
      projectAtPost: async ({ did, uri, rkey, cid, record }) => {
        await this.atProjector.onAtCommitEvent({
          did,
          canonicalAccountId: '',
          rev: '',
          commitCid: '',
          prevCommitCid: null,
          repoVersion: 3,
          ops: [{ action: 'create', collection: 'app.bsky.feed.post', rkey, uri, ...(cid ? { cid } : {}), record }],
          emittedAt: new Date().toISOString(),
        }, 'remote');
      },
      projectApOriginRead: async ({ object, objectId, authorUri }) => {
        await this.projector.onApFirehoseEvent({
          origin: 'remote',
          activity: { id: 'urn:fedify-sidecar:origin-fetch:bridged-copy', type: 'Create', actor: authorUri, object },
          meta: { originFetch: { objectId, authorUri, fetchedAt: Date.now(), via: 'bridged-copy' } },
        });
      },
    }));
    const copyStore = config.redis ? new RedisBridgedCopyStore(config.redis) : new InMemoryBridgedCopyStore();
    const removals = config.redis ? new RedisRemovalMarkerStore(config.redis) : new InMemoryRemovalMarkerStore();
    this.writer = new PublicContentIndexWriter(this.contentStore, aliasCache, dedupService, { ...(bridged ?? {}), copyStore }, removals);
    this.bus.on('search.public.upsert.v1', async (payload) => { await this.writer.onUpsert(payload as SearchPublicUpsertV1); });
    this.bus.on('search.public.delete.v1', async (payload) => { await this.writer.onDelete(payload as SearchPublicDeleteV1); });
    this.authorWriter = new PublicAuthorIndexWriter(this.authorStore);
    this.bus.on('search.public.delete-by-author.v1', async (payload) => { await this.writer.onDeleteByAuthor(payload as SearchPublicDeleteByAuthorV1); });
    this.bus.on('search.public.delete-by-publication.v1', async (payload) => { await this.writer.onDeleteByPublication(payload as { publicationUri: string }); });
    this.bus.on('search.author.upsert.v1', async (payload) => { await this.authorWriter.onUpsert(payload as SearchAuthorUpsertV1); });
    this.bus.on('search.author.delete.v1', async (payload) => { await this.authorWriter.onDelete(payload as SearchAuthorDeleteV1); });
    this.projector = new ApSearchProjector(this.identityResolver, this.bus);
    this.atConsentStore = config.redis
      ? new RedisAtSearchConsentStore(config.redis)
      : new InMemoryAtSearchConsentStore();
    this.atProjector = new AtSearchProjector(
      this.identityResolver,
      this.bus,
      this.atConsentStore,
      config.redis ? new RedisStandardSitePublicationStore(config.redis) : new InMemoryStandardSitePublicationStore(),
      config.standardSitePublicationFetcher
        ?? (config.standardSitePublicationFetch === false ? undefined : createStandardSitePublicationFetcher()),
    );
  }

  private subscribedTopics(): string[] {
    const topics = [this.config.firehoseTopic, this.config.tombstoneTopic];
    for (const topic of [this.config.atIngressTopic, this.config.atCommitTopic]) {
      if (topic && !topics.includes(topic)) topics.push(topic);
    }
    return topics;
  }

  private isAtIngressTopic(topic: string): boolean {
    return !!this.config.atIngressTopic && topic === this.config.atIngressTopic;
  }

  private isAtCommitTopic(topic: string): boolean {
    return !!this.config.atCommitTopic && topic === this.config.atCommitTopic;
  }

  async initialize(): Promise<void> {
    await this.contentStore.initializeIndex();
    await this.authorStore.initializeIndex();
    logger.info('[SearchIndexerService] Search backend initialized', { backend: this.config.searchBackend });
  }

  async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    await this.producer.connect();
    await this.consumer.connect();
    await this.consumer.subscribe({ topics: this.subscribedTopics(), fromBeginning: false });
    await this.consumer.run({
      eachBatchAutoResolve: false,
      eachBatch: async (payload: EachBatchPayload) => { await this.processBatch(payload); },
    });
    logger.info('[SearchIndexerService] Started', {
      firehoseTopic: this.config.firehoseTopic,
      tombstoneTopic: this.config.tombstoneTopic,
      atIngressTopic: this.config.atIngressTopic ?? null,
      atCommitTopic: this.config.atCommitTopic ?? null,
      dlqTopic: this.config.dlqTopic,
      groupId: this.config.groupId,
      backend: this.config.searchBackend,
      maxProcessingAttempts: this.config.maxProcessingAttempts,
      maxBatchSize: this.config.maxBatchSize,
    });
  }

  /** A provider moderator's takedown: the post leaves search at once, whoever wrote it. */
  async removeForModeration(stableDocId: string): Promise<void> {
    await this.writer.onDelete({
      stableDocId,
      reason: 'moderation',
      deleteMode: 'hard',
      deletedAt: new Date().toISOString(),
    });
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.isRunning = false;
    await this.consumer.disconnect();
    await this.producer.disconnect();
    logger.info('[SearchIndexerService] Stopped');
  }

  private completionDeduperFor(topic: string): OutboxIntentDeduper {
    return topic === this.config.tombstoneTopic
      ? this.tombstoneOutboxIntentDeduper
      : this.outboxIntentDeduper;
  }

  private async markCompleted(topic: string, outboxIntentId: string | undefined): Promise<void> {
    if (!outboxIntentId) return;
    await this.completionDeduperFor(topic).claim(outboxIntentId);
  }

  private async processBatch(payload: EachBatchPayload): Promise<void> {
    const { batch, isRunning, isStale } = payload;
    let cursor = 0;

    while (cursor < batch.messages.length) {
      if (!isRunning() || isStale() || this.backpressureActive) return;
      const message = batch.messages[cursor]!;

      if (this.canUseContentBatch(batch.topic, message)) {
        const group: KafkaBatchMessage[] = [];
        while (
          cursor + group.length < batch.messages.length &&
          group.length < this.config.maxBatchSize &&
          this.canUseContentBatch(batch.topic, batch.messages[cursor + group.length]!)
        ) {
          group.push(batch.messages[cursor + group.length]!);
        }

        const result = await this.processContentGroup(group, payload);
        cursor += Math.max(1, result.processed);
        if (result.halted) return;
        continue;
      }

      const halted = await this.processSingleMessage(message, payload);
      cursor += 1;
      if (halted) return;
    }
  }

  private canUseContentBatch(topic: string, message: KafkaBatchMessage): boolean {
    if (this.config.maxBatchSize < 2) return false;
    const isAp = topic === this.config.firehoseTopic;
    const isAt = this.isAtIngressTopic(topic);
    if (!isAp && !isAt) return false;
    const raw = message.value?.toString();
    if (!raw) return false;
    try {
      const source = JSON.parse(raw) as any;
      if (isAt) return isBatchableAtIngressEvent(source);
      const activity = source?.activity;
      if (activity?.type === 'Create') return ApSearchProjector.ANNOUNCE_OBJECT_TYPES.has(activity?.object?.type);
      // Tier 2 hydrated relay Announce: projects to exactly one content upsert, like Create/Note.
      return activity?.type === 'Announce'
        && Boolean(source?.meta?.relayHydration)
        && ApSearchProjector.ANNOUNCE_OBJECT_TYPES.has(activity?.object?.type);
    } catch {
      return false;
    }
  }

  /** Projection for one batchable message, captured before any side effect. */
  private collectContentProjection(topic: string, event: Record<string, unknown>): Promise<CollectedSearchEvent[]> {
    return this.isAtIngressTopic(topic)
      ? collectAtIngressEvents(this.identityResolver, event, this.atConsentStore)
      : collectApFirehoseEvents(this.identityResolver, event);
  }

  private async processContentGroup(
    messages: KafkaBatchMessage[],
    payload: EachBatchPayload,
  ): Promise<{ processed: number; halted: boolean }> {
    const plans: ContentPlan[] = [];
    let planningFailure: { index: number; raw: string; retryKey: string; error: unknown } | null = null;
    const planStartedAt = Date.now();

    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]!;
      const raw = message.value?.toString() ?? '';
      const retryKey = `${payload.batch.topic}:${payload.batch.partition}:${message.offset}`;
      try {
        const event = JSON.parse(raw) as Record<string, unknown>;
        const outboxIntentId = extractOutboxIntentId(
          event,
          message.headers as Record<string, Buffer | string | undefined> | undefined,
        );

        if (
          outboxIntentId
          && await this.runWithHeartbeat(
            () => this.completionDeduperFor(payload.batch.topic).has(outboxIntentId),
            payload,
          )
        ) {
          plans.push({ message, raw, retryKey, outboxIntentId, alreadyCompleted: true });
          continue;
        }

        const consent = normalizePublicSearchConsent((event['meta'] as any)?.searchConsent);
        if (consent?.isPublic === false && consent.hashtagDiscoverable !== true) {
          plans.push({ message, raw, retryKey, outboxIntentId, event });
          await payload.heartbeat();
          continue;
        }

        const projected = await this.runWithHeartbeat(
          () => this.collectContentProjection(payload.batch.topic, event),
          payload,
        );
        if (projected.length === 0) {
          plans.push({ message, raw, retryKey, outboxIntentId, event });
          continue;
        }
        if (projected.length !== 1 || projected[0]!.topic !== 'search.public.upsert.v1') {
          throw new Error('Batched content event produced a non-batchable search projection');
        }
        plans.push({
          message,
          raw,
          retryKey,
          outboxIntentId,
          upsert: projected[0]!.event as SearchPublicUpsertV1,
          event,
        });
      } catch (error) {
        planningFailure = { index: i, raw, retryKey, error };
        break;
      }
    }

    const plannedCount = planningFailure ? planningFailure.index : plans.length;
    const upsertPlanIndexes: number[] = [];
    const upserts: SearchPublicUpsertV1[] = [];
    for (let i = 0; i < plannedCount; i++) {
      if (plans[i]!.upsert) {
        upsertPlanIndexes.push(i);
        upserts.push(plans[i]!.upsert!);
      }
    }

    let failedPlanIndex: number | null = null;
    let batchError: unknown;
    if (upserts.length > 0) {
      try {
        const writeStartedAt = Date.now();
        await this.runWithHeartbeat(() => this.writer.onUpsertBatch(upserts), payload);
        const writtenAt = Date.now();
        logger.info('[SearchIndexerService] Applied OpenSearch content batch', {
          contentBatchSize: upserts.length,
          topic: payload.batch.topic,
          partition: payload.batch.partition,
          // Where the time goes, from Redpanda's record time to the write:
          // lagMs covers the oldest record in the group, planMs the
          // projection and dedupe reads, writeMs the OpenSearch bulk call.
          lagMs: maxRecordLagMs(upsertPlanIndexes.map((i) => plans[i]!.message), writtenAt),
          planMs: writeStartedAt - planStartedAt,
          writeMs: writtenAt - writeStartedAt,
        });
      } catch (error) {
        batchError = error;
        const failedUpsertIndex = error instanceof PublicContentBatchError ? error.failedIndex : 0;
        failedPlanIndex = upsertPlanIndexes[Math.max(0, Math.min(failedUpsertIndex, upsertPlanIndexes.length - 1))] ?? 0;
      }
    }

    const successLimit = failedPlanIndex == null ? plannedCount : failedPlanIndex;
    for (let i = 0; i < successLimit; i++) {
      try {
        await this.finalizePlan(plans[i]!, payload);
      } catch (error) {
        const halted = await this.handleFailure(plans[i]!.message, plans[i]!.raw, plans[i]!.retryKey, error, payload);
        return { processed: i + (halted ? 0 : 1), halted };
      }
    }

    if (failedPlanIndex != null) {
      const failedPlan = plans[failedPlanIndex]!;
      const halted = await this.handleFailure(
        failedPlan.message,
        failedPlan.raw,
        failedPlan.retryKey,
        batchError,
        payload,
      );
      return { processed: failedPlanIndex + (halted ? 0 : 1), halted };
    }

    if (planningFailure) {
      const failedMessage = messages[planningFailure.index]!;
      const halted = await this.handleFailure(
        failedMessage,
        planningFailure.raw,
        planningFailure.retryKey,
        planningFailure.error,
        payload,
      );
      return { processed: plannedCount + (halted ? 0 : 1), halted };
    }

    return { processed: plannedCount, halted: false };
  }

  /** A pack index failure is logged and never holds up search. */
  private async indexPack(change: PackChange | null): Promise<void> {
    if (!change || !this.config.packIndex) return;
    try {
      await this.config.packIndex.apply(change);
    } catch (error) {
      logger.warn('[SearchIndexerService] Starter pack index update failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async runWithHeartbeat<T>(work: () => Promise<T>, payload: EachBatchPayload): Promise<T> {
    let heartbeatError: unknown;
    const timer = setInterval(() => {
      void payload.heartbeat().catch((error) => {
        heartbeatError ??= error;
      });
    }, 3_000);
    try {
      const result = await work();
      if (heartbeatError) throw heartbeatError;
      await payload.heartbeat();
      return result;
    } finally {
      clearInterval(timer);
    }
  }

  private async finalizePlan(plan: ContentPlan, payload: EachBatchPayload): Promise<void> {
    if (!plan.alreadyCompleted) {
      if (plan.event && payload.batch.topic === this.config.firehoseTopic) this.observePackLinks(plan.event);
      await this.markCompleted(payload.batch.topic, plan.outboxIntentId);
    }
    payload.resolveOffset(plan.message.offset);
    this.processingAttempts.delete(plan.retryKey);
    if (this.availabilityRetry?.key === plan.retryKey) this.availabilityRetry = null;
    await payload.heartbeat();
  }

  /** A post that Tier 2 fetched for a relay's bare Announce counts like the Create it stands for. */
  private observePackLinks(event: Record<string, unknown>): void {
    const activity = event['activity'] as Record<string, unknown> | null | undefined;
    const hydrated = activity?.['type'] === 'Announce' && Boolean((event['meta'] as any)?.relayHydration);
    this.config.packLinks?.observeActivity(hydrated ? { ...activity, type: 'Create' } : activity);
  }

  private async processSingleMessage(message: KafkaBatchMessage, payload: EachBatchPayload): Promise<boolean> {
    const { batch, resolveOffset, heartbeat } = payload;
    const retryKey = `${batch.topic}:${batch.partition}:${message.offset}`;
    let raw: string | undefined;
    let outboxIntentId: string | undefined;

    try {
      raw = message.value?.toString();
      if (!raw) {
        resolveOffset(message.offset);
        this.processingAttempts.delete(retryKey);
        if (this.availabilityRetry?.key === retryKey) this.availabilityRetry = null;
        return false;
      }

      const event = JSON.parse(raw) as Record<string, unknown>;
      outboxIntentId = extractOutboxIntentId(
        event,
        message.headers as Record<string, Buffer | string | undefined> | undefined,
      );

      if (outboxIntentId && await this.completionDeduperFor(batch.topic).has(outboxIntentId)) {
        logger.debug('[SearchIndexerService] Skipping completed local outbox intent replay', {
          outboxIntentId, topic: batch.topic, partition: batch.partition, offset: message.offset,
        });
        resolveOffset(message.offset);
        this.processingAttempts.delete(retryKey);
      if (this.availabilityRetry?.key === retryKey) this.availabilityRetry = null;
        await heartbeat();
        return false;
      }

      if (batch.topic === this.config.tombstoneTopic) {
        await this.projector.onApTombstoneEvent(event);
        await this.indexPack(packRemovalFromTombstone(event));
      } else if (this.isAtIngressTopic(batch.topic)) {
        await this.atProjector.onAtIngressEvent(event as any);
        await this.indexPack(packChangeFromAtIngress(event));
      } else if (this.isAtCommitTopic(batch.topic)) {
        // Our own accounts' starterpack records are left to the ActivityPub side, where the pack has its topic.
        await this.atProjector.onAtCommitEvent(event as any, 'local');
      } else {
        // Actor consent updates must reach the projector even when the
        // event is not indexable: they may remove prior public documents.
        await this.projector.onApFirehoseEvent(event);
        await this.indexPack(packChangeFromActivity(event['activity'], Date.now()));
        this.observePackLinks(event);
      }

      await this.markCompleted(batch.topic, outboxIntentId);
      resolveOffset(message.offset);
      this.processingAttempts.delete(retryKey);
      if (this.availabilityRetry?.key === retryKey) this.availabilityRetry = null;
      await heartbeat();
      return false;
    } catch (error) {
      return this.handleFailure(message, raw, retryKey, error, payload);
    }
  }

  private async handleFailure(
    message: KafkaBatchMessage,
    raw: string | undefined,
    retryKey: string,
    error: unknown,
    payload: EachBatchPayload,
  ): Promise<boolean> {
    if (isOpenSearchAvailabilityFailure(error)) {
      // Do not spend the poison-event retry budget or acknowledge source
      // offsets during a search backend outage (including consent deletes).
      const prior = this.availabilityRetry?.key === retryKey ? this.availabilityRetry.attempts : 0;
      const attempts = Math.min(prior + 1, 7);
      this.availabilityRetry = { key: retryKey, attempts };
      const base = this.config.backpressureRetryDelayMs;
      const cap = Math.max(base, 60_000);
      const delay = Math.min(base * 2 ** (attempts - 1), cap);
      const retryInMs = Math.min(delay + Math.floor(Math.random() * Math.max(1, delay * 0.2)), cap);
      logger.warn('[SearchIndexerService] OpenSearch unavailable — retaining source offset', {
        topic: payload.batch.topic, partition: payload.batch.partition,
        offset: message.offset, retryInMs,
      });
      this.activateBackpressure(payload.pause, retryInMs);
      return true;
    }

    const attempts = (this.processingAttempts.get(retryKey) ?? 0) + 1;
    this.processingAttempts.set(retryKey, attempts);
    const errorMessage = error instanceof Error ? error.message : String(error);

    if (attempts >= this.config.maxProcessingAttempts && raw) {
      await this.publishDlq(
        payload.batch.topic,
        payload.batch.partition,
        message.offset,
        raw,
        message.headers,
        errorMessage,
        attempts,
      );
      payload.resolveOffset(message.offset);
      this.processingAttempts.delete(retryKey);
      if (this.availabilityRetry?.key === retryKey) this.availabilityRetry = null;
      await payload.heartbeat();
      logger.error('[SearchIndexerService] Poison search event moved to DLQ', {
        topic: payload.batch.topic,
        partition: payload.batch.partition,
        offset: message.offset,
        dlqTopic: this.config.dlqTopic,
        attempts,
        error: errorMessage,
      });
      return false;
    }

    logger.warn('[SearchIndexerService] Message processing failed — pausing before replay', {
      topic: payload.batch.topic,
      partition: payload.batch.partition,
      offset: message.offset,
      attempts,
      maxAttempts: this.config.maxProcessingAttempts,
      error: errorMessage,
    });
    this.activateBackpressure(payload.pause);
    return true;
  }

  private async publishDlq(
    sourceTopic: string,
    partition: number,
    offset: string,
    raw: string,
    originalHeaders: IHeaders | undefined,
    error: string,
    attempts: number,
  ): Promise<void> {
    const headers: IHeaders = {
      ...originalHeaders,
      'search-dlq-source-topic': sourceTopic,
      'search-dlq-source-partition': String(partition),
      'search-dlq-source-offset': offset,
      'search-dlq-error': error.slice(0, 1024),
      'search-dlq-attempts': String(attempts),
      'search-dlq-failed-at': new Date().toISOString(),
    };
    await this.producer.send({ topic: this.config.dlqTopic, compression: this.compression, messages: [{ value: raw, headers }] });
  }

  private activateBackpressure(pause: () => () => void, retryInMs = this.config.backpressureRetryDelayMs): void {
    if (this.backpressureActive) return;
    this.backpressureActive = true;
    const resume = pause();
    logger.warn('[SearchIndexerService] Backpressure active — consumer paused', { retryInMs });
    setTimeout(() => {
      if (!this.isRunning) return;
      this.backpressureActive = false;
      resume();
      logger.info('[SearchIndexerService] Backpressure cleared — consumer resumed');
    }, retryInMs);
  }
}

const AT_CONSENT_KEY_PREFIX = 'search:at:no-unauthenticated:did:';

/**
 * Profile self-label opt-outs, shared by indexer replicas. An opt-out is kept
 * until a verified profile change clears it: an author who never edits their
 * profile again must not drift back into search when a timer runs out. Only
 * opted-out authors take a key, so the set stays as small as they are.
 */
export class RedisAtSearchConsentStore implements AtSearchConsentStore {
  constructor(private readonly redis: NonNullable<SearchIndexerServiceConfig['redis']>) {}

  async isOptedOut(did: string): Promise<boolean> {
    return (await this.redis.get(this.key(did))) === '1';
  }

  async setOptedOut(did: string, optedOut: boolean): Promise<void> {
    if (optedOut) {
      await this.redis.set(this.key(did), '1');
    } else if (this.redis.del) {
      await this.redis.del(this.key(did));
    } else {
      // Without DEL, a short-lived "not opted out" marker clears the key.
      await this.redis.set(this.key(did), '0', 'EX', 60);
    }
  }

  private key(did: string): string {
    if (!did.startsWith('did:') || did.length > 2048) throw new Error('Invalid DID for AT search consent');
    return AT_CONSENT_KEY_PREFIX + did.replace(/[^a-zA-Z0-9:._\-]/g, '_');
  }
}

function resolveOptionalTopic(enabled: boolean, value: string | undefined, fallback: string): string | null {
  if (!enabled) return null;
  const topic = (value ?? fallback).trim();
  return topic.length > 0 ? topic : null;
}

/**
 * Publication lookups at the author's PDS: the DID document names the PDS,
 * and the GET goes through the public-address-only client, so a DID document
 * can't point us at an internal address.
 */
function createStandardSitePublicationFetcher(): StandardSitePublicationFetcher {
  const identity = new HttpAtIdentityResolver({
    timeoutMs: 5_000,
    didDocumentCacheTtlMs: 5 * 60_000,
    didDocumentCacheMaxEntries: 5_000,
  });
  return new HttpStandardSitePublicationFetcher({
    resolvePds: async (did) => {
      const pds = (await identity.resolveDocument(did)).pdsEndpoint;
      return pds && parsePublicHttpUrl(pds)?.protocol === 'https:' ? pds : null;
    },
    get: (url, options) => safeGet(url, { ...options, maxRedirects: 0 }),
  });
}

/** A Delete's tombstone, as a pack removal (the index only lets the pack's own curator remove it). */
function packRemovalFromTombstone(event: Record<string, unknown>): PackChange | null {
  const objectId = event['objectId'];
  const actorUri = event['actorUri'];
  if (typeof objectId !== 'string' || typeof actorUri !== 'string') return null;
  return packChangeFromActivity({ type: 'Delete', actor: actorUri, object: objectId }, Date.now());
}

/** A starterpack record write on the AT ingress topic, as a pack index change. */
function packChangeFromAtIngress(event: Record<string, unknown>): PackChange | null {
  const commit = event['commit'];
  if (event['eventType'] !== '#commit' || !commit || typeof commit !== 'object') return null;
  const c = commit as Record<string, unknown>;
  if (typeof event['did'] !== 'string' || typeof c['operation'] !== 'string' || typeof c['collection'] !== 'string' || typeof c['rkey'] !== 'string') {
    return null;
  }
  return packChangeFromAtCommit(
    { did: event['did'], operation: c['operation'], collection: c['collection'], rkey: c['rkey'], record: c['record'] },
    Date.now(),
  );
}

function parseBoundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function createSearchIndexerService(
  overrides?: Partial<SearchIndexerServiceConfig>,
  identityResolver?: IdentityAliasResolver,
): SearchIndexerService {
  const config: SearchIndexerServiceConfig = {
    brokers: (process.env['REDPANDA_BROKERS'] ?? 'localhost:9092').split(','),
    clientId: process.env['REDPANDA_CLIENT_ID'] ?? 'search-indexer',
    groupId: process.env['SEARCH_INDEXER_CONSUMER_GROUP'] ?? 'search-indexer-v1',
    firehoseTopic: process.env['REDPANDA_FIREHOSE_TOPIC'] ?? 'ap.firehose.v1',
    tombstoneTopic: process.env['REDPANDA_TOMBSTONE_TOPIC'] ?? 'ap.tombstones.v1',
    atIngressTopic: resolveOptionalTopic(
      process.env['SEARCH_INDEXER_AT_ENABLED'] !== 'false',
      process.env['SEARCH_INDEXER_AT_INGRESS_TOPIC'] ?? process.env['PROTOCOL_BRIDGE_AT_VERIFIED_INGRESS_TOPIC'],
      'at.ingress.v1',
    ),
    atCommitTopic: resolveOptionalTopic(
      process.env['SEARCH_INDEXER_AT_ENABLED'] !== 'false',
      process.env['SEARCH_INDEXER_AT_COMMIT_TOPIC'] ?? process.env['PROTOCOL_BRIDGE_AT_COMMIT_TOPIC'],
      'at.commit.v1',
    ),
    dlqTopic: process.env['SEARCH_INDEXER_DLQ_TOPIC'] ?? 'ap.firehose.dlq.v1',
    ...readOpenSearchTransportConfig('writer'),
    searchBackend: resolveSearchBackend(process.env['SEARCH_BACKEND']),
    redis: null,
    backpressureRetryDelayMs: parseBoundedInteger(process.env['SEARCH_INDEXER_BACKPRESSURE_RETRY_MS'], 10_000, 1, 600_000),
    maxProcessingAttempts: parseBoundedInteger(process.env['SEARCH_INDEXER_MAX_PROCESSING_ATTEMPTS'], 5, 1, 100),
    maxBatchSize: parseBoundedInteger(process.env['SEARCH_INDEXER_MAX_BATCH_SIZE'], 100, 1, 100),
    standardSitePublicationFetch: process.env['SEARCH_STANDARD_SITE_PUBLICATION_FETCH'] !== 'false',
    bridgedCopyTracing: process.env['SEARCH_BRIDGED_COPY_TRACE'] !== 'false',
    outboxIntentDedupTtlSec: parseBoundedInteger(
      process.env['SEARCH_INDEXER_OUTBOX_INTENT_DEDUP_TTL_SEC'],
      60 * 60 * 24 * 7,
      1,
      60 * 60 * 24 * 365,
    ),
    ...overrides,
  };
  return new SearchIndexerService(config, identityResolver);
}

/**
 * Bridged-copy tracing for the content writer: the locator that checks an
 * ATProto copy's claim and finds its fediverse original, and the puller that
 * reads an original from its own server when its copy arrived first.
 */
function createBridgedCopyTracing(
  projectors: () => {
    projectAtPost: ConstructorParameters<typeof BridgedOriginPuller>[0]['projectAtPost'];
    projectApOriginRead: ConstructorParameters<typeof BridgedOriginPuller>[0]['projectApOriginRead'];
  },
) {
  const identity = new HttpAtIdentityResolver({
    timeoutMs: 5_000,
    didDocumentCacheTtlMs: 10 * 60_000,
    didDocumentCacheMaxEntries: 5_000,
  });
  const fetchActivityPubObject = async (url: string) =>
    (await fetchRemoteActivityPubDocument(url, { userAgent: 'fedify-sidecar/search', timeoutMs: 5_000 }))?.document ?? null;
  const resolvePds = async (did: string) => {
    const pds = (await identity.resolveDocument(did)).pdsEndpoint;
    return pds && parsePublicHttpUrl(pds)?.protocol === 'https:' ? pds : null;
  };
  const locator = new HttpBridgedOriginLocator({
    resolveDidDocument: (did) => identity.resolveDocument(did),
    fetchActivityPubObject,
  });
  let puller: BridgedOriginPuller | null = null;
  const getPuller = () => {
    puller ??= new BridgedOriginPuller({
      resolvePds,
      getJson: async (url) => {
        const response = await safeGet(url, {
          headers: { accept: 'application/json' },
          timeoutMs: 5_000,
          maxBytes: 512 * 1024,
          maxRedirects: 0,
        });
        if (!response || response.statusCode !== 200 || response.truncated) return null;
        try {
          const parsed = JSON.parse(response.body.toString('utf8'));
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      },
      fetchActivityPubObject,
      ...projectors(),
      onError: (error) => logger.warn('[search] Could not pull the original of a bridged copy', {
        error: error instanceof Error ? error.message : String(error),
      }),
    });
    return puller;
  };
  return {
    locator,
    onStandIn: (claim: Parameters<BridgedOriginPuller['request']>[0], docId: string) => {
      getPuller().request(claim, docId);
    },
    onCopyEdited: (claim: Parameters<BridgedOriginPuller['request']>[0], docId: string) => {
      getPuller().request(claim, docId);
    },
  };
}
