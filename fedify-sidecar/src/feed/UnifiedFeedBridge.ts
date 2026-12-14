/**
 * UnifiedFeedBridge
 *
 * Produces the "unified" durable stream: a fully-normalized, canonical-schema
 * observation of admitted canonical and remote AP events. Source coverage
 * and current disclosure authorization remain independently qualified.
 *
 * Sources consumed:
 *   canonical.v1             — shared AP/AT canonical intents, including private events.
 *                              Only explicitly public content/lifecycle events are admitted.
 *   ap.stream2.remote-public.v1 — remote AP activities federated from external servers
 *                              (Mastodon, Pixelfed, etc.) that were never AT-projected.
 *                              These arrive as ActivityEvent JSON and are translated
 *                              into CanonicalV1Event shape before fan-out.
 *
 * Output:
 *   DurableStreamName "unified", schema "canonical.intent.v1" for all events.
 *
 * Crucially this bridge NEVER writes AT records or delivers AP activities —
 * it is observe-only. The TranslationContext it builds has identity-passthrough
 * resolvers that perform no network calls and no protocol writes.
 *
 * Error handling:
 *   - Invalid JSON / untranslatable activity → warn and skip (no crash).
 *   - Transient errors (broker timeout, LEADER_NOT_AVAILABLE, etc.) → rethrow so
 *     KafkaJS retries automatically (exponential backoff: 100ms × 2^n, max 8 retries).
 *   - Non-transient errors → log and skip to prevent queue stall.
 *
 * Consumer group: separate from FeedStreamKafkaConsumer so both run independently
 * and both receive every message on the shared topics.
 */

import { createHash } from "node:crypto";
import { verifyOriginPost } from "../federation/conversation-backfill/ConversationBackfillService.js";
import { MANUAL_RESOLVE_COMMIT_POLICY } from "../streams/kafka-commit-policy.js";
import { Kafka, logLevel, type Consumer, type EachBatchPayload } from "kafkajs";
import { logger } from "../utils/logger.js";
import type { DurableStreamSubscriptionService } from "./DurableStreamSubscriptionService.js";
import type { StreamEnvelope } from "./DurableStreamContracts.js";
import { buildPublicCanonicalEnvelope, publicObservationRecord as record } from "./PublicCanonicalObservation.js";
import type { TranslationContext } from "../protocol-bridge/ports/ProtocolBridgePorts.js";
import { ActivityPubToCanonicalTranslator } from "../protocol-bridge/activitypub/ActivityPubToCanonicalTranslator.js";
import { serializeCanonicalIntent } from "../protocol-bridge/canonical/CanonicalIntentPublisher.js";
import { DefaultRetryClassifier } from "../protocol-bridge/workers/Retry.js";
import { ensureRedpandaCompressionCodec } from "../streams/kafka-compression.js";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface UnifiedFeedBridgeOptions {
  brokers: string[];
  clientId: string;
  /** Consumer group for this bridge — must not overlap with FeedStreamKafkaConsumer. */
  groupId: string;
  canonicalTopic: string;
  stream2Topic: string;
}

// ---------------------------------------------------------------------------
// Observe-only TranslationContext
// ---------------------------------------------------------------------------

/**
 * Identity-passthrough TranslationContext for remote AP observation.
 *
 * The AP→canonical translators call resolveActorRef/resolveObjectRef to enrich
 * partial references with canonical IDs, DIDs, etc. For remote AP actors we
 * have no DID and no canonical account — we simply return the input unchanged.
 * No network calls, no AT lookups, no side-effects.
 */
function buildObserveOnlyContext(): TranslationContext {
  return {
    fetchLinkPreviews: false,
    resolveActorRef: async (ref) => ref,
    resolveObjectRef: async (ref) => ref,
  };
}

// ---------------------------------------------------------------------------
// Cursor helpers
// ---------------------------------------------------------------------------

// Observation position only, not a resume token or a total ordering of the
// two sources. Kafka offsets are decimal signed-64-bit nonnegative integers.
// Keep the source discriminator even when partitions and offsets coincide.
function encodeCursor(source: "canonical" | "stream2", partition: number, offset: string): string | null {
  if (!Number.isSafeInteger(partition) || partition < 0 || partition > 2147483647 ||
      typeof offset !== "string" || !/^(0|[1-9][0-9]{0,18})$/u.test(offset) ||
      (offset.length === 19 && offset > "9223372036854775807")) return null;
  return Buffer.from(JSON.stringify({ v: 2, s: source, p: partition, o: offset })).toString("base64url");
}

export function buildPublicUnifiedEnvelope(input: unknown, partition: number, offset: string): StreamEnvelope | null {
  const cursor = encodeCursor("canonical", partition, offset);
  return cursor === null ? null : buildPublicCanonicalEnvelope(input, "unified", cursor);
}

/** Respect source exclusions before translation. Legacy missing metadata
 * still requires an explicitly public translated audience. */
export async function translatePublicStream2Envelope(input: unknown, partition: number, offset: string,
  translator: Pick<ActivityPubToCanonicalTranslator, "translate">,
  context: TranslationContext): Promise<StreamEnvelope | null> {
  const cursor = encodeCursor("stream2", partition, offset);
  if (cursor === null) return null;
  const event = record(input);
  const activity = record(event?.["activity"]);
  const meta = record(event?.["meta"]);
  if (!activity || (event?.["meta"] !== undefined && !meta) ||
      (meta?.["visibility"] !== undefined && meta["visibility"] !== "public") ||
      meta?.["isPublicActivity"] === false || meta?.["isPublicIndexable"] === false) return null;
  // A screened relay transports an origin post; it is not a social boost.
  // Reuse the producer's relay hydration evidence and the shared origin
  // verifier. This is an observe-only translation input, never an AP delivery.
  let inputActivity = activity;
  if (meta?.["relayHydration"] !== undefined) {
    const evidence = record(meta["relayHydration"]);
    const object = record(activity["object"]);
    const subject = evidence?.["objectId"];
    const transportActor = typeof activity["actor"] === "string" ? activity["actor"] : record(activity["actor"])?.["id"];
    if (!evidence || !object || typeof subject !== "string" ||
        typeof evidence["relayActorUri"] !== "string" ||
        activity["type"] !== "Announce" || transportActor !== evidence["relayActorUri"] ||
        event?.["actorUri"] !== evidence["relayActorUri"] ||
        typeof evidence["hydratedAt"] !== "number" || !Number.isFinite(evidence["hydratedAt"])) return null;
    const verified = verifyOriginPost(subject, object);
    if (!verified.ok || verified.post.visibility !== "public" ||
        verified.post.authorUri !== evidence["authorUri"]) return null;
    // Page is a supported origin document but the canonical translator uses
    // Article for long-form content. Normalize only the observed copy.
    const types = Array.isArray(object["type"]) ? object["type"] : [object["type"]];
    const type = types.includes("Article") || types.includes("Page") ? "Article" : types.includes("Note") ? "Note" : null;
    if (!type) return null;
    const id = createHash("sha256").update(subject).digest("hex");
    inputActivity = {
      type: "Create", id: `urn:fedify-sidecar:relay-observation:${id}`,
      actor: verified.post.authorUri,
      object: { ...verified.post.object, type },
      ...(typeof object["published"] === "string" ? { published: object["published"] } : {}),
    };
  }
  const intent = await translator.translate(inputActivity, context);
  if (!intent || intent.visibility !== "public") return null;
  return buildPublicCanonicalEnvelope(serializeCanonicalIntent(intent), "unified", cursor);
}

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

export class UnifiedFeedBridge {
  private readonly consumers: Consumer[] = [];
  private readonly kafka: Kafka;
  private readonly retryClassifier = new DefaultRetryClassifier();
  private readonly translator = new ActivityPubToCanonicalTranslator();
  private readonly observeCtx: TranslationContext = buildObserveOnlyContext();
  private running = false;

  constructor(
    private readonly options: UnifiedFeedBridgeOptions,
    private readonly service: DurableStreamSubscriptionService,
  ) {
    if (!options.canonicalTopic.trim() || !options.stream2Topic.trim() ||
        options.canonicalTopic === options.stream2Topic) {
      throw new Error("UnifiedFeedBridge requires distinct canonical and stream2 topics");
    }
    // KafkaJS compression codecs are process-global, but this bridge can run
    // independently of the other feed consumers. Register the configured
    // decoder before constructing the client so Zstd batches never depend on
    // unrelated startup order.
    ensureRedpandaCompressionCodec();

    this.kafka = new Kafka({
      clientId: options.clientId,
      brokers: options.brokers,
      logLevel: logLevel.WARN,
      retry: {
        // Exponential backoff: 100ms base, max 8 attempts (~25s total ceiling)
        initialRetryTime: 100,
        retries: 8,
      },
    });
  }

  /**
   * Connect to both source topics and begin bridging to the unified stream.
   * Non-blocking — errors are logged so a broker hiccup at startup does not
   * prevent the HTTP server from accepting connections.
   */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    await Promise.all([
      this.startConsumer(
        `${this.options.groupId}-canonical`,
        this.options.canonicalTopic,
        (parsed, partition, offset) => this.handleCanonicalEvent(parsed, partition, offset),
      ),
      this.startConsumer(
        `${this.options.groupId}-stream2`,
        this.options.stream2Topic,
        (parsed, partition, offset) => this.handleStream2Event(parsed, partition, offset),
      ),
    ]);

    logger.info("UnifiedFeedBridge started", {
      groupId: this.options.groupId,
      topics: [this.options.canonicalTopic, this.options.stream2Topic],
    });
  }

  /** Gracefully disconnect all consumers. */
  async shutdown(): Promise<void> {
    if (!this.running) return;
    this.running = false;

    await Promise.allSettled(
      this.consumers.map((c) =>
        c.disconnect().catch((err) => {
          logger.warn("UnifiedFeedBridge: error disconnecting consumer", {
            error: err instanceof Error ? err.message : String(err),
          });
        }),
      ),
    );

    logger.info("UnifiedFeedBridge stopped");
  }

  // -------------------------------------------------------------------------
  // Internal: consumer lifecycle
  // -------------------------------------------------------------------------

  private async startConsumer(
    groupId: string,
    topic: string,
    handler: (parsed: unknown, partition: number, offset: string) => Promise<void>,
  ): Promise<void> {
    const consumer = this.kafka.consumer({
      groupId,
      sessionTimeout: 30_000,
      heartbeatInterval: 3_000,
      allowAutoTopicCreation: false,
    });

    await consumer.connect();
    await consumer.subscribe({ topic, fromBeginning: false });
    await consumer.run({
      ...MANUAL_RESOLVE_COMMIT_POLICY,
      eachBatchAutoResolve: false,
      eachBatch: (payload) => this.processBatch(payload, topic, handler),
    });

    this.consumers.push(consumer);
  }

  private async processBatch(
    payload: EachBatchPayload,
    topic: string,
    handler: (parsed: unknown, partition: number, offset: string) => Promise<void>,
  ): Promise<void> {
    const { batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale } = payload;

    for (const message of batch.messages) {
      if (!isRunning() || isStale()) return;

      const raw = message.value?.toString("utf8");
      if (!raw) {
        resolveOffset(message.offset);
        await commitOffsetsIfNecessary();
        await heartbeat();
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        logger.warn("UnifiedFeedBridge: invalid JSON, skipping", {
          topic,
          partition: batch.partition,
          offset: message.offset,
        });
        resolveOffset(message.offset);
        await commitOffsetsIfNecessary();
        await heartbeat();
        continue;
      }

      try {
        await handler(parsed, batch.partition, message.offset);
      } catch (err) {
        if (this.retryClassifier.isTransient(err)) {
          // Re-throw so KafkaJS applies exponential back-off and retries.
          throw err;
        }
        logger.error("UnifiedFeedBridge: non-retryable error, skipping message", {
          topic,
          partition: batch.partition,
          offset: message.offset,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      resolveOffset(message.offset);
      await commitOffsetsIfNecessary();
      await heartbeat();
    }
  }

  // -------------------------------------------------------------------------
  // Internal: event handlers
  // -------------------------------------------------------------------------

  /** Keep the canonical log intact; fan out only its public subset. */
  private async handleCanonicalEvent(parsed: unknown, partition: number, offset: string): Promise<void> {
    const envelope = buildPublicUnifiedEnvelope(parsed, partition, offset);
    if (envelope) this.service.publish(envelope);
  }

  private async handleStream2Event(parsed: unknown, partition: number, offset: string): Promise<void> {
    const envelope = await translatePublicStream2Envelope(parsed, partition, offset, this.translator, this.observeCtx);
    if (envelope) this.service.publish(envelope);
  }
}
