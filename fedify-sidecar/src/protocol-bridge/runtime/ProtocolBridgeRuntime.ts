import { GATE_COLLECTIONS } from "../adapters/AtprotoWriteGatewayPort.js";
import { MANUAL_RESOLVE_COMMIT_POLICY } from "../../streams/kafka-commit-policy.js";
import { Kafka, logLevel, type Consumer, type EachBatchPayload } from "kafkajs";
import { followReader } from "../../streams/StreamReaderWatch.js";
import type { AtCommitV1 } from "../../at-adapter/events/AtRepoEvents.js";
import type { ActivityPubBridgeIngressEvent, ActivityPubBridgeMetadata } from "../events/ActivityPubBridgeEvents.js";
import type { TranslationContext } from "../ports/ProtocolBridgePorts.js";
import { ProtocolBridgeAdapterError } from "../adapters/ProtocolBridgeAdapterError.js";
import { AtprotoToCanonicalTranslator } from "../atproto/AtprotoToCanonicalTranslator.js";
import type { CanonicalIntent } from "../canonical/CanonicalIntent.js";
import type { CanonicalIntentPublisher } from "../canonical/CanonicalIntentPublisher.js";
import { DefaultRetryClassifier } from "../workers/Retry.js";
import type { ApToAtProjectionWorker } from "../workers/ApToAtProjectionWorker.js";
import type { AtToApProjectionWorker } from "../workers/AtToApProjectionWorker.js";
import { OwnActionPublisher } from "./OwnActionPublisher.js";
import { OwnPostPublisher } from "./OwnPostPublisher.js";
import type { ActivityPubBridgeIngressPort } from "./ActivityPubBridgeIngressClient.js";
import { subjectFromRecord, subjectOwnerDid, type AtSubject, type AtSubjectIndex } from "./AtSubjectIndex.js";
import { OutboxIntentDeduper, extractOutboxIntentId } from "../../utils/OutboxIntentDeduper.js";
import type { CanonicalNotificationConsumer } from "../notifications/CanonicalNotificationConsumer.js";
import { ensureRedpandaCompressionCodec } from "../../streams/kafka-compression.js";

export interface ProtocolBridgeRuntimeConfig {
  brokers: string[];
  clientId: string;
  consumerGroupId: string;
  apSourceTopic: string;
  atCommitTopic: string;
  atVerifiedIngressTopic?: string | null;
  apIngressTopic: string;
  enableApToAt: boolean;
  enableAtToAp: boolean;
}

export interface ProtocolBridgeLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface ProtocolBridgeConsumerLike {
  connect(): Promise<void>;
  subscribe(subscription: { topic: string; fromBeginning?: boolean }): Promise<void>;
  run(config: {
    autoCommit?: boolean;
    autoCommitInterval?: number | null;
    autoCommitThreshold?: number | null;
    eachBatchAutoResolve?: boolean;
    eachBatch(payload: EachBatchPayload): Promise<void>;
  }): Promise<void>;
  stop(): Promise<void>;
  disconnect(): Promise<void>;
}

export interface ProtocolBridgeRuntimeOptions {
  config: ProtocolBridgeRuntimeConfig;
  translationContext: TranslationContext;
  apToAtWorker?: ApToAtProjectionWorker;
  atToApWorker?: AtToApProjectionWorker;
  apIngressForwarder?: ActivityPubBridgeIngressPort;
  /**
   * Remembers what an outside account's like, repost or follow pointed at,
   * so its later delete (which carries no record) can be carried over.
   */
  atSubjectIndex?: AtSubjectIndex;
  /**
   * Publishes our own accounts' ATProto posts to the fediverse. Independent of
   * `enableAtToAp`, and in charge of those posts when both are on.
   */
  ownPosts?: Pick<OwnPostPublisher, "publish">;
  /** The same for our accounts' likes, reposts, follows and profile changes. */
  ownActions?: Pick<OwnActionPublisher, "publish">;
  /**
   * Told what people on other ATProto servers do that concerns our accounts (follows, likes, reposts, replies,
   * mentions, posts of accounts someone here follows), when no `atToApWorker` runs, which would tell it itself.
   * Without either, nothing from Bluesky reaches the Pod's notification list. Projects nothing to the fediverse.
   */
  canonicalPublisher?: Pick<CanonicalIntentPublisher, "publish">;
  /** With `canonicalPublisher`: likes, reposts and follows of anyone else are left out, as they notify nobody here. */
  isLocalDid?: (did: string) => Promise<boolean>;
  /**
   * Optional canonical.v1 notification consumer.
   * When provided, `start()` also starts this consumer and `stop()` also
   * stops it.  The consumer lifecycle is fully managed by the runtime.
   */
  canonicalNotificationConsumer?: CanonicalNotificationConsumer;
  logger?: ProtocolBridgeLogger;
  consumerFactory?: (groupId: string) => ProtocolBridgeConsumerLike;
}

interface ApSourceWrapper {
  activity: Record<string, unknown>;
  bridge?: ActivityPubBridgeMetadata;
  outboxIntentId?: string;
}

interface AtVerifiedIngressCommitEvent {
  did: string;
  commit: {
    operation: "create" | "update" | "delete";
    collection: string;
    rkey: string;
    cid?: string | null;
    canonicalRefId?: string;
    record?: Record<string, unknown> | null;
  };
}

const NOOP_LOGGER: ProtocolBridgeLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export class ProtocolBridgeRuntime {
  private readonly logger: ProtocolBridgeLogger;
  private readonly retryClassifier = new DefaultRetryClassifier();
  private readonly consumers: ProtocolBridgeConsumerLike[] = [];
  private started = false;
  private readonly consumerFactory: (groupId: string) => ProtocolBridgeConsumerLike;
  private readonly outboxIntentDeduper: OutboxIntentDeduper;
  private readonly outsideTranslator = new AtprotoToCanonicalTranslator();
  private readonly inFlightApIntents = new Map<string, Promise<void>>();

  public constructor(private readonly options: ProtocolBridgeRuntimeOptions) {
    this.logger = options.logger ?? NOOP_LOGGER;
    this.consumerFactory = options.consumerFactory ?? buildKafkaConsumerFactory(options.config);
    this.outboxIntentDeduper = new OutboxIntentDeduper({
      prefix: "protocol-bridge:outbox-intent",
      ttlSeconds: parseInt(
        process.env["PROTOCOL_BRIDGE_OUTBOX_INTENT_DEDUP_TTL_SEC"] ?? `${60 * 60 * 24 * 7}`,
        10,
      ),
    });
  }

  public async start(): Promise<void> {
    if (this.started) {
      return;
    }

    if (this.options.config.enableApToAt && this.options.apToAtWorker) {
      await this.startConsumer(
        `${this.options.config.consumerGroupId}-ap-to-at`,
        this.options.config.apSourceTopic,
        async (value) => {
          await this.handleApSourceEvent(value);
        },
      );
    }

    const atToAp = this.options.config.enableAtToAp && this.options.atToApWorker;
    if (atToAp || this.options.ownPosts || this.options.ownActions) {
      await this.startConsumer(
        `${this.options.config.consumerGroupId}-at-to-ap`,
        this.options.config.atCommitTopic,
        async (value) => {
          await this.handleAtCommitEvent(value);
        },
      );
    }

    const outsideOnly = !atToAp && this.options.canonicalPublisher;
    if (atToAp || outsideOnly) {
      const verifiedIngressTopic = this.options.config.atVerifiedIngressTopic?.trim();
      if (
        verifiedIngressTopic &&
        verifiedIngressTopic !== this.options.config.atCommitTopic
      ) {
        await this.startConsumer(
          `${this.options.config.consumerGroupId}-at-ingress-to-${outsideOnly ? "canonical" : "ap"}`,
          verifiedIngressTopic,
          async (value) => {
            await this.handleAtVerifiedIngressEvent(value);
          },
          // A first start picks up what the topic still holds; the Pod takes each event once.
          Boolean(outsideOnly),
        );
      }
    }

    if (this.options.config.enableAtToAp && this.options.apIngressForwarder) {
      await this.startConsumer(
        `${this.options.config.consumerGroupId}-ap-ingress`,
        this.options.config.apIngressTopic,
        async (value) => {
          await this.handleApIngressEvent(value);
        },
      );
    }

    // Start the canonical notification consumer independently of the bridge
    // projection workers — it has its own Kafka consumer group.
    if (this.options.canonicalNotificationConsumer) {
      await this.options.canonicalNotificationConsumer.start();
    }

    this.started = true;
    this.logger.info("Protocol bridge runtime started", {
      apToAt: this.options.config.enableApToAt,
      atToAp: this.options.config.enableAtToAp,
      ownAtPosts: this.options.ownPosts != null,
      ownAtActions: this.options.ownActions != null,
      apSourceTopic: this.options.config.apSourceTopic,
      atCommitTopic: this.options.config.atCommitTopic,
      atVerifiedIngressTopic: this.options.config.atVerifiedIngressTopic ?? null,
      apIngressTopic: this.options.config.apIngressTopic,
      outsideAtActivity: Boolean(atToAp || outsideOnly),
      canonicalNotifications: this.options.canonicalNotificationConsumer != null,
    });
  }

  public async stop(): Promise<void> {
    const consumers = [...this.consumers].reverse();
    this.consumers.length = 0;

    for (const consumer of consumers) {
      try {
        await consumer.stop();
      } catch {
        // Best-effort shutdown.
      }
      try {
        await consumer.disconnect();
      } catch {
        // Best-effort shutdown.
      }
    }

    if (this.options.canonicalNotificationConsumer) {
      try {
        await this.options.canonicalNotificationConsumer.stop();
      } catch {
        // Best-effort shutdown.
      }
    }

    this.started = false;
  }

  public async handleApSourceEvent(event: unknown): Promise<void> {
    if (!this.options.apToAtWorker) {
      return;
    }

    const parsed = unwrapApSourceEvent(event);
    if (!parsed) {
      this.logger.info("AP to ATProto projection outcome", { outcome: "not-an-activity" });
      return;
    }
    if (
      parsed.bridge?.provenance.originProtocol === "atproto" &&
      parsed.bridge.provenance.projectionMode === "mirrored"
    ) {
      this.logger.info("AP to ATProto projection outcome", {
        outcome: "skipped-mirrored-from-atproto",
        activityId: typeof parsed.activity["id"] === "string" ? parsed.activity["id"] : undefined,
      });
      return;
    }

    const worker = this.options.apToAtWorker;
    const intentId = parsed.outboxIntentId;
    if (!intentId) {
      await worker.process(parsed.activity, this.options.translationContext);
      return;
    }

    // Share the actual pending work, including its rejection, rather than
    // declaring it complete before projection. Never evict in-flight work.
    const existing = this.inFlightApIntents.get(intentId);
    if (existing) return existing;
    if (this.inFlightApIntents.size >= 64 || intentId.length > 1984) {
      // Oversized identifiers bypass the optional local optimization; the
      // downstream canonical projection ledger remains the durable authority.
      if (intentId.length > 1984) {
        await worker.process(parsed.activity, this.options.translationContext);
        return;
      }
      throw new Error("Protocol bridge in-flight intent capacity reached");
    }
    const work = (async () => {
      if (await this.outboxIntentDeduper.has(intentId)) {
        this.logger.info("AP to ATProto projection outcome", { outcome: "duplicate-intent", outboxIntentId: intentId });
        return;
      }
      await worker.process(parsed.activity, this.options.translationContext);
      await this.outboxIntentDeduper.claim(intentId);
    })().finally(() => this.inFlightApIntents.delete(intentId));
    this.inFlightApIntents.set(intentId, work);
    return work;
  }

  public async handleAtCommitEvent(event: unknown): Promise<void> {
    const { atToApWorker, ownPosts, ownActions } = this.options;
    if (!atToApWorker && !ownPosts && !ownActions) {
      return;
    }

    const commit = asAtCommitEvent(event);
    if (!commit) {
      return;
    }

    for (const op of commit.ops) {
      if (ownPosts && OwnPostPublisher.handles(op)) {
        await ownPosts.publish(commit, op);
        continue;
      }
      if (ownActions && OwnActionPublisher.handles(op)) {
        await ownActions.publish(commit, op);
        continue;
      }
      // Who may reply and quote travels to the fediverse with the post. On its own it could only go out as an edit
      // without the post's words, which would blank the post there.
      if (GATE_COLLECTIONS.has(op.collection)) continue;
      await atToApWorker?.process(
        {
          repoDid: commit.did,
          uri: op.uri ?? `at://${commit.did}/${op.collection}/${op.rkey}`,
          cid: op.cid ?? undefined,
          rkey: op.rkey,
          collection: op.collection,
          canonicalRefId: op.canonicalRefId,
          subjectDid: op.subjectDid ?? undefined,
          subjectUri: op.subjectUri ?? undefined,
          subjectCid: op.subjectCid ?? undefined,
          reactionContent: op.reactionContent ?? undefined,
          reactionEmoji: op.reactionEmoji ?? undefined,
          operation: op.action,
          bridge: op.bridge?.provenance,
          ...(op.record && typeof op.record === "object" ? { record: op.record } : {}),
        },
        this.options.translationContext,
      );
    }
  }

  public async handleAtVerifiedIngressEvent(event: unknown): Promise<void> {
    const { atToApWorker, canonicalPublisher } = this.options;
    if (!atToApWorker && !canonicalPublisher) {
      return;
    }

    const ingress = asAtVerifiedIngressEvent(event);
    if (!ingress?.commit) {
      return;
    }
    // standard.site records taken from repos nobody here follows, and posts
    // read from their authors' PDSes to complete a conversation, are for
    // search and thread views only; bridging them would deliver strangers'
    // posts to followers who never asked for them. Posts taken in only for a
    // followed hashtag reach people through the tag, not through bridging. Starter pack records from such repos are
    // for the pack index only, and the topic sample is for search and suggestions only.
    const admission = event && typeof event === "object" ? (event as Record<string, unknown>)["admission"] : undefined;
    if (admission === "standard_site" || admission === "thread_backfill" || admission === "followed_tag" || admission === "starter_pack" || admission === "topic_sample") {
      return;
    }

    const uri = `at://${ingress.did}/${ingress.commit.collection}/${ingress.commit.rkey}`;
    const subjectIndex = this.options.atSubjectIndex;
    let subject: AtSubject | null = null;
    if (subjectIndex) {
      if (ingress.commit.operation === "delete") {
        subject = await subjectIndex.recall(uri);
      } else {
        subject = subjectFromRecord(ingress.commit.collection, ingress.commit.record);
        if (subject) {
          await subjectIndex.remember(uri, ingress.commit.collection, subject);
        }
      }
    }

    const change = {
      repoDid: ingress.did,
      uri,
      cid: ingress.commit.cid ?? undefined,
      rkey: ingress.commit.rkey,
      collection: ingress.commit.collection,
      canonicalRefId: ingress.commit.canonicalRefId,
      operation: ingress.commit.operation,
      ...(ingress.commit.operation === "delete" && subject ? subject : {}),
      ...(ingress.commit.record && typeof ingress.commit.record === "object"
        ? { record: ingress.commit.record }
        : {}),
    };
    if (atToApWorker) {
      await atToApWorker.process(change, this.options.translationContext);
    } else if (await this.concernsOurAccounts(ingress.commit.collection, ingress.commit.record)) {
      const intent = await this.outsideTranslator.translate(change, this.options.translationContext);
      if (intent) await this.publishOutside(intent);
    }

    if (subjectIndex && subject && ingress.commit.operation === "delete") {
      await subjectIndex.forget(uri);
    }
  }

  private async concernsOurAccounts(collection: string, record: unknown): Promise<boolean> {
    const { isLocalDid } = this.options;
    const about = subjectFromRecord(collection, record);
    const owner = about ? subjectOwnerDid(about) : null;
    return !owner || !isLocalDid || isLocalDid(owner);
  }

  private async publishOutside(intent: CanonicalIntent): Promise<void> {
    try {
      await this.options.canonicalPublisher!.publish(intent);
    } catch (error) {
      // The only copy of this notification: read again, never dropped.
      throw new ProtocolBridgeAdapterError("CANONICAL_PUBLISH_FAILED", asErrorMessage(error), undefined, true);
    }
  }

  public async handleApIngressEvent(event: unknown): Promise<void> {
    if (!this.options.apIngressForwarder) {
      return;
    }

    const parsed = asActivityPubBridgeIngressEvent(event);
    if (!parsed) {
      return;
    }

    await this.options.apIngressForwarder.deliver(parsed);
  }

  private async startConsumer(
    groupId: string,
    topic: string,
    handler: (event: unknown) => Promise<void>,
    fromBeginning = false,
  ): Promise<void> {
    const consumer = this.consumerFactory(groupId);
    await consumer.connect();
    await consumer.subscribe(fromBeginning ? { topic, fromBeginning } : { topic });
    await consumer.run({
      ...MANUAL_RESOLVE_COMMIT_POLICY,
      eachBatchAutoResolve: false,
      eachBatch: async (payload) => {
        await this.processBatch(payload, handler, topic);
      },
    });
    this.consumers.push(consumer);
  }

  private async processBatch(
    payload: EachBatchPayload,
    handler: (event: unknown) => Promise<void>,
    topic: string,
  ): Promise<void> {
    const {
      batch,
      resolveOffset,
      heartbeat,
      commitOffsetsIfNecessary,
      isRunning,
      isStale,
    } = payload;

    for (const message of batch.messages) {
      if (!isRunning() || isStale()) {
        return;
      }

      const value = readMessageValue(message.value);
      if (!value) {
        resolveOffset(message.offset);
        await commitOffsetsIfNecessary();
        await heartbeat();
        continue;
      }

      try {
        await handler(JSON.parse(value));
      } catch (error) {
        if (this.retryClassifier.isTransient(error)) {
          this.logger.warn("Protocol bridge consumer hit a transient error", {
            topic,
            offset: message.offset,
            error: asErrorMessage(error),
          });
          throw error;
        }

        this.logger.error("Protocol bridge consumer dropped a non-retryable event", {
          topic,
          offset: message.offset,
          error: asErrorMessage(error),
        });
      }

      resolveOffset(message.offset);
      await commitOffsetsIfNecessary();
      await heartbeat();
    }
  }
}

function buildKafkaConsumerFactory(
  config: ProtocolBridgeRuntimeConfig,
): (groupId: string) => Consumer {
  // This runtime is independently constructible, so its ability to decode
  // producer-compressed batches must not depend on another consumer having
  // initialized KafkaJS's process-global codec table first.
  ensureRedpandaCompressionCodec();

  const kafka = new Kafka({
    clientId: `${config.clientId}-protocol-bridge`,
    brokers: config.brokers,
    logLevel: logLevel.WARN,
    retry: {
      initialRetryTime: 100,
      retries: 8,
    },
  });

  return (groupId: string) => followReader(groupId, kafka.consumer({
    groupId,
    allowAutoTopicCreation: false,
  }));
}

function unwrapApSourceEvent(event: unknown): ApSourceWrapper | null {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return null;
  }

  const candidate = event as Record<string, unknown>;
  const activity = candidate["activity"];
  if (activity && typeof activity === "object" && !Array.isArray(activity)) {
    return {
      activity: activity as Record<string, unknown>,
      bridge: asActivityPubBridgeMetadata(candidate["bridge"]) ?? bridgeOfOutboxEvent(candidate["meta"]),
      outboxIntentId: extractOutboxIntentId(candidate),
    };
  }

  if (typeof candidate["type"] === "string" && candidate["actor"]) {
    return {
      activity: candidate as Record<string, unknown>,
      outboxIntentId: extractOutboxIntentId(candidate),
    };
  }

  return null;
}

/** The Pod's outbox events say in their meta that a post was written in an ATProto app (atproto-post-receiver). */
function bridgeOfOutboxEvent(meta: unknown): ActivityPubBridgeMetadata | undefined {
  return meta && typeof meta === "object"
    ? asActivityPubBridgeMetadata((meta as Record<string, unknown>)["protocolBridge"])
    : undefined;
}

function asAtCommitEvent(event: unknown): AtCommitV1 | null {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return null;
  }

  const candidate = event as Record<string, unknown>;
  if (typeof candidate["did"] !== "string" || !Array.isArray(candidate["ops"])) {
    return null;
  }

  return candidate as unknown as AtCommitV1;
}

function asAtVerifiedIngressEvent(event: unknown): AtVerifiedIngressCommitEvent | null {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return null;
  }

  const candidate = event as Record<string, unknown>;
  const commit = candidate["commit"];
  if (
    typeof candidate["did"] !== "string" ||
    candidate["eventType"] !== "#commit" ||
    !commit ||
    typeof commit !== "object" ||
    Array.isArray(commit)
  ) {
    return null;
  }

  const commitRecord = commit as Record<string, unknown>;
  const operation = commitRecord["operation"];
  const collection = commitRecord["collection"];
  const rkey = commitRecord["rkey"];
  if (
    operation !== "create" &&
    operation !== "update" &&
    operation !== "delete"
  ) {
    return null;
  }
  if (typeof collection !== "string" || collection.length === 0) {
    return null;
  }
  if (typeof rkey !== "string" || rkey.length === 0) {
    return null;
  }

  const cid = typeof commitRecord["cid"] === "string"
    ? commitRecord["cid"]
    : commitRecord["cid"] === null
      ? null
      : undefined;
  const canonicalRefId = typeof commitRecord["canonicalRefId"] === "string"
    ? commitRecord["canonicalRefId"]
    : undefined;
  const record = commitRecord["record"] && typeof commitRecord["record"] === "object" && !Array.isArray(commitRecord["record"])
    ? commitRecord["record"] as Record<string, unknown>
    : commitRecord["record"] === null
      ? null
      : undefined;

  return {
    did: candidate["did"],
    commit: {
      operation,
      collection,
      rkey,
      cid,
      canonicalRefId,
      record,
    },
  };
}

function asActivityPubBridgeIngressEvent(event: unknown): ActivityPubBridgeIngressEvent | null {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return null;
  }

  const candidate = event as Record<string, unknown>;
  if (
    candidate["version"] !== 1 ||
    typeof candidate["activityId"] !== "string" ||
    typeof candidate["actor"] !== "string" ||
    !candidate["activity"] ||
    typeof candidate["activity"] !== "object" ||
    Array.isArray(candidate["activity"]) ||
    !candidate["bridge"] ||
    typeof candidate["receivedAt"] !== "string"
  ) {
    return null;
  }

  return candidate as unknown as ActivityPubBridgeIngressEvent;
}

function asActivityPubBridgeMetadata(value: unknown): ActivityPubBridgeMetadata | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const candidate = value as ActivityPubBridgeMetadata;
  if (
    typeof candidate.canonicalIntentId !== "string" ||
    (candidate.sourceProtocol !== "activitypub" && candidate.sourceProtocol !== "atproto") ||
    !candidate.provenance ||
    typeof candidate.provenance.originEventId !== "string"
  ) {
    return undefined;
  }

  return candidate;
}

function readMessageValue(value: Buffer | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const text = value.toString("utf8").trim();
  return text.length > 0 ? text : null;
}

function asErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}