/**
 * Sidecar Redis Queue
 * 
 * Work queue implementation for the Fedify sidecar runtime.
 * 
 * Handles:
 * - Inbound and outbound delivery job queues (Redis Streams)
 * - Idempotency tracking (Redis Sets)
 * - Domain rate limiting (Redis Sorted Sets)
 * - Domain concurrency slots (Redis Sets)
 * - Dead-letter queue (Redis Streams)
 * - Actor/public-key cache (Redis Hashes)
 * 
 * Key design:
 * - Redis Streams for work queues with consumer groups
 * - XAUTOCLAIM for crash recovery
 * - Redis regular keys for control data (not work queues)
 * - Inbound and outbound streams are separate
 */

import { parseManagedOriginalWitness, isSyntheticManagedEnvelope, type ManagedOriginalWitness } from "../delivery/managed-original-witness-codec.js";
import type { DisposableManagedSourceBinding, DisposableManagedLocation } from "./managed-outbox-admission-proof.js";
import type { ContentTermScreen } from "../content-terms/ContentTermScreen.js";
import { isFederationSuspended } from "../federation-blocks/active.js";
import { createClient, RedisClientType } from "redis";
import { logger } from "../utils/logger.js";
import { ConsumerPollProgress, renderConsumerPollProgressMetrics, type QueueConsumerLane } from "./consumer-poll-progress.js";
import type { OutboundDeliveryMeta } from "../core-domain/contracts/SigningContracts.js";
import {
  RedisStreamPayloadCodec,
  createRedisStreamPayloadCodecFromEnv,
  type RedisStreamPayloadCodecConfig,
} from "./redis-stream-payload-codec.js";
import {
  REDIS_STREAM_AT_CAPACITY,
  REDIS_STREAM_GROUP_CARDINALITY,
  ackAndDelete,
  appendOneWithAdmission,
  appendWithAdmission,
  reclaimAcknowledgedHistory,
} from "./redis-stream-retention.js";

// ============================================================================
// Configuration
// ============================================================================

export type { QueueConsumerLane } from "./consumer-poll-progress.js";

export interface QueueConfig {
  /** Blocking readers needed by this process. Omit to retain all four.
   * Admission, group validation, ACK, history and metrics remain available.
   */
  consumerLanes?: Readonly<Record<QueueConsumerLane, boolean>>;
  redisUrl?: string;
  inboundStreamKey?: string;
  outboundStreamKey?: string;
  outboxIntentStreamKey?: string;
  originReconcileStreamKey?: string;
  inboundDlqStreamKey?: string;
  outboundDlqStreamKey?: string;
  outboxIntentDlqStreamKey?: string;
  originReconcileDlqStreamKey?: string;
  maxDlqLength?: number;
  consumerGroup?: string;
  consumerId?: string;
  blockTimeoutMs?: number;
  claimIdleTimeMs?: number;
  maxStreamLength?: number;
  readBatchCount?: number;
  claimBatchCount?: number;
  /** Optional override used by tests and staged rollouts. Env defaults remain write-disabled. */
  payloadCompression?: RedisStreamPayloadCodecConfig;
}

// ============================================================================
// Job Types
// ============================================================================

export interface InboundEnvelope {
  envelopeId: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  remoteIp: string;
  receivedAt: number;
  /** Number of forward attempts made so far (0 on first attempt). */
  attempt: number;
  /** Earliest timestamp (ms) at which this envelope should be processed. 0 = immediate. */
  notBeforeMs: number;
  /**
   * Optional verification metadata for envelopes that were already verified
   * by a trusted ingress runtime before being queued.
   */
  verification?: InboundEnvelopeVerification;
  /** Present only for controlled managed proof candidates. null means a
   * persisted invalid candidate requiring quarantine, never authorization. */
  managedOriginal?: ManagedOriginalWitness | null;
}

/**
 * Who verified the envelope's HTTP Signature before it entered Redis:
 *  - "fedify-v2": Fedify's inbox handler;
 *  - "sidecar-native": the sidecar's own ingress (RFC 9421 / draft-cavage),
 *    which verifies before it answers 202 (INBOUND_VERIFY_BEFORE_ACCEPT).
 */
export type InboundVerificationSource = "fedify-v2" | "sidecar-native";

export const TRUSTED_INBOUND_VERIFICATION_SOURCES: ReadonlySet<string> = new Set<InboundVerificationSource>([
  "fedify-v2",
  "sidecar-native",
]);

export interface InboundEnvelopeVerification {
  source: InboundVerificationSource;
  actorUri: string;
  verifiedAt: number;
}

export interface OutboundJob {
  jobId: string;
  activityId: string;
  actorUri: string;
  activity: string;  // Immutable JSON bytes
  targetInbox: string;
  targetDomain: string;
  attempt: number;
  maxAttempts: number;
  notBeforeMs: number;
  deferCount?: number;
  /** Error message from the last delivery attempt, carried forward for DLQ diagnostics. */
  lastError?: string;
  meta?: OutboundDeliveryMeta;
}

export interface OutboxIntentTarget {
  inboxUrl: string;
  sharedInboxUrl?: string;
  deliveryUrl: string;
  targetDomain: string;
}

export interface OutboxIntent {
  intentId: string;
  activityId: string;
  actorUri: string;
  activity: string;
  targets: OutboxIntentTarget[];
  createdAt: number;
  attempt: number;
  maxAttempts: number;
  notBeforeMs: number;
  lastError?: string;
  meta?: OutboundJob["meta"];
  bridgeHints?: Record<string, unknown>;
}

export interface OutboxIntentState {
  eventLogPublishedAt?: number;
  outboundEnqueuedAt?: number;
  completedAt?: number;
  jobCount?: number;
}

export interface OriginReconciliationJob {
  jobId: string;
  originObjectUrl: string;
  canonicalObjectId?: string;
  actorUriHint?: string;
  reason: string;
  createdAt: number;
  attempt: number;
  maxAttempts: number;
  notBeforeMs: number;
  windowExpiresAt: number;
  lastFingerprint?: string;
  unchangedSuccesses: number;
  notFoundCount: number;
  lastError?: string;
}

export interface DLQEntry {
  id: string;
  reason: string;
  timestamp: number;
  data: InboundEnvelope | OutboundJob | OutboxIntent | OriginReconciliationJob;
}

// ============================================================================
// Redis Streams Queue Implementation
// ============================================================================

const HISTORY_SWEEP_INTERVAL_MS = 60_000;

/**
 * Redis XAUTOCLAIM returns a SCAN-like cursor (`nextId` in node-redis).
 * Keep the cursor process-local: a restart must re-scan old pending work.
 */
export function nextAutoClaimCursor(reply: unknown): string {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
    return "0-0";
  }
  const value = (reply as { nextId?: unknown }).nextId;
  if (value === undefined) return "0-0";
  if (typeof value !== "string" || !/^[0-9]+-[0-9]+$/.test(value)) {
    throw new Error("Invalid Redis XAUTOCLAIM continuation cursor");
  }
  return value;
}

export class RedisStreamsQueue {
  private redis: RedisClientType;
  private inboundConsumerRedis: RedisClientType;
  private outboundConsumerRedis: RedisClientType;
  private outboxIntentConsumerRedis: RedisClientType;
  private originReconcileConsumerRedis: RedisClientType;
  private readonly pollProgress: ConsumerPollProgress;
  private readonly consumerLanes: Readonly<Record<QueueConsumerLane, boolean>>;
  private readonly inboundStreamKey: string;
  private readonly outboundStreamKey: string;
  private readonly outboxIntentStreamKey: string;
  private readonly originReconcileStreamKey: string;
  private readonly inboundDlqStreamKey: string;
  private readonly outboundDlqStreamKey: string;
  private readonly outboxIntentDlqStreamKey: string;
  private readonly originReconcileDlqStreamKey: string;
  private readonly maxDlqLength: number;
  private readonly consumerGroup: string;
  private readonly consumerId: string;
  private readonly blockTimeoutMs: number;
  private readonly claimIdleTimeMs: number;
  private readonly maxStreamLength: number;
  private readonly readBatchCount: number;
  private readonly claimBatchCount: number;
  private readonly payloadCodec: RedisStreamPayloadCodec;

  protected isConnected = false;
  private consumerEpoch = 0;
  private lifecycle: { kind: "connect" | "disconnect"; promise: Promise<void> } | null = null;
  private historySweepTimer: NodeJS.Timeout | null = null;
  private historySweepInFlight: Promise<number> | null = null;

  constructor(config: QueueConfig = {}) {
    const redisUrl = config.redisUrl ?? process.env["REDIS_URL"] ?? "redis://localhost:6379";
    this.payloadCodec = config.payloadCompression
      ? new RedisStreamPayloadCodec(config.payloadCompression)
      : createRedisStreamPayloadCodecFromEnv();

    this.consumerLanes = config.consumerLanes ? { ...config.consumerLanes } : {
      inbound: true, outbound: true, outboxIntent: true, originReconciliation: true,
    };
    this.redis = createClient({ url: redisUrl });
    this.inboundConsumerRedis = createClient({ url: redisUrl });
    this.outboundConsumerRedis = createClient({ url: redisUrl });
    this.outboxIntentConsumerRedis = createClient({ url: redisUrl });
    this.originReconcileConsumerRedis = createClient({ url: redisUrl });

    this.inboundStreamKey = config.inboundStreamKey ?? "ap:queue:inbound:v1";
    this.outboundStreamKey = config.outboundStreamKey ?? "ap:queue:outbound:v1";
    this.outboxIntentStreamKey = config.outboxIntentStreamKey ?? "ap:queue:outbox-intent:v1";
    this.originReconcileStreamKey = config.originReconcileStreamKey ?? "ap:queue:origin-reconcile:v1";
    this.inboundDlqStreamKey = config.inboundDlqStreamKey ?? "ap:queue:dlq:inbound:v1";
    this.outboundDlqStreamKey = config.outboundDlqStreamKey ?? "ap:queue:dlq:outbound:v1";
    this.outboxIntentDlqStreamKey = config.outboxIntentDlqStreamKey ?? "ap:queue:dlq:outbox-intent:v1";
    this.originReconcileDlqStreamKey = config.originReconcileDlqStreamKey ?? "ap:queue:dlq:origin-reconcile:v1";
    this.maxDlqLength = config.maxDlqLength ?? 100000;
    this.consumerGroup = config.consumerGroup ?? "sidecar-workers";
    // Container replicas can share a PID and start in the same millisecond.
    this.consumerId = config.consumerId ?? `worker-${process.pid}-${crypto.randomUUID()}`;
    this.blockTimeoutMs = config.blockTimeoutMs ?? 5000;
    this.pollProgress = new ConsumerPollProgress(this.consumerLanes, this.blockTimeoutMs);
    this.claimIdleTimeMs = config.claimIdleTimeMs ?? 60000;
    this.maxStreamLength = config.maxStreamLength ?? 100000;
    this.readBatchCount = normalizeQueueBatchCount(config.readBatchCount, process.env["QUEUE_READ_BATCH_COUNT"], 10);
    this.claimBatchCount = normalizeQueueBatchCount(config.claimBatchCount, process.env["QUEUE_CLAIM_BATCH_COUNT"], 10);

    this.redis.on("error", (err) => {
      logger.error({ error: err.message }, "Redis client error");
    });

    this.inboundConsumerRedis.on("error", (err) => {
      logger.error({ error: err.message }, "Redis inbound consumer error");
    });

    this.outboundConsumerRedis.on("error", (err) => {
      logger.error({ error: err.message }, "Redis outbound consumer error");
    });

    this.outboxIntentConsumerRedis.on("error", (err) => {
      logger.error({ error: err.message }, "Redis outbox-intent consumer error");
    });

    this.originReconcileConsumerRedis.on("error", (err) => {
      logger.error({ error: err.message }, "Redis origin-reconcile consumer error");
    });
  }

  // ============================================================================
  // Connection Management
  // ============================================================================

  private queueClients(): RedisClientType[] {
    const clients = [this.redis];
    if (this.consumerLanes.inbound) clients.push(this.inboundConsumerRedis);
    if (this.consumerLanes.outbound) clients.push(this.outboundConsumerRedis);
    if (this.consumerLanes.outboxIntent) clients.push(this.outboxIntentConsumerRedis);
    if (this.consumerLanes.originReconciliation) clients.push(this.originReconcileConsumerRedis);
    return clients;
  }

  markConsumerLaunching(lane: QueueConsumerLane): void {
    this.pollProgress.markLaunching(lane);
  }

  markConsumerStopped(lane: QueueConsumerLane): void {
    this.pollProgress.markStopped(lane);
  }

  getConsumerProgress() {
    return this.pollProgress.snapshot();
  }

  renderConsumerProgressMetrics(): string[] {
    return renderConsumerPollProgressMetrics(this.getConsumerProgress());
  }

  private assertConsumerEnabled(lane: QueueConsumerLane): void {
    if (!this.consumerLanes[lane]) throw new Error(`Queue consumer lane disabled: ${lane}`);
  }

  private consumerActive(epoch: number): boolean {
    return this.isConnected && this.consumerEpoch === epoch;
  }

  // Coalesce adjacent identical requests and serialize opposite transitions.
  // Keep the original rejection visible to callers without poisoning the next
  // transition. An earlier QUIT must never close a subsequently opened socket.
  private transition(kind: "connect" | "disconnect", work: () => Promise<void>): Promise<void> {
    const previous = this.lifecycle;
    if (previous?.kind === kind) return previous.promise;
    const ready = previous ? previous.promise.catch(() => undefined) : Promise.resolve();
    const operation = { kind, promise: ready.then(work) };
    this.lifecycle = operation;
    const clear = () => { if (this.lifecycle === operation) this.lifecycle = null; };
    void operation.promise.then(clear, clear);
    return operation.promise;
  }

  connect(): Promise<void> {
    return this.transition("connect", () => this.connectClients());
  }

  protected async connectClients(): Promise<void> {
    if (this.isConnected) return;

    const clients = this.queueClients();
    try {
      await Promise.all(clients.map(client => client.connect()));
      await this.ensureConsumerGroups();
    } catch (error) {
      // A sibling connect can still be retrying when Promise.all rejects.
      // Destroy open/connecting sockets instead of enqueueing QUIT behind
      // an offline queue. No delivery worker is running at this point.
      for (const client of clients) {
        try {
          if (client.isOpen) client.destroy();
        } catch {
          // Preserve the original startup failure and close other sockets.
        }
      }
      throw error;
    }

    await this.reclaimAcknowledgedHistory();
    this.isConnected = true;
    this.pollProgress.reset("not-started");
    this.historySweepTimer = setInterval(() => {
      void this.reclaimAcknowledgedHistory();
    }, HISTORY_SWEEP_INTERVAL_MS);
    this.historySweepTimer.unref?.();
    logger.info("Redis Streams Queue connected", {
      inboundStream: this.inboundStreamKey,
      outboundStream: this.outboundStreamKey,
      outboxIntentStream: this.outboxIntentStreamKey,
      originReconcileStream: this.originReconcileStreamKey,
      consumerId: this.consumerId,
    });
  }

  disconnect(): Promise<void> {
    return this.transition("disconnect", () => this.disconnectClients());
  }

  protected async disconnectClients(): Promise<void> {
    if (!this.isConnected) return;

    if (this.historySweepTimer) {
      clearInterval(this.historySweepTimer);
      this.historySweepTimer = null;
    }
    // Fence old iterators before closing their blocking sockets, including
    // iterators suspended at a yield when the queue is subsequently reopened.
    this.isConnected = false;
    this.consumerEpoch += 1;
    // A late sweep response must not schedule more work on a reopened socket.
    // The new connection will run its own initial history sweep.
    this.historySweepInFlight = null;
    this.pollProgress.reset("stopped");
    const results = await Promise.allSettled(this.queueClients().map(async client => {
      try {
        await client.quit();
      } catch (error) {
        // A failed graceful close must not retain a reconnecting socket.
        try {
          if (client.isOpen) client.destroy();
        } catch {
          // Keep the original close error.
        }
        throw error;
      }
    }));
    const failed = results.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    logger.info("Redis Streams Queue disconnected");
  }

  // ============================================================================
  // Inbound Queue Operations
  // ============================================================================

  async enqueueInbound(envelope: InboundEnvelope): Promise<void> {
    if (!this.isConnected) throw new Error("Queue not connected");

    let managedOriginal:ManagedOriginalWitness|null=null;
    if(Object.hasOwn(envelope,"managedOriginal")){
      if(isSyntheticManagedEnvelope(envelope.headers))throw Error("Synthetic managed original candidate refused");
      managedOriginal=parseManagedOriginalWitness(envelope.managedOriginal,envelope.body,envelope.verification);
      if(!managedOriginal||Buffer.byteLength(JSON.stringify(managedOriginal),"utf8")>32*1024)throw Error("Invalid managed original candidate");
    }
    const messageId = await appendOneWithAdmission(this.redis as any, this.inboundStreamKey, [
      {
        envelopeId: envelope.envelopeId,
        method: envelope.method,
        path: envelope.path,
        headers: JSON.stringify(envelope.headers),
        body: envelope.body,
        remoteIp: envelope.remoteIp,
        receivedAt: envelope.receivedAt.toString(),
        attempt: envelope.attempt.toString(),
        notBeforeMs: envelope.notBeforeMs.toString(),
        verification: envelope.verification ? JSON.stringify(envelope.verification) : "",
        ...(managedOriginal?{managedOriginal:JSON.stringify(managedOriginal)}:{}),
      },
    ], this.maxStreamLength);

    logger.debug("Enqueued inbound envelope", { envelopeId: envelope.envelopeId, messageId });
  }

  async *consumeInbound(): AsyncIterable<{ messageId: string; envelope: InboundEnvelope }> {
    if (!this.isConnected) throw new Error("Queue not connected");
    this.assertConsumerEnabled("inbound");

    const epoch = this.consumerEpoch;
    let claimCursor = "0-0";
    while (this.consumerActive(epoch)) {
      try {
        // Read pending messages first (crash recovery)
        const pending = await this.pollProgress.observe<{ messages?: unknown } | null>("inbound", "claim", () => (this.inboundConsumerRedis as any).xAutoClaim(
          this.inboundStreamKey,
          this.consumerGroup,
          this.consumerId,
          this.claimIdleTimeMs,
          claimCursor,
          { COUNT: this.claimBatchCount }
        ));
        // XAUTOCLAIM returns a SCAN-like continuation. Reusing 0-0 on
        // every poll repeatedly scans the same PEL prefix at scale.
        if (!this.consumerActive(epoch)) return;
        claimCursor = nextAutoClaimCursor(pending);
        this.noteDeletedPending(this.inboundStreamKey, pending);

        for (const [messageId, fields] of this.normalizeClaimedMessages(pending?.messages)) {
          if (!this.consumerActive(epoch)) return;
          const envelope = this.deserializeInboundEnvelope(messageId, fields);
          yield { messageId, envelope };
        }

        // Read new messages
        if (!this.consumerActive(epoch)) return;
        const messages = await this.pollProgress.observe<unknown[] | null>("inbound", "read", () => (this.inboundConsumerRedis as any).xReadGroup(
          this.consumerGroup,
          this.consumerId,
          { key: this.inboundStreamKey, id: ">" },
          { COUNT: this.readBatchCount, BLOCK: this.blockTimeoutMs }
        ));

        if (!this.consumerActive(epoch)) return;
        if (!messages || messages.length === 0) {
          continue;
        }

        for (const [, streamMessages] of this.normalizeStreamRead(messages)) {
          for (const [messageId, fields] of streamMessages) {
            if (!this.consumerActive(epoch)) return;
            const envelope = this.deserializeInboundEnvelope(messageId, fields);
            yield { messageId, envelope };
          }
        }
      } catch (err: any) {
        if (!this.consumerActive(epoch)) return;
        // A re-created group or failed scan invalidates the local cursor.
        claimCursor = "0-0";
        if (this.isMissingConsumerGroupError(err)) {
          await this.ensureConsumerGroup(this.inboundStreamKey);
        }
        logger.error({ error: err.message }, "Error consuming inbound messages");
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  private deserializeInboundEnvelope(messageId: string, fields: Record<string, string>): InboundEnvelope {
    const envelope:InboundEnvelope = {
      envelopeId: this.requireField(fields, "envelopeId", messageId),
      method: this.requireField(fields, "method", messageId),
      path: this.requireField(fields, "path", messageId),
      headers: JSON.parse(this.requireField(fields, "headers", messageId)),
      body: this.requireField(fields, "body", messageId),
      remoteIp: this.requireField(fields, "remoteIp", messageId),
      receivedAt: parseInt(this.requireField(fields, "receivedAt", messageId), 10),
      attempt: parseInt(fields["attempt"] || "0", 10),
      notBeforeMs: parseInt(fields["notBeforeMs"] || "0", 10),
      verification: this.parseInboundVerification(fields["verification"], messageId),
    };
    if(!Object.hasOwn(fields,"managedOriginal"))return envelope;
    // Field presence is significant. A malformed candidate cannot become an
    // ordinary raw-body envelope with preverified transport. Never log raw
    // data and let the existing worker quarantine/ACK the poison entry.
    let witness:ManagedOriginalWitness|null=null;
    try{
      const raw=fields["managedOriginal"];
      if(typeof raw==="string"&&Buffer.byteLength(raw,"utf8")<=32*1024&&!isSyntheticManagedEnvelope(envelope.headers)){
        const decoded:unknown=JSON.parse(raw);
        if(JSON.stringify(decoded)===raw)witness=parseManagedOriginalWitness(decoded,envelope.body,envelope.verification);
      }
    }catch{/* malformed persisted candidate */}
    if(witness)return {...envelope,managedOriginal:witness};
    const {verification:_untrusted,...without}=envelope;void _untrusted;
    return {...without,managedOriginal:null};
  }

  private parseInboundVerification(
    raw: string | undefined,
    messageId: string
  ): InboundEnvelopeVerification | undefined {
    if (!raw) return undefined;

    try {
      const parsed = JSON.parse(raw) as Partial<InboundEnvelopeVerification>;
      if (
        typeof parsed.source !== "string" ||
        !TRUSTED_INBOUND_VERIFICATION_SOURCES.has(parsed.source) ||
        typeof parsed.actorUri !== "string" ||
        typeof parsed.verifiedAt !== "number"
      ) {
        throw new Error("invalid verification metadata");
      }
      return parsed as InboundEnvelopeVerification;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("Ignoring malformed inbound verification metadata", {
        messageId,
        error: message,
      });
      return undefined;
    }
  }

  // ==========================================================================
  // Outbound Queue Operations
  // ==========================================================================

  async enqueueOutbound(job: OutboundJob): Promise<void> {
    await this.enqueueOutboundBatch([job]);
  }

  async enqueueOutboundBatch(jobs: OutboundJob[]): Promise<string[]> {
    if (!this.isConnected) throw new Error("Queue not connected");
    if (jobs.length === 0) return [];

    const messageIds: string[] = [];
    const chunkSize = 250;
    const encodedActivityCache = new Map<string, string>();

    for (let index = 0; index < jobs.length; index += chunkSize) {
      const chunk = jobs.slice(index, index + chunkSize);
      // Each chunk is admitted atomically: either every job fits under the
      // stream capacity or none is written (REDIS_STREAM_AT_CAPACITY).
      const ids = await appendWithAdmission(
        this.redis as any,
        this.outboundStreamKey,
        chunk.map((job) =>
          this.serializeOutboundJob(job, this.encodeActivityCached(job.activity, encodedActivityCache)),
        ),
        this.maxStreamLength,
      );
      messageIds.push(...ids);
    }

    logger.debug("Enqueued outbound jobs", {
      jobCount: jobs.length,
      firstJobId: jobs[0]?.jobId,
      lastJobId: jobs[jobs.length - 1]?.jobId,
    });

    return messageIds;
  }

  async *consumeOutbound(): AsyncIterable<{ messageId: string; job: OutboundJob }> {
    if (!this.isConnected) throw new Error("Queue not connected");
    this.assertConsumerEnabled("outbound");

    const epoch = this.consumerEpoch;
    let claimCursor = "0-0";
    while (this.consumerActive(epoch)) {
      try {
        // Read pending messages first (crash recovery)
        const pending = await this.pollProgress.observe<{ messages?: unknown } | null>("outbound", "claim", () => (this.outboundConsumerRedis as any).xAutoClaim(
          this.outboundStreamKey,
          this.consumerGroup,
          this.consumerId,
          this.claimIdleTimeMs,
          claimCursor,
          { COUNT: this.claimBatchCount }
        ));
        // XAUTOCLAIM returns a SCAN-like continuation. Reusing 0-0 on
        // every poll repeatedly scans the same PEL prefix at scale.
        if (!this.consumerActive(epoch)) return;
        claimCursor = nextAutoClaimCursor(pending);
        this.noteDeletedPending(this.outboundStreamKey, pending);

        for (const [messageId, fields] of this.normalizeClaimedMessages(pending?.messages)) {
          if (!this.consumerActive(epoch)) return;
          try {
            const job = this.deserializeOutboundJob(messageId, fields);
            yield { messageId, job };
          } catch (error) {
            this.logRejectedStreamMessage("outbound", messageId, error);
          }
        }

        // Read new messages
        if (!this.consumerActive(epoch)) return;
        const messages = await this.pollProgress.observe<unknown[] | null>("outbound", "read", () => (this.outboundConsumerRedis as any).xReadGroup(
          this.consumerGroup,
          this.consumerId,
          { key: this.outboundStreamKey, id: ">" },
          { COUNT: this.readBatchCount, BLOCK: this.blockTimeoutMs }
        ));

        if (!this.consumerActive(epoch)) return;
        if (!messages || messages.length === 0) {
          continue;
        }

        for (const [, streamMessages] of this.normalizeStreamRead(messages)) {
          for (const [messageId, fields] of streamMessages) {
            if (!this.consumerActive(epoch)) return;
            try {
              const job = this.deserializeOutboundJob(messageId, fields);
              yield { messageId, job };
            } catch (error) {
              this.logRejectedStreamMessage("outbound", messageId, error);
            }
          }
        }
      } catch (err: any) {
        if (!this.consumerActive(epoch)) return;
        // A re-created group or failed scan invalidates the local cursor.
        claimCursor = "0-0";
        if (this.isMissingConsumerGroupError(err)) {
          await this.ensureConsumerGroup(this.outboundStreamKey);
        }
        logger.error({ error: err.message }, "Error consuming outbound messages");
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  // ==========================================================================
  // Outbox Intent Queue Operations
  // ==========================================================================

  /** Inactive controlled proof; existing native serializer/state/stream. */
  private async verifyDisposableManagedLocation(location:DisposableManagedLocation|null,source:DisposableManagedSourceBinding,workerIntent?:OutboxIntent){
    if(!location)return null;
    if(location.phase==="ready"){
      const {deriveDisposableManagedOutboxBinding}=await import("./managed-outbox-admission-proof.js");
      const stored=await this.redis.xRange(this.outboxIntentStreamKey,location.messageId,location.messageId,{COUNT:1});
      if(stored.length!==1)throw new Error("Managed admission source not retained");
      const observed=this.deserializeOutboxIntent(location.messageId,stored[0]!.message);
      const exact=deriveDisposableManagedOutboxBinding(observed,source);
      if(exact.bindingDigest!==location.receipt.bindingDigest||exact.rawSha!==location.receipt.rawSha){
        throw new Error("Managed stored envelope digest mismatch");
      }
      if(workerIntent&&(observed.attempt!==workerIntent.attempt||observed.maxAttempts!==workerIntent.maxAttempts||
        observed.notBeforeMs!==workerIntent.notBeforeMs||observed.lastError!==workerIntent.lastError)){
        throw new Error("Managed stored worker retry fields mismatch");
      }
    }
    return location;
  }

  /**
   * Where the admitted intent is now. A call made at the same time can move it on (park or complete it), which removes
   * its message, between reading the location and reading the message: then the later location counts.
   */
  private async currentDisposableManagedLocation(intent:OutboxIntent,source:DisposableManagedSourceBinding){
    const {readDisposableManagedLocation}=await import("./managed-outbox-admission-proof.js");
    const read=()=>readDisposableManagedLocation(this.redis as any,this.outboxIntentStateKey(intent.intentId),this.outboxIntentStreamKey,intent,source);
    const first=await read();
    return this.verifyDisposableManagedLocation(first,source,intent).catch(async(error)=>{
      const later=await read();
      if(!later||later.phase===first?.phase)throw error;
      return this.verifyDisposableManagedLocation(later,source,intent);
    });
  }

  async qualifyDisposableManagedOutboxAdmission(intent:OutboxIntent,source:DisposableManagedSourceBinding,readOnly=false){
    if(!this.isConnected)throw new Error("Queue not connected");
    const {qualifyDisposableManagedAdmission}=await import("./managed-outbox-admission-proof.js");
    const location=await qualifyDisposableManagedAdmission(this.redis as any,this.outboxIntentStateKey(intent.intentId),
      this.outboxIntentStreamKey,intent,source,this.serializeOutboxIntent(intent),this.maxStreamLength,readOnly);
    return (await this.verifyDisposableManagedLocation(location,source))?.receipt??null;
  }

  async qualifyDisposableOrdinaryOutboxLane(intent:OutboxIntent){
    if(!this.isConnected)throw new Error("Queue not connected");
    const {qualifyDisposableOrdinaryLane}=await import("./managed-outbox-admission-proof.js");
    return qualifyDisposableOrdinaryLane(this.redis as any,this.outboxIntentStateKey(intent.intentId),intent);
  }

  async qualifyDisposableManagedOutboxPark(messageId:string,intent:OutboxIntent,replacement:OutboxIntent,source:DisposableManagedSourceBinding){
    if(!this.isConnected)throw new Error("Queue not connected");
    const {qualifyDisposableManagedPark}=await import("./managed-outbox-admission-proof.js");
    const state=this.outboxIntentStateKey(intent.intentId),current=await this.currentDisposableManagedLocation(intent,source);
    if(!current||current.phase==="completed"||(current.phase==="ready"&&current.messageId!==messageId))return null;
    return (await qualifyDisposableManagedPark(this.redis as any,state,this.outboxIntentStreamKey,this.consumerGroup,this.consumerId,messageId,
      intent,replacement,source))?.receipt??null;
  }

  async qualifyDisposableManagedOutboxPromote(intent:OutboxIntent,source:DisposableManagedSourceBinding){
    if(!this.isConnected)throw new Error("Queue not connected");
    const {readDisposableManagedLocation,qualifyDisposableManagedPromote}=await import("./managed-outbox-admission-proof.js");
    const state=this.outboxIntentStateKey(intent.intentId),current=await readDisposableManagedLocation(this.redis as any,state,this.outboxIntentStreamKey,intent,source);
    if(!current||current.phase==="completed")return null;
    if(current.phase==="ready")return (await this.verifyDisposableManagedLocation(current,source))?.receipt??null;
    const promoted=await qualifyDisposableManagedPromote(this.redis as any,state,this.outboxIntentStreamKey,intent,source,current,
      this.serializeOutboxIntent(current.intent),this.maxStreamLength);
    return (await this.verifyDisposableManagedLocation(promoted,source))?.receipt??null;
  }

  async qualifyDisposableManagedOutboxWithhold(messageId:string,intent:OutboxIntent,source:DisposableManagedSourceBinding,screen:ContentTermScreen){
    if(!this.isConnected)throw new Error("Queue not connected");
    const {qualifyDisposableManagedWithhold}=await import("./managed-outbox-admission-proof.js");
    const state=this.outboxIntentStateKey(intent.intentId),current=await this.currentDisposableManagedLocation(intent,source);
    if(!current||current.phase==="parked")return null;
    if(current.phase==="completed")return current.kind==="withheld-terms"?current.receipt:null;
    if(current.messageId!==messageId)return null;
    // Only real existing content-terms policy rejection qualifies this
    // fixture's withheld disposition; no event/fanout/remote ACK is claimed.
    const decision=await screen.screenLocal(JSON.parse(intent.activity),intent.activityId,intent.actorUri);
    if(decision?.appliedAction!=="reject"||decision.traceId!==intent.activityId)return null;
    return (await qualifyDisposableManagedWithhold(this.redis as any,state,this.outboxIntentStreamKey,this.consumerGroup,this.consumerId,messageId,
      intent,source))?.receipt??null;
  }

  async enqueueOutboxIntent(intent: OutboxIntent): Promise<string> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const messageId = await appendOneWithAdmission(
      this.redis as any,
      this.outboxIntentStreamKey,
      [this.serializeOutboxIntent(intent)],
      this.maxStreamLength,
    );

    logger.debug("Enqueued outbox intent", {
      intentId: intent.intentId,
      activityId: intent.activityId,
      messageId,
      targetCount: intent.targets.length,
    });

    return messageId;
  }

  async *consumeOutboxIntents(): AsyncIterable<{ messageId: string; intent: OutboxIntent }> {
    if (!this.isConnected) throw new Error("Queue not connected");
    this.assertConsumerEnabled("outboxIntent");

    const epoch = this.consumerEpoch;
    let claimCursor = "0-0";
    while (this.consumerActive(epoch)) {
      try {
        const pending = await this.pollProgress.observe<{ messages?: unknown } | null>("outboxIntent", "claim", () => (this.outboxIntentConsumerRedis as any).xAutoClaim(
          this.outboxIntentStreamKey,
          this.consumerGroup,
          this.consumerId,
          this.claimIdleTimeMs,
          claimCursor,
          { COUNT: this.claimBatchCount },
        ));
        // XAUTOCLAIM returns a SCAN-like continuation. Reusing 0-0 on
        // every poll repeatedly scans the same PEL prefix at scale.
        if (!this.consumerActive(epoch)) return;
        claimCursor = nextAutoClaimCursor(pending);
        this.noteDeletedPending(this.outboxIntentStreamKey, pending);

        for (const [messageId, fields] of this.normalizeClaimedMessages(pending?.messages)) {
          if (!this.consumerActive(epoch)) return;
          try {
            const intent = this.deserializeOutboxIntent(messageId, fields);
            yield { messageId, intent };
          } catch (error) {
            this.logRejectedStreamMessage("outbox_intent", messageId, error);
          }
        }

        if (!this.consumerActive(epoch)) return;
        const messages = await this.pollProgress.observe<unknown[] | null>("outboxIntent", "read", () => (this.outboxIntentConsumerRedis as any).xReadGroup(
          this.consumerGroup,
          this.consumerId,
          { key: this.outboxIntentStreamKey, id: ">" },
          { COUNT: this.readBatchCount, BLOCK: this.blockTimeoutMs },
        ));

        if (!this.consumerActive(epoch)) return;
        if (!messages || messages.length === 0) {
          continue;
        }

        for (const [, streamMessages] of this.normalizeStreamRead(messages)) {
          for (const [messageId, fields] of streamMessages) {
            if (!this.consumerActive(epoch)) return;
            try {
              const intent = this.deserializeOutboxIntent(messageId, fields);
              yield { messageId, intent };
            } catch (error) {
              this.logRejectedStreamMessage("outbox_intent", messageId, error);
            }
          }
        }
      } catch (err: any) {
        if (!this.consumerActive(epoch)) return;
        // A re-created group or failed scan invalidates the local cursor.
        claimCursor = "0-0";
        if (this.isMissingConsumerGroupError(err)) {
          await this.ensureConsumerGroup(this.outboxIntentStreamKey);
        }
        logger.error({ error: err.message }, "Error consuming outbox intent messages");
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  // ==========================================================================
  // Origin Reconciliation Queue Operations
  // ==========================================================================

  async enqueueOriginReconciliation(job: OriginReconciliationJob): Promise<string> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const messageId = await appendOneWithAdmission(
      this.redis as any,
      this.originReconcileStreamKey,
      [this.serializeOriginReconciliationJob(job)],
      this.maxStreamLength,
    );

    logger.debug("Enqueued origin reconciliation job", {
      jobId: job.jobId,
      originObjectUrl: job.originObjectUrl,
      messageId,
    });

    return messageId;
  }

  async *consumeOriginReconciliation(): AsyncIterable<{ messageId: string; job: OriginReconciliationJob }> {
    if (!this.isConnected) throw new Error("Queue not connected");
    this.assertConsumerEnabled("originReconciliation");

    const epoch = this.consumerEpoch;
    let claimCursor = "0-0";
    while (this.consumerActive(epoch)) {
      try {
        const pending = await this.pollProgress.observe<{ messages?: unknown } | null>("originReconciliation", "claim", () => (this.originReconcileConsumerRedis as any).xAutoClaim(
          this.originReconcileStreamKey,
          this.consumerGroup,
          this.consumerId,
          this.claimIdleTimeMs,
          claimCursor,
          { COUNT: this.claimBatchCount },
        ));
        // XAUTOCLAIM returns a SCAN-like continuation. Reusing 0-0 on
        // every poll repeatedly scans the same PEL prefix at scale.
        if (!this.consumerActive(epoch)) return;
        claimCursor = nextAutoClaimCursor(pending);
        this.noteDeletedPending(this.originReconcileStreamKey, pending);

        for (const [messageId, fields] of this.normalizeClaimedMessages(pending?.messages)) {
          if (!this.consumerActive(epoch)) return;
          const job = this.deserializeOriginReconciliationJob(messageId, fields);
          yield { messageId, job };
        }

        if (!this.consumerActive(epoch)) return;
        const messages = await this.pollProgress.observe<unknown[] | null>("originReconciliation", "read", () => (this.originReconcileConsumerRedis as any).xReadGroup(
          this.consumerGroup,
          this.consumerId,
          { key: this.originReconcileStreamKey, id: ">" },
          { COUNT: this.readBatchCount, BLOCK: this.blockTimeoutMs },
        ));

        if (!this.consumerActive(epoch)) return;
        if (!messages || messages.length === 0) {
          continue;
        }

        for (const [, streamMessages] of this.normalizeStreamRead(messages)) {
          for (const [messageId, fields] of streamMessages) {
            if (!this.consumerActive(epoch)) return;
            const job = this.deserializeOriginReconciliationJob(messageId, fields);
            yield { messageId, job };
          }
        }
      } catch (err: any) {
        if (!this.consumerActive(epoch)) return;
        // A re-created group or failed scan invalidates the local cursor.
        claimCursor = "0-0";
        if (this.isMissingConsumerGroupError(err)) {
          await this.ensureConsumerGroup(this.originReconcileStreamKey);
        }
        logger.error({ error: err.message }, "Error consuming origin reconciliation messages");
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  private logRejectedStreamMessage(
    type: "outbound" | "outbox_intent",
    messageId: string,
    error: unknown,
  ): void {
    logger.error(
      {
        type,
        messageId,
        error: error instanceof Error ? error.message : String(error),
      },
      "Rejected malformed Redis Stream message; source remains pending",
    );
  }

  private deserializeOutboxIntent(messageId: string, fields: Record<string, string>): OutboxIntent {
    const rawTargets = this.payloadCodec.decode(this.requireField(fields, "targets", messageId));
    const parsedTargets = JSON.parse(rawTargets) as unknown;
    if (!Array.isArray(parsedTargets)) {
      throw new Error(`Stream message ${messageId} has invalid outbox intent targets`);
    }

    return {
      intentId: this.requireField(fields, "intentId", messageId),
      activityId: this.requireField(fields, "activityId", messageId),
      actorUri: this.requireField(fields, "actorUri", messageId),
      activity: this.payloadCodec.decode(this.requireField(fields, "activity", messageId)),
      targets: parsedTargets as OutboxIntentTarget[],
      createdAt: parseInt(this.requireField(fields, "createdAt", messageId), 10),
      attempt: parseInt(this.requireField(fields, "attempt", messageId), 10),
      maxAttempts: parseInt(this.requireField(fields, "maxAttempts", messageId), 10),
      notBeforeMs: parseInt(this.requireField(fields, "notBeforeMs", messageId), 10),
      lastError: fields["lastError"] || undefined,
      meta: fields["meta"] ? JSON.parse(fields["meta"]) : undefined,
      bridgeHints: fields["bridgeHints"] ? JSON.parse(fields["bridgeHints"]) : undefined,
    };
  }

  private deserializeOutboundJob(messageId: string, fields: Record<string, string>): OutboundJob {
    return {
      jobId: this.requireField(fields, "jobId", messageId),
      activityId: this.requireField(fields, "activityId", messageId),
      actorUri: this.requireField(fields, "actorUri", messageId),
      activity: this.payloadCodec.decode(this.requireField(fields, "activity", messageId)),
      targetInbox: this.requireField(fields, "targetInbox", messageId),
      targetDomain: this.requireField(fields, "targetDomain", messageId),
      attempt: parseInt(this.requireField(fields, "attempt", messageId), 10),
      maxAttempts: parseInt(this.requireField(fields, "maxAttempts", messageId), 10),
      notBeforeMs: parseInt(this.requireField(fields, "notBeforeMs", messageId), 10),
      deferCount: parseInt(fields["deferCount"] || "0", 10),
      lastError: fields["lastError"] || undefined,
      meta: fields["meta"] ? JSON.parse(fields["meta"]) : undefined,
    };
  }

  private deserializeOriginReconciliationJob(
    messageId: string,
    fields: Record<string, string>,
  ): OriginReconciliationJob {
    return {
      jobId: this.requireField(fields, "jobId", messageId),
      originObjectUrl: this.requireField(fields, "originObjectUrl", messageId),
      canonicalObjectId: fields["canonicalObjectId"] || undefined,
      actorUriHint: fields["actorUriHint"] || undefined,
      reason: this.requireField(fields, "reason", messageId),
      createdAt: parseInt(this.requireField(fields, "createdAt", messageId), 10),
      attempt: parseInt(this.requireField(fields, "attempt", messageId), 10),
      maxAttempts: parseInt(this.requireField(fields, "maxAttempts", messageId), 10),
      notBeforeMs: parseInt(this.requireField(fields, "notBeforeMs", messageId), 10),
      windowExpiresAt: parseInt(this.requireField(fields, "windowExpiresAt", messageId), 10),
      lastFingerprint: fields["lastFingerprint"] || undefined,
      unchangedSuccesses: parseInt(fields["unchangedSuccesses"] || "0", 10),
      notFoundCount: parseInt(fields["notFoundCount"] || "0", 10),
      lastError: fields["lastError"] || undefined,
    };
  }

  private requireField(
    fields: Record<string, string>,
    key: string,
    messageId: string
  ): string {
    const value = fields[key];
    if (value === undefined) {
      throw new Error(`Stream message ${messageId} missing required field ${key}`);
    }
    return value;
  }

  private normalizeClaimedMessages(messages: unknown): Array<[string, Record<string, string>]> {
    if (!Array.isArray(messages)) {
      return [];
    }

    const normalized: Array<[string, Record<string, string>]> = [];
    for (const entry of messages) {
      if (Array.isArray(entry) && entry.length === 2) {
        normalized.push(entry as [string, Record<string, string>]);
        continue;
      }

      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const claimed = entry as { id?: unknown; message?: unknown };
        if (
          typeof claimed.id === "string"
          && claimed.message
          && typeof claimed.message === "object"
          && !Array.isArray(claimed.message)
        ) {
          normalized.push([claimed.id, claimed.message as Record<string, string>]);
        }
      }
    }

    return normalized;
  }

  private normalizeStreamRead(
    streams: unknown
  ): Array<[string, Array<[string, Record<string, string>]>]> {
    if (!Array.isArray(streams)) {
      return [];
    }

    const normalized: Array<[string, Array<[string, Record<string, string>]>]> = [];
    for (const stream of streams) {
      if (Array.isArray(stream) && stream.length === 2) {
        normalized.push(stream as [string, Array<[string, Record<string, string>]>]);
        continue;
      }

      if (stream && typeof stream === "object" && !Array.isArray(stream)) {
        const read = stream as { name?: unknown; messages?: unknown };
        if (typeof read.name === "string") {
          normalized.push([read.name, this.normalizeClaimedMessages(read.messages)]);
        }
      }
    }

    return normalized;
  }

  // ==========================================================================
  // Message Acknowledgment
  // ==========================================================================

  async ack(type: "inbound" | "outbound" | "outbox_intent" | "origin_reconcile", messageId: string): Promise<void> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const streamKey =
      type === "inbound"
        ? this.inboundStreamKey
        : type === "outbound"
          ? this.outboundStreamKey
          : type === "outbox_intent"
            ? this.outboxIntentStreamKey
            : this.originReconcileStreamKey;
    // Single-group work streams: an acknowledged entry is needed by no one,
    // so delete it in the same atomic step (no count-based trimming needed).
    await ackAndDelete(this.redis as any, streamKey, this.consumerGroup, messageId);
    logger.debug("Message acknowledged and deleted", { type, messageId });
  }

  // ==========================================================================
  // Idempotency Control
  // ==========================================================================

  async checkIdempotency(job: OutboundJob): Promise<boolean> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const key = `ap:idempotency:outbound:${job.jobId}`;
    const claimed = await this.redis.set(key, "1", {
      EX: 86400,
      NX: true,
    });
    return claimed === "OK";
  }

  async clearIdempotency(job: OutboundJob): Promise<void> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const key = `ap:idempotency:outbound:${job.jobId}`;
    await this.redis.del(key);
  }

  async claimOriginReconciliation(originObjectUrl: string, ttlSeconds: number): Promise<boolean> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const claimed = await this.redis.set(
      `ap:origin-reconcile:claim:${encodeURIComponent(originObjectUrl)}`,
      "1",
      { EX: ttlSeconds, NX: true },
    );
    return claimed === "OK";
  }

  async markOriginReconciliationApplied(
    objectKey: string,
    fingerprint: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const claimed = await this.redis.set(
      `ap:origin-reconcile:apply:${encodeURIComponent(objectKey)}:${fingerprint}`,
      "1",
      { EX: ttlSeconds, NX: true },
    );
    return claimed === "OK";
  }

  async cacheActorDoc(actorUri: string, document: unknown, ttlSeconds: number = 3600): Promise<void> {
    if (!this.isConnected) throw new Error("Queue not connected");

    await this.redis.setEx(`ap:actor:${actorUri}`, ttlSeconds, JSON.stringify(document));
  }

  async getCachedActorDoc(actorUri: string): Promise<unknown | null> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const raw = await this.redis.get(`ap:actor:${actorUri}`);
    return raw ? JSON.parse(raw) : null;
  }

  async getPendingCount(
    type: "inbound" | "outbound" | "outbox_intent" | "origin_reconcile",
    options: { repairMissingGroup?: boolean } = {},
  ): Promise<number> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const streamKey =
      type === "inbound"
        ? this.inboundStreamKey
        : type === "outbound"
          ? this.outboundStreamKey
          : type === "outbox_intent"
            ? this.outboxIntentStreamKey
            : this.originReconcileStreamKey;
    let pending: { pending?: number } | null = null;
    try {
      pending = await (this.redis as any).xPending(streamKey, this.consumerGroup);
    } catch (error) {
      // A metrics scrape is read-only; consumers retain their existing repair path.
      if (options.repairMissingGroup === false || !this.isMissingConsumerGroupError(error)) {
        throw error;
      }
      await this.ensureConsumerGroup(streamKey);
      pending = await (this.redis as any).xPending(streamKey, this.consumerGroup);
    }
    return typeof pending?.pending === "number" ? pending.pending : 0;
  }

  async getStreamLength(type: "inbound" | "outbound" | "outbox_intent" | "origin_reconcile"): Promise<number> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const streamKey =
      type === "inbound"
        ? this.inboundStreamKey
        : type === "outbound"
          ? this.outboundStreamKey
          : type === "outbox_intent"
            ? this.outboxIntentStreamKey
            : this.originReconcileStreamKey;
    const length = await this.redis.xLen(streamKey);
    return typeof length === "number" ? length : 0;
  }

  // ==========================================================================
  // Domain Control (Blocklist, Rate Limiting, Concurrency)
  // ==========================================================================

  async isDomainBlocked(host: string): Promise<boolean> {
    const domain = host.replace(/\.$/, "");
    // Server block lists (suspend) first: in memory, subdomains included.
    if (isFederationSuspended(domain)) return true;
    if (!this.isConnected) throw new Error("Queue not connected");

    const key = `ap:domain:blocked:${domain}`;
    return (await this.redis.exists(key)) === 1;
  }

  async blockDomain(domain: string, ttlSeconds: number = 3600): Promise<void> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const key = `ap:domain:blocked:${domain}`;
    await this.redis.setEx(key, ttlSeconds, "1");
    logger.info("Domain blocked", { domain, ttlSeconds });
  }

  async unblockDomain(domain: string): Promise<void> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const key = `ap:domain:blocked:${domain}`;
    await this.redis.del(key);
    logger.info("Domain unblocked", { domain });
  }

  async checkDomainRateLimit(domain: string, limit: number = 100, windowSeconds: number = 60): Promise<boolean> {
    if (!this.isConnected) throw new Error("Queue not connected");

    // Atomic: INCR + EXPIRE in a single Lua script to eliminate the TOCTOU
    // race between the INCR and the conditional EXPIRE.
    const script = `
      local current = redis.call('INCR', KEYS[1])
      if current == 1 then
        redis.call('EXPIRE', KEYS[1], ARGV[1])
      end
      return current
    `;
    const key = `ap:ratelimit:${domain}`;
    const current = await this.redis.eval(script, {
      keys: [key],
      arguments: [windowSeconds.toString()],
    }) as number;

    return current <= limit;
  }

  async acquireDomainSlot(domain: string, maxConcurrent: number = 10): Promise<boolean> {
    if (!this.isConnected) throw new Error("Queue not connected");

    // Atomic: INCR + EXPIRE + conditional DECR in a single Lua script to
    // eliminate the TOCTOU race between the INCR and the conditional EXPIRE,
    // and to keep the counter coherent when the slot is denied.
    const script = `
      local current = redis.call('INCR', KEYS[1])
      if current == 1 then
        redis.call('EXPIRE', KEYS[1], 3600)
      end
      if current > tonumber(ARGV[1]) then
        redis.call('DECR', KEYS[1])
        return 0
      end
      return 1
    `;
    const key = `ap:domain:slots:${domain}`;
    const result = await this.redis.eval(script, {
      keys: [key],
      arguments: [maxConcurrent.toString()],
    }) as number;

    return result === 1;
  }

  async releaseDomainSlot(domain: string): Promise<void> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const key = `ap:domain:slots:${domain}`;
    await this.redis.decr(key);
  }

  // ==========================================================================
  // Dead Letter Queue
  // ==========================================================================

  async moveToDlq(
    type: "inbound" | "outbound" | "outbox_intent" | "origin_reconcile",
    data: InboundEnvelope | OutboundJob | OutboxIntent | OriginReconciliationJob,
    reason: string,
  ): Promise<void> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const entry: DLQEntry = {
      id:
        type === "inbound"
          ? (data as InboundEnvelope).envelopeId
          : type === "outbound"
            ? (data as OutboundJob).jobId
            : type === "outbox_intent"
              ? (data as OutboxIntent).intentId
              : (data as OriginReconciliationJob).jobId,
      reason,
      timestamp: Date.now(),
      data,
    };

    const dlqKey =
      type === "inbound"
        ? this.inboundDlqStreamKey
        : type === "outbound"
          ? this.outboundDlqStreamKey
          : type === "outbox_intent"
            ? this.outboxIntentDlqStreamKey
            : this.originReconcileDlqStreamKey;

    // Dead letters are kept for review and never trimmed silently. A full DLQ
    // refuses the write (REDIS_STREAM_AT_CAPACITY); callers write the DLQ entry
    // before acknowledging the source, so the source stays pending instead.
    await appendWithAdmission(this.redis as any, dlqKey, [
      {
        type,
        id: entry.id,
        reason: entry.reason,
        timestamp: entry.timestamp.toString(),
        data: JSON.stringify(entry.data),
      },
    ], this.maxDlqLength);

    logger.warn("Message moved to DLQ", { type, id: entry.id, reason });
  }

  // ==========================================================================
  // Configuration Helpers
  // ==========================================================================

  async getMetrics(): Promise<Record<string, number>> {
    if (!this.isConnected) throw new Error("Queue not connected");

    // Independent read-only commands can share node-redis auto-pipelining.
    // These gauges remain observations, not an atomic backlog snapshot.
    const [
      inboundLen, outboundLen, outboxIntentLen, originReconcileLen,
      dlqInboundLen, dlqOutboundLen, dlqOutboxIntentLen, dlqOriginReconcileLen,
    ] = await Promise.all([
      this.redis.xLen(this.inboundStreamKey),
      this.redis.xLen(this.outboundStreamKey),
      this.redis.xLen(this.outboxIntentStreamKey),
      this.redis.xLen(this.originReconcileStreamKey),
      this.redis.xLen(this.inboundDlqStreamKey),
      this.redis.xLen(this.outboundDlqStreamKey),
      this.redis.xLen(this.outboxIntentDlqStreamKey),
      this.redis.xLen(this.originReconcileDlqStreamKey),
    ]);

    return {
      inboundQueueLength: inboundLen,
      outboundQueueLength: outboundLen,
      outboxIntentQueueLength: outboxIntentLen,
      originReconcileQueueLength: originReconcileLen,
      dlqInboundLength: dlqInboundLen,
      dlqOutboundLength: dlqOutboundLen,
      dlqOutboxIntentLength: dlqOutboxIntentLen,
      dlqOriginReconcileLength: dlqOriginReconcileLen,
    };
  }

  async getDlqLength(type: "inbound" | "outbound" | "outbox_intent" | "origin_reconcile"): Promise<number> {
    if (!this.isConnected) throw new Error("Queue not connected");
    const key =
      type === "inbound"
        ? this.inboundDlqStreamKey
        : type === "outbound"
          ? this.outboundDlqStreamKey
          : type === "outbox_intent"
            ? this.outboxIntentDlqStreamKey
            : this.originReconcileDlqStreamKey;
    return this.redis.xLen(key);
  }

  getClaimIdleTimeMs(): number {
    return this.claimIdleTimeMs;
  }

  private async ensureConsumerGroups(): Promise<void> {
    for (const streamKey of [
      this.inboundStreamKey,
      this.outboundStreamKey,
      this.outboxIntentStreamKey,
      this.originReconcileStreamKey,
    ]) {
      await this.ensureConsumerGroup(streamKey);
      await this.assertSingleConsumerGroup(streamKey);
    }
  }

  /**
   * Delete-on-ack is only safe when no other consumer group still needs an
   * entry. Refuse to start rather than silently deleting another group's work.
   */
  private async assertSingleConsumerGroup(streamKey: string): Promise<void> {
    const groups = await (this.redis as any).xInfoGroups(streamKey);
    const count = Array.isArray(groups) ? groups.length : 0;
    if (count !== 1) {
      throw new Error(
        `${REDIS_STREAM_GROUP_CARDINALITY}: ${streamKey} has ${count} consumer groups; ` +
        "delete-on-ack work streams require exactly one",
      );
    }
  }

  /** XAUTOCLAIM reports pending IDs whose entries no longer exist. */
  private noteDeletedPending(streamKey: string, reply: unknown): void {
    const deleted = (reply as { deletedMessages?: unknown } | null)?.deletedMessages;
    if (Array.isArray(deleted) && deleted.length > 0) {
      logger.warn("Pending stream entries were deleted before acknowledgement", {
        stream: streamKey,
        count: deleted.length,
        sample: deleted.slice(0, 5),
      });
    }
  }

  /**
   * Removes entries that every group has already passed and acknowledged,
   * e.g. history acknowledged by builds that used XACK without XDEL.
   */
  reclaimAcknowledgedHistory(): Promise<number> {
    if (this.historySweepInFlight) return this.historySweepInFlight;
    const epoch = this.consumerEpoch;
    // Assign the flight before starting any broker command. Timer ticks or
    // explicit calls share one sweep rather than queueing more commands
    // while an earlier broker operation is slow.
    const sweep: Promise<number> = Promise.resolve()
      .then(() => this.sweepAcknowledgedHistory(epoch))
      .finally(() => {
        if (this.historySweepInFlight === sweep) this.historySweepInFlight = null;
      });
    this.historySweepInFlight = sweep;
    return sweep;
  }

  private async sweepAcknowledgedHistory(epoch: number): Promise<number> {
    let total = 0;
    for (const streamKey of [
      this.inboundStreamKey,
      this.outboundStreamKey,
      this.outboxIntentStreamKey,
      this.originReconcileStreamKey,
    ]) {
      if (epoch !== this.consumerEpoch) break;
      try {
        const { trimmed } = await reclaimAcknowledgedHistory(this.redis as any, streamKey);
        total += trimmed;
        if (epoch !== this.consumerEpoch) break;
        if (trimmed > 0) {
          logger.info("Reclaimed acknowledged stream history", { stream: streamKey, trimmed });
        }
      } catch (error) {
        if (epoch !== this.consumerEpoch) break;
        logger.warn("Acknowledged stream history sweep failed", {
          stream: streamKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return total;
  }

  private async ensureConsumerGroup(streamKey: string): Promise<void> {
    try {
      await this.redis.xGroupCreate(streamKey, this.consumerGroup, "0", { MKSTREAM: true });
      logger.info("Created consumer group", { stream: streamKey, group: this.consumerGroup });
    } catch (err: any) {
      if (!err?.message?.includes("BUSYGROUP")) {
        throw err;
      }
    }
  }

  private isMissingConsumerGroupError(error: unknown): boolean {
    return error instanceof Error && error.message.includes("NOGROUP");
  }

  private serializeOutboundJob(job: OutboundJob, encodedActivity?: string): Record<string, string> {
    return {
      jobId: job.jobId,
      activityId: job.activityId,
      actorUri: job.actorUri,
      activity: encodedActivity ?? this.payloadCodec.encode(job.activity).value,
      targetInbox: job.targetInbox,
      targetDomain: job.targetDomain,
      attempt: job.attempt.toString(),
      maxAttempts: job.maxAttempts.toString(),
      notBeforeMs: job.notBeforeMs.toString(),
      deferCount: (job.deferCount ?? 0).toString(),
      lastError: job.lastError ?? "",
      meta: job.meta ? JSON.stringify(job.meta) : "",
    };
  }

  private serializeOutboxIntent(intent: OutboxIntent): Record<string, string> {
    const targets = JSON.stringify(intent.targets);
    return {
      intentId: intent.intentId,
      activityId: intent.activityId,
      actorUri: intent.actorUri,
      activity: this.payloadCodec.encode(intent.activity).value,
      targets: this.payloadCodec.encode(targets).value,
      createdAt: intent.createdAt.toString(),
      attempt: intent.attempt.toString(),
      maxAttempts: intent.maxAttempts.toString(),
      notBeforeMs: intent.notBeforeMs.toString(),
      lastError: intent.lastError ?? "",
      meta: intent.meta ? JSON.stringify(intent.meta) : "",
      bridgeHints: intent.bridgeHints ? JSON.stringify(intent.bridgeHints) : "",
    };
  }

  private encodeActivityCached(activity: string, cache: Map<string, string>): string {
    const existing = cache.get(activity);
    if (existing !== undefined) return existing;
    const encoded = this.payloadCodec.encode(activity).value;
    cache.set(activity, encoded);
    return encoded;
  }

  private serializeOriginReconciliationJob(job: OriginReconciliationJob): Record<string, string> {
    return {
      jobId: job.jobId,
      originObjectUrl: job.originObjectUrl,
      canonicalObjectId: job.canonicalObjectId ?? "",
      actorUriHint: job.actorUriHint ?? "",
      reason: job.reason,
      createdAt: job.createdAt.toString(),
      attempt: job.attempt.toString(),
      maxAttempts: job.maxAttempts.toString(),
      notBeforeMs: job.notBeforeMs.toString(),
      windowExpiresAt: job.windowExpiresAt.toString(),
      lastFingerprint: job.lastFingerprint ?? "",
      unchangedSuccesses: job.unchangedSuccesses.toString(),
      notFoundCount: job.notFoundCount.toString(),
      lastError: job.lastError ?? "",
    };
  }

  async getOutboxIntentState(intentId: string): Promise<OutboxIntentState> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const raw = await this.redis.hGetAll(this.outboxIntentStateKey(intentId));
    return {
      eventLogPublishedAt: raw["eventLogPublishedAt"] ? Number.parseInt(raw["eventLogPublishedAt"], 10) : undefined,
      outboundEnqueuedAt: raw["outboundEnqueuedAt"] ? Number.parseInt(raw["outboundEnqueuedAt"], 10) : undefined,
      completedAt: raw["completedAt"] ? Number.parseInt(raw["completedAt"], 10) : undefined,
      jobCount: raw["jobCount"] ? Number.parseInt(raw["jobCount"], 10) : undefined,
    };
  }

  async markOutboxIntentEventLogPublished(intentId: string, publishedAt: number = Date.now()): Promise<void> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const stateKey = this.outboxIntentStateKey(intentId);
    await this.redis.hSet(stateKey, "eventLogPublishedAt", publishedAt.toString());
    await this.redis.expire(stateKey, 60 * 60 * 24 * 7);
  }

  async enqueueOutboundBatchForIntent(
    intentId: string,
    jobs: OutboundJob[],
  ): Promise<{ enqueued: boolean; jobCount: number }> {
    if (!this.isConnected) throw new Error("Queue not connected");
    if (jobs.length === 0) {
      const stateKey = this.outboxIntentStateKey(intentId);
      await this.redis.hSet(stateKey, {
        outboundEnqueuedAt: Date.now().toString(),
        jobCount: "0",
      });
      await this.redis.expire(stateKey, 60 * 60 * 24 * 7);
      return { enqueued: true, jobCount: 0 };
    }

    const script = `
      local stateKey = KEYS[1]
      local outboundStreamKey = KEYS[2]
      local capacity = tonumber(ARGV[1])
      local outboundEnqueuedAt = ARGV[2]
      local jobCount = tonumber(ARGV[3])
      if redis.call('HGET', stateKey, 'outboundEnqueuedAt') then
        local existingCount = redis.call('HGET', stateKey, 'jobCount')
        return { '0', existingCount or tostring(jobCount) }
      end
      -- Bounded admission: refuse the whole fan-out rather than trimming
      -- pending or unread outbound work to make room.
      local length = redis.call('XLEN', outboundStreamKey)
      if length + jobCount > capacity then
        return redis.error_reply('${REDIS_STREAM_AT_CAPACITY} length=' .. length .. ' adding=' .. jobCount .. ' capacity=' .. capacity)
      end
      local index = 4
      for i = 1, jobCount do
        redis.call(
          'XADD',
          outboundStreamKey,
          '*',
          'jobId', ARGV[index],
          'activityId', ARGV[index + 1],
          'actorUri', ARGV[index + 2],
          'activity', ARGV[index + 3],
          'targetInbox', ARGV[index + 4],
          'targetDomain', ARGV[index + 5],
          'attempt', ARGV[index + 6],
          'maxAttempts', ARGV[index + 7],
          'notBeforeMs', ARGV[index + 8],
          'deferCount', ARGV[index + 9],
          'lastError', ARGV[index + 10],
          'meta', ARGV[index + 11]
        )
        index = index + 12
      end
      redis.call('HSET', stateKey, 'outboundEnqueuedAt', outboundEnqueuedAt, 'jobCount', tostring(jobCount))
      redis.call('EXPIRE', stateKey, 604800)
      return { '1', tostring(jobCount) }
    `;

    const encodedActivityCache = new Map<string, string>();
    const args = [
      this.maxStreamLength.toString(),
      Date.now().toString(),
      jobs.length.toString(),
      ...jobs.flatMap((job) => {
        const serialized = this.serializeOutboundJob(
          job,
          this.encodeActivityCached(job.activity, encodedActivityCache),
        );
        return [
          serialized["jobId"] ?? "",
          serialized["activityId"] ?? "",
          serialized["actorUri"] ?? "",
          serialized["activity"] ?? "",
          serialized["targetInbox"] ?? "",
          serialized["targetDomain"] ?? "",
          serialized["attempt"] ?? "0",
          serialized["maxAttempts"] ?? "0",
          serialized["notBeforeMs"] ?? "0",
          serialized["deferCount"] ?? "0",
          serialized["lastError"] ?? "",
          serialized["meta"] ?? "",
        ];
      }),
    ];

    const result = await this.redis.eval(script, {
      keys: [this.outboxIntentStateKey(intentId), this.outboundStreamKey],
      arguments: args,
    }) as [string, string] | null;

    if (!Array.isArray(result) || result.length < 2) {
      throw new Error("Redis outbox intent fanout script returned an invalid result");
    }

    return {
      enqueued: result[0] === "1",
      jobCount: Number.parseInt(result[1] ?? `${jobs.length}`, 10),
    };
  }

  async markOutboxIntentCompleted(intentId: string, completedAt: number = Date.now()): Promise<void> {
    if (!this.isConnected) throw new Error("Queue not connected");

    const stateKey = this.outboxIntentStateKey(intentId);
    await this.redis.hSet(stateKey, "completedAt", completedAt.toString());
    await this.redis.expire(stateKey, 60 * 60 * 24 * 7);
  }

  private outboxIntentStateKey(intentId: string): string {
    return `ap:outbox-intent:state:${intentId}`;
  }
}

// ============================================================================
// Factory Functions
// ============================================================================

export function createDefaultConfig(): QueueConfig {
  return {
    redisUrl: process.env["REDIS_URL"],
    inboundStreamKey: process.env["INBOUND_STREAM_KEY"] || "ap:queue:inbound:v1",
    outboundStreamKey: process.env["OUTBOUND_STREAM_KEY"] || "ap:queue:outbound:v1",
    outboxIntentStreamKey:
      process.env["OUTBOX_INTENT_STREAM_KEY"] || "ap:queue:outbox-intent:v1",
    originReconcileStreamKey:
      process.env["ORIGIN_RECONCILE_STREAM_KEY"] || "ap:queue:origin-reconcile:v1",
    inboundDlqStreamKey: process.env["DLQ_INBOUND_STREAM_KEY"] || "ap:queue:dlq:inbound:v1",
    outboundDlqStreamKey: process.env["DLQ_OUTBOUND_STREAM_KEY"] || "ap:queue:dlq:outbound:v1",
    outboxIntentDlqStreamKey: process.env["DLQ_OUTBOX_INTENT_STREAM_KEY"] || "ap:queue:dlq:outbox-intent:v1",
    originReconcileDlqStreamKey:
      process.env["DLQ_ORIGIN_RECONCILE_STREAM_KEY"] || "ap:queue:dlq:origin-reconcile:v1",
    maxDlqLength: parseInt(process.env["MAX_DLQ_LENGTH"] || "100000", 10),
    consumerGroup: process.env["CONSUMER_GROUP"] || "sidecar-workers",
    blockTimeoutMs: parseInt(process.env["BLOCK_TIMEOUT_MS"] || "5000", 10),
    claimIdleTimeMs: parseInt(process.env["CLAIM_IDLE_TIME_MS"] || "60000", 10),
    maxStreamLength: parseInt(process.env["MAX_STREAM_LENGTH"] || "500000", 10),
    readBatchCount: parseInt(process.env["QUEUE_READ_BATCH_COUNT"] || "10", 10),
    claimBatchCount: parseInt(process.env["QUEUE_CLAIM_BATCH_COUNT"] || "10", 10),
  };
}

function normalizeQueueBatchCount(
  configured: number | undefined,
  fromEnv: string | undefined,
  fallback: number,
): number {
  if (typeof configured === "number" && Number.isFinite(configured)) {
    return Math.max(1, Math.min(250, Math.floor(configured)));
  }

  if (typeof fromEnv === "string" && fromEnv.length > 0) {
    const parsed = Number.parseInt(fromEnv, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(1, Math.min(250, parsed));
    }
  }

  return fallback;
}

export function createInboundEnvelope(params: {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  remoteIp: string;
  verification?: InboundEnvelopeVerification;
}): InboundEnvelope {
  return {
    envelopeId: crypto.randomUUID(),
    method: params.method,
    path: params.path,
    headers: params.headers,
    body: params.body,
    remoteIp: params.remoteIp,
    receivedAt: Date.now(),
    attempt: 0,
    notBeforeMs: 0,
    ...(params.verification ? { verification: params.verification } : {}),
  };
}

export function createVerifiedInboundEnvelope(params: {
  path: string;
  body: string;
  remoteIp: string;
  verifiedActorUri: string;
  verifiedAt?: number;
  headers?: Record<string, string>;
}): InboundEnvelope {
  return createInboundEnvelope({
    method: "POST",
    path: params.path,
    headers: params.headers ?? {},
    body: params.body,
    remoteIp: params.remoteIp,
    verification: {
      source: "fedify-v2",
      actorUri: params.verifiedActorUri,
      verifiedAt: params.verifiedAt ?? Date.now(),
    },
  });
}

export function createOutboxIntent(params: {
  intentId?: string;
  activityId: string;
  actorUri: string;
  activity: string;
  targets: OutboxIntentTarget[];
  meta?: OutboundJob["meta"];
  bridgeHints?: Record<string, unknown>;
}): OutboxIntent {
  return {
    intentId: params.intentId ?? crypto.randomUUID(),
    activityId: params.activityId,
    actorUri: params.actorUri,
    activity: params.activity,
    targets: params.targets,
    createdAt: Date.now(),
    attempt: 0,
    maxAttempts: parseInt(process.env["OUTBOX_INTENT_MAX_ATTEMPTS"] || "8", 10),
    notBeforeMs: 0,
    ...(params.meta ? { meta: params.meta } : {}),
    ...(params.bridgeHints ? { bridgeHints: params.bridgeHints } : {}),
  };
}

/**
 * Calculate exponential backoff with Mastodon-compatible tiers
 * 
 * Tier 1: 1 min (attempt 1-2)
 * Tier 2: 5 min (attempt 3-4)
 * Tier 3: 30 min (attempt 5-6)
 * Tier 4: 2 hours (attempt 7+)
 */
export function backoffMs(attempt: number): number {
  if (attempt <= 2) return 60 * 1000; // 1 min
  if (attempt <= 4) return 5 * 60 * 1000; // 5 min
  if (attempt <= 6) return 30 * 60 * 1000; // 30 min
  return 2 * 60 * 60 * 1000; // 2 hours
}
