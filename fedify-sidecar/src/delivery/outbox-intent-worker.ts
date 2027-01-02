import type { ContentTermScreen } from "../content-terms/ContentTermScreen.js";
import { HandlerProgress } from "./handler-progress.js";
import {
  RedisStreamsQueue,
  type OutboxIntent,
  type OutboundJob,
  backoffMs,
} from "../queue/sidecar-redis-queue.js";
import { isRedisStreamCapacityError } from "../queue/redis-stream-retention.js";
import {
  applyActivityPubOutboundDeliveryPolicy,
  type ActivityPubOutboundDeliveryPolicy,
} from "../protocol-bridge/projectors/activitypub/ActivityPubDeliveryPolicy.js";
import type { ActivityPubBridgeActivityHints } from "../protocol-bridge/events/ActivityPubBridgeEvents.js";
import {
  normalizeAndDedupeOutboundTargets,
  OutboundWebhookValidationError,
} from "./outbound-webhook.js";
import type { RemoteSharedInboxCache } from "./RemoteSharedInboxCache.js";
import { metrics } from "../metrics/index.js";
import type { ActivityEventMeta, RedPandaProducer } from "../streams/redpanda-producer.js";
import { logger } from "../utils/logger.js";
import { carriesPrivatePost, postMadePrivate } from "../utils/searchConsent.js";
import {
  APDM_OUTBOX_INTENT_MAX_AGE_MS,
  outboxIntentAgeMs,
} from "./apdm-replay-horizon.js";
import {
  createRedisOutboxIntentDelaySchedulerFromEnv,
  type OutboxIntentDelayScheduler,
} from "./outbox-intent-delay-scheduler.js";

export interface OutboxIntentWorkerConfig {
  concurrency: number;
  outboundJobMaxAttempts: number;
  activityPubOutboundDeliveryPolicy: ActivityPubOutboundDeliveryPolicy;
  delayScheduler?: OutboxIntentDelayScheduler;
  /**
   * Legacy construction seam retained temporarily for source compatibility.
   * APDM delivery targets already carry the authoritative per-recipient
   * sharedInboxUrl resolved by ActivityPods, so the worker deliberately does
   * not perform sidecar actor rediscovery. Missing sharedInboxUrl falls back
   * to the recipient's personal inbox.
   */
  sharedInboxCache?: RemoteSharedInboxCache;
  /**
   * Inboxes of ActivityPub relays that accepted our relay Follow. Public
   * local posts (and their Update/Delete) are also delivered there, the way
   * Mastodon and Pleroma publish to relays, so relays can re-share them.
   */
  relayTargetProvider?: RelayTargetProvider;
  /**
   * Embeds a Linked Data signature (RsaSignature2017) in what is published to
   * relays, so the servers a relay passes it to can verify it is the actor's
   * without fetching it again. Returns null to send it unsigned.
   */
  relayActivitySigner?: RelayActivitySigner;
  /** Our operator's content terms: a matching post by one of our users is not federated (either protocol). */
  contentTerms?: ContentTermScreen | null;
  /** Told of every activity our accounts commit, once, whoever it is addressed to (discovery/ReactedPosts). Never throws. */
  onCommitted?: (activity: Record<string, unknown>, actorUri: string) => void;
  /** Longest a relay signature may hold up fan-out before the relay gets the activity unsigned (default 5 s). */
  relaySignatureDeadlineMs?: number;
  /**
   * Fewest distinct recipients behind a shared inbox before it is used
   * (default 2). 1 sends to any advertised shared inbox, the old behaviour
   * (escape hatch: OUTBOUND_SHARED_INBOX_MIN_RECIPIENTS=1).
   */
  sharedInboxMinRecipients?: number;
}

export interface RelayTargetProvider {
  getAcceptedRelayTargets(): Promise<Array<{ inboxUrl: string; deliveryUrl: string; targetDomain: string }>>;
  isLocalRelayActor?(actorUri: string): boolean;
}

const DEFAULT_RELAY_SIGNATURE_DEADLINE_MS = 5_000;

export interface RelayActivitySigner {
  signActivityLd(actorUri: string, activity: Record<string, unknown>): Promise<Record<string, unknown> | null>;
}

/** Activity types a relay re-shares (or needs, to retract what it shared). */
const RELAYABLE_ACTIVITY_TYPES = new Set(["Create", "Announce", "Update"]);

/** A Delete, or the Undo of a boost: takes back what relays passed on. */
function withdrawsContent(activity: Record<string, unknown>, activityType: string): boolean {
  if (activityType === "Delete") return true;
  const object = activity["object"];
  return activityType === "Undo" && object !== null && typeof object === "object" && !Array.isArray(object) &&
    (object as Record<string, unknown>)["type"] === "Announce";
}

class OutboxIntentProcessingError extends Error {
  constructor(
    message: string,
    public readonly permanent: boolean,
  ) {
    super(message);
    this.name = "OutboxIntentProcessingError";
  }
}

export class OutboxIntentWorker {
  private readonly queue: RedisStreamsQueue;
  private readonly redpanda: RedPandaProducer | null;
  private readonly config: OutboxIntentWorkerConfig;
  private readonly delayScheduler: OutboxIntentDelayScheduler | null;
  private isRunning = false;
  private activeJobs = 0;
  private readonly handlerProgress = new HandlerProgress();

  getHandlerProgress() { return this.handlerProgress.snapshot(); }
  private schedulerStartup: Promise<void> | null = null;
  // This process owns one worker lifetime. Retain the settled stop promise
  // so a later loop exit or repeated signal cannot close the scheduler twice.
  private stopInFlight: Promise<void> | null = null;

  constructor(
    queue: RedisStreamsQueue,
    redpanda: RedPandaProducer | null,
    config: OutboxIntentWorkerConfig,
  ) {
    this.queue = queue;
    this.redpanda = redpanda;
    this.config = config;
    this.delayScheduler = config.delayScheduler ?? null;
  }

  async start(): Promise<void> {
    if (!this.delayScheduler) {
      throw new Error("Outbox intent worker requires a durable delay scheduler before queue consumption");
    }
    if (this.stopInFlight) return;
    if (this.schedulerStartup) throw new Error("Outbox intent worker already started");
    const scheduler = this.delayScheduler;
    this.schedulerStartup = Promise.resolve().then(() => scheduler.start());

    try {
      await this.schedulerStartup;
      // Shutdown may have begun while the scheduler connected or promoted
      // due work. Never reopen admission or read the queue in that case.
      if (this.stopInFlight) return;
      this.isRunning = true;
      logger.info("Outbox intent worker started", {
        concurrency: this.config.concurrency,
        outboundJobMaxAttempts: this.config.outboundJobMaxAttempts,
      });
      for await (const { messageId, intent } of this.queue.consumeOutboxIntents()) {
        if (!this.isRunning) break;

        while (this.isRunning && this.activeJobs >= this.config.concurrency) {
          await this.sleep(100);
        }
        // The read may already be pending in Valkey. Leave it unacknowledged
        // for recovery rather than dispatching new work during shutdown.
        if (!this.isRunning) break;

        this.handlerProgress.observe(() => this.processIntent(messageId, intent)).catch((error: Error) => {
          logger.error("Unhandled error in outbox intent processing", {
            intentId: intent.intentId,
            error: error.message,
          });
        });
      }
    } finally {
      // Loop exit and external shutdown share one drain. A prefetched
      // entry can be abandoned while an earlier active intent still needs
      // the scheduler to persist a retry before acknowledging its source.
      await this.stop().catch(error => {
        logger.error(
          { error: error instanceof Error ? error.message : String(error) },
          "Failed to stop outbox-intent delay scheduler",
        );
      });
    }
  }

  stop(): Promise<void> {
    this.isRunning = false;
    if (this.stopInFlight) return this.stopInFlight;
    this.stopInFlight = Promise.resolve().then(() => this.drainAndStop());
    return this.stopInFlight;
  }

  private async drainAndStop(): Promise<void> {
    // Startup may have opened a connection before rejecting. Await its
    // settlement (the process-wide shutdown deadline still applies), then
    // close any resources it acquired. The start caller retains the error.
    if (this.schedulerStartup) await this.schedulerStartup.catch(() => {});
    const timeoutAt = Date.now() + 30_000;
    while (this.activeJobs > 0 && Date.now() < timeoutAt) {
      await this.sleep(100);
    }

    if (this.schedulerStartup && this.delayScheduler) await this.delayScheduler.stop();
    logger.info("Outbox intent worker stopped", { remainingJobs: this.activeJobs });
  }

  protected async processIntent(messageId: string, intent: OutboxIntent): Promise<void> {
    // `intent` is reassigned below once accepted relay inboxes are added.
    this.activeJobs++;
    let parkingAlreadyFutureIntent = false;

    try {
      this.assertIntentWithinReplayHorizon(intent, "processing start");

      if (intent.notBeforeMs > 0 && Date.now() < intent.notBeforeMs) {
        parkingAlreadyFutureIntent = true;
        await this.persistDelayedReplacementAndAck(messageId, intent);
        metrics.queueMessagesProcessed.inc({ topic: "outbox_intent", status: "deferred" });
        logger.debug("Outbox intent not ready, parked in durable delayed store", {
          intentId: intent.intentId,
          notBefore: new Date(intent.notBeforeMs).toISOString(),
        });
        return;
      }

      const state = await this.queue.getOutboxIntentState(intent.intentId);
      if (state.completedAt) {
        await this.queue.ack("outbox_intent", messageId);
        metrics.queueMessagesProcessed.inc({ topic: "outbox_intent", status: "duplicate" });
        metrics.queueProcessingLatency.observe(
          { topic: "outbox_intent" },
          Math.max(0, (state.completedAt - intent.createdAt) / 1000),
        );
        logger.debug("Outbox intent already completed, acknowledged duplicate", {
          intentId: intent.intentId,
          completedAt: state.completedAt,
        });
        return;
      }

      const activity = this.parseIntentActivity(intent);

      // Content terms: a post by one of our users that matches an enforced term goes nowhere, neither to
      // ActivityPub servers nor to the event log that feeds ATProto, relays and search.
      const termDecision = await this.config.contentTerms?.screenLocal(activity, intent.activityId, intent.actorUri) ?? null;
      if (termDecision?.appliedAction === "reject") {
        await this.queue.markOutboxIntentCompleted(intent.intentId);
        await this.queue.ack("outbox_intent", messageId);
        metrics.queueMessagesProcessed.inc({ topic: "outbox_intent", status: "content_terms" });
        logger.info("Outbox intent withheld by content terms", {
          intentId: intent.intentId,
          activityId: intent.activityId,
          actorUri: intent.actorUri,
        });
        return;
      }

      const relayed = await this.withRelayTargets(intent, activity);
      intent = relayed.intent;
      const relayDeliveryUrls = relayed.relayDeliveryUrls;

      // Stream1 is the provider-wide observation log for committed local public
      // ActivityPub activity. Its publication is therefore independent of
      // whether this intent has any remote delivery targets or whether later
      // delivery normalization succeeds. The Redis state marker suppresses
      // ordinary reprocessing. A crash after the broker ACK but before the
      // marker is persisted can still replay physically, so consumers must
      // dedupe by the stable outboxIntentId carried in the RedPanda record.
      if (!state.eventLogPublishedAt) {
        await this.publishEventLog(intent, activity);
        await this.queue.markOutboxIntentEventLogPublished(intent.intentId);
        this.config.onCommitted?.(activity, intent.actorUri);
      }

      // A committed Activity with no remote recipients is a legitimate APDM
      // outcome, not a malformed delivery request. Complete it after durable
      // observation without manufacturing a recipient or a second routing path.
      if (intent.targets.length === 0) {
        const enqueueResult = await this.queue.enqueueOutboundBatchForIntent(intent.intentId, []);
        await this.queue.markOutboxIntentCompleted(intent.intentId);
        await this.queue.ack("outbox_intent", messageId);
        metrics.queueMessagesProcessed.inc({ topic: "outbox_intent", status: "observation" });
        metrics.queueProcessingLatency.observe(
          { topic: "outbox_intent" },
          Math.max(0, (Date.now() - intent.createdAt) / 1000),
        );
        logger.info("Zero-target outbox intent completed after local observation", {
          intentId: intent.intentId,
          activityId: intent.activityId,
          // Whether it went to Stream1 (and so to the ATProto bridge) depends on these.
          activityType: typeof activity["type"] === "string" ? activity["type"] : undefined,
          visibility: intent.meta?.visibility,
          isPublicActivity: intent.meta?.isPublicActivity,
          explicitObservationOnly: this.isExplicitObservationOnlyIntent(intent),
          outboundEnqueued: enqueueResult.enqueued,
          jobCount: enqueueResult.jobCount,
        });
        return;
      }

      // ActivityPods is the APDM recipient authority and has already resolved
      // each remote actor's personal inbox plus optional endpoints.sharedInbox.
      // Re-normalize and dedupe that durable target snapshot, but never fetch a
      // remote actor again here merely to discover a shared inbox. This keeps
      // shared-inbox use optional: supplied exact endpoint when known, personal
      // inbox fallback when absent.
      // A shared inbox is used only when it saves requests (two or more
      // recipients behind it); a one-to-one activity such as a Follow goes
      // to the recipient's own inbox, as Mastodon sends it. The webhook
      // boundary decides that with the whole recipient set and keeps one
      // target per shared inbox, so a target's recorded deliveryUrl is kept
      // here; the threshold applies only to targets that carry none.
      const normalizedTargets = normalizeAndDedupeOutboundTargets(
        intent.targets,
        {
          maxTargetsPerRequest: Math.max(intent.targets.length, 1),
          sharedInboxMinRecipients: this.config.sharedInboxMinRecipients ?? 2,
          honorDecidedDeliveryUrl: true,
        },
      );
      if (normalizedTargets.targets.length === 0) {
        throw new OutboxIntentProcessingError(
          "Outbox intent does not contain any valid delivery targets",
          true,
        );
      }

      if (normalizedTargets.invalidTargetCount > 0 || normalizedTargets.duplicateTargetCount > 0) {
        logger.warn("Outbox intent targets required runtime normalization", {
          intentId: intent.intentId,
          invalidTargetCount: normalizedTargets.invalidTargetCount,
          duplicateTargetCount: normalizedTargets.duplicateTargetCount,
        });
      }

      const outboundJobs = await this.buildOutboundJobs(
        intent,
        activity,
        normalizedTargets.targets,
        relayDeliveryUrls,
      );

      this.assertIntentWithinReplayHorizon(intent, "outbound fan-out");

      const enqueueResult = await this.queue.enqueueOutboundBatchForIntent(
        intent.intentId,
        outboundJobs,
      );

      await this.queue.markOutboxIntentCompleted(intent.intentId);
      await this.queue.ack("outbox_intent", messageId);

      metrics.queueMessagesProcessed.inc({
        topic: "outbox_intent",
        status: enqueueResult.enqueued ? "success" : "deduped",
      });
      metrics.queueProcessingLatency.observe(
        { topic: "outbox_intent" },
        Math.max(0, (Date.now() - intent.createdAt) / 1000),
      );

      logger.info("Outbox intent completed", {
        intentId: intent.intentId,
        activityId: intent.activityId,
        targetCount: normalizedTargets.targets.length,
        outboundEnqueued: enqueueResult.enqueued,
        jobCount: enqueueResult.jobCount,
      });
    } catch (error) {
      // A future-dated intent has not attempted ActivityPub processing yet. If
      // its durable parking transition fails, leave the original Stream entry
      // pending and surface the infrastructure error without consuming a
      // business retry attempt or manufacturing another replacement.
      if (parkingAlreadyFutureIntent) {
        throw error;
      }
      // A full outbound stream (or DLQ) is infrastructure backpressure. Leave
      // the intent pending for reclaim and spend no business retry attempt.
      if (isRedisStreamCapacityError(error)) {
        throw error;
      }

      const message = error instanceof Error ? error.message : String(error);
      const permanent = this.isPermanentFailure(error);
      const nextAttempt = intent.attempt + 1;

      if (permanent || nextAttempt >= intent.maxAttempts) {
        await this.queue.moveToDlq(
          "outbox_intent",
          {
            ...intent,
            attempt: nextAttempt,
            lastError: message,
          },
          permanent ? message : "Max attempts exceeded",
        );
        await this.queue.ack("outbox_intent", messageId);
        metrics.queueMessagesProcessed.inc({ topic: "outbox_intent", status: "dlq" });
        logger.warn("Outbox intent moved to DLQ", {
          intentId: intent.intentId,
          permanent,
          attempt: nextAttempt,
          error: message,
        });
      } else {
        const delay = backoffMs(nextAttempt);
        const replacement = {
          ...intent,
          attempt: nextAttempt,
          notBeforeMs: Date.now() + delay,
          lastError: message,
        };
        await this.persistDelayedReplacementAndAck(messageId, replacement);
        metrics.queueMessagesProcessed.inc({ topic: "outbox_intent", status: "retry" });
        logger.warn("Outbox intent failed, scheduled durable delayed retry", {
          intentId: intent.intentId,
          attempt: nextAttempt,
          retryAt: new Date(replacement.notBeforeMs).toISOString(),
          error: message,
        });
      }

      metrics.queueProcessingLatency.observe(
        { topic: "outbox_intent" },
        Math.max(0, (Date.now() - intent.createdAt) / 1000),
      );
    } finally {
      this.activeJobs--;
    }
  }

  private async persistDelayedReplacementAndAck(messageId: string, intent: OutboxIntent): Promise<void> {
    if (!this.delayScheduler) {
      throw new Error("Outbox intent delayed work requires a durable delay scheduler");
    }
    await this.delayScheduler.persistReplacementAndAck(messageId, intent);
  }

  private isExplicitObservationOnlyIntent(intent: OutboxIntent): boolean {
    return Boolean(
      intent.bridgeHints &&
      typeof intent.bridgeHints === "object" &&
      !Array.isArray(intent.bridgeHints) &&
      intent.bridgeHints["observationOnly"] === true,
    );
  }

  private assertIntentWithinReplayHorizon(intent: OutboxIntent, boundary: string): void {
    const intentAgeMs = outboxIntentAgeMs(intent.createdAt);
    if (intentAgeMs === null) {
      throw new OutboxIntentProcessingError(
        `Outbox intent has an invalid or implausibly future createdAt timestamp at ${boundary}`,
        true,
      );
    }
    if (intentAgeMs > APDM_OUTBOX_INTENT_MAX_AGE_MS) {
      throw new OutboxIntentProcessingError(
        `Outbox intent exceeded the ${APDM_OUTBOX_INTENT_MAX_AGE_MS} ms APDM replay residence limit at ${boundary}`,
        true,
      );
    }
  }

  private parseIntentActivity(intent: OutboxIntent): Record<string, unknown> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(intent.activity);
    } catch (error) {
      throw new OutboxIntentProcessingError(
        `Outbox intent activity is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new OutboxIntentProcessingError(
        "Outbox intent activity must be a JSON object",
        true,
      );
    }

    return parsed as Record<string, unknown>;
  }

  private async publishEventLog(
    intent: OutboxIntent,
    activity: Record<string, unknown>,
  ): Promise<void> {
    const activityType = typeof activity["type"] === "string" ? activity["type"] : undefined;
    const isLifecycleRemoval =
      activityType === "Delete" ||
      activityType === "Tombstone" ||
      (activityType === "Undo" && intent.meta?.isDeleteOrTombstone === true);

    // ActivityPub "unlisted" activities are still addressed to Public (usually
    // via cc) and therefore belong to the public federation event stream. Search
    // and discovery eligibility remain separately constrained by searchConsent
    // and isPublicIndexable metadata.
    const isPublicActivity =
      (intent.meta?.isPublicActivity === true ||
        intent.meta?.visibility === "public" ||
        intent.meta?.visibility === "unlisted") &&
      !carriesPrivatePost(activity);

    if (isLifecycleRemoval) {
      if (!this.redpanda) {
        throw new OutboxIntentProcessingError(
          "RedPanda producer is unavailable for tombstone publication",
          false,
        );
      }

      const objectValue = activity["object"];
      const objectId =
        typeof objectValue === "string"
          ? objectValue
          : this.extractObjectId(objectValue);

      await this.redpanda.publishTombstone({
        activityId: intent.activityId,
        objectId,
        actorUri: intent.actorUri,
        deletedAt: intent.createdAt,
        outboxIntentId: intent.intentId,
        streamTimestamp: intent.createdAt,
      });
    }

    if (!isPublicActivity) {
      // An edit that makes a public post private never enters the public
      // stream, so say (by id only) that the public copy must go.
      const objectId = postMadePrivate(activity, intent.actorUri);
      if (!objectId) return;
      if (!this.redpanda) {
        throw new OutboxIntentProcessingError("RedPanda producer is unavailable for visibility change publication", false);
      }
      await this.redpanda.publishTombstone({
        activityId: intent.activityId,
        objectId,
        actorUri: intent.actorUri,
        deletedAt: intent.createdAt,
        outboxIntentId: intent.intentId,
        streamTimestamp: intent.createdAt,
        reason: "made_private",
      });
      return;
    }

    if (!this.redpanda) {
      throw new OutboxIntentProcessingError(
        "RedPanda producer is unavailable for local public activity publication",
        false,
      );
    }

    // Lifecycle records and ActivityPub lifecycle activities are separate
    // outputs. A federation-public Delete/relevant Undo therefore appears in
    // Stream1 + firehose and also gets a tombstone, symmetric with Stream2.
    await this.redpanda.publishToStream1({
      activity,
      actorUri: intent.actorUri,
      publishedAt: intent.createdAt,
      origin: "local",
      meta: intent.meta as ActivityEventMeta | undefined,
      outboxIntentId: intent.intentId,
      streamTimestamp: intent.createdAt,
    });
  }

  /**
   * Add accepted relay inboxes to a federation-public local activity.
   * Only "public" (not unlisted) posts that allow discovery are relayed; a
   * relay failure never blocks delivery to real recipients.
   */
  /**
   * The intent with accepted relay inboxes added, and the delivery URLs that
   * are relays. Every accepted relay in the target list counts, including one
   * an earlier attempt already added, so a retried intent is still signed.
   */
  private async withRelayTargets(
    intent: OutboxIntent,
    activity: Record<string, unknown>,
  ): Promise<{ intent: OutboxIntent; relayDeliveryUrls: Set<string> }> {
    const none = { intent, relayDeliveryUrls: new Set<string>() };
    const provider = this.config.relayTargetProvider;
    if (!provider) return none;
    const activityType = typeof activity["type"] === "string" ? activity["type"] : "";
    const withdraws = withdrawsContent(activity, activityType);
    if (!withdraws && !RELAYABLE_ACTIVITY_TYPES.has(activityType)) return none;
    const isPublic =
      intent.meta?.visibility === "public" ||
      (intent.meta?.visibility === undefined && intent.meta?.isPublicActivity === true);
    if (!isPublic || carriesPrivatePost(activity)) return none;
    // Relays put a post in front of servers its author never addressed, so it
    // takes the author's explicit public discovery consent: indexable (or a
    // public searchableBy) and not discoverable: false. Unknown consent stays off.
    // A removal needs none: servers that got the post through a relay hear of it no other way, also when the
    // author has turned discovery off since.
    if (!withdraws && intent.meta?.isPublicIndexable !== true) return none;
    if (!withdraws && intent.meta?.searchConsent?.actorDiscoverable === false) return none;
    if (provider.isLocalRelayActor?.(intent.actorUri)) return none;

    let relayTargets: Awaited<ReturnType<RelayTargetProvider["getAcceptedRelayTargets"]>>;
    try {
      relayTargets = await provider.getAcceptedRelayTargets();
    } catch (error) {
      logger.warn("Relay targets unavailable; delivering without relays", {
        intentId: intent.intentId,
        error: error instanceof Error ? error.message : String(error),
      });
      return none;
    }
    if (relayTargets.length === 0) return none;
    const relayDeliveryUrls = new Set(relayTargets.map((t) => t.deliveryUrl));
    const known = new Set(intent.targets.map((t) => t.deliveryUrl ?? t.inboxUrl));
    const added = relayTargets
      .filter((t) => !known.has(t.deliveryUrl))
      .map((t) => ({ inboxUrl: t.inboxUrl, deliveryUrl: t.deliveryUrl, targetDomain: t.targetDomain }));
    if (added.length === 0) return { intent, relayDeliveryUrls };
    metrics.queueMessagesProcessed.inc({ topic: "outbox_intent_relay_targets", status: "added" });
    return { intent: { ...intent, targets: [...intent.targets, ...added] }, relayDeliveryUrls };
  }

  private async buildOutboundJobs(
    intent: OutboxIntent,
    activity: Record<string, unknown>,
    normalizedTargets: Array<{ deliveryUrl: string; targetDomain: string }>,
    relayDeliveryUrls: ReadonlySet<string> = new Set(),
  ): Promise<OutboundJob[]> {
    const bridgeHints = this.normalizeBridgeHints(intent.bridgeHints);
    const bodies = normalizedTargets.map((target) =>
      applyActivityPubOutboundDeliveryPolicy(
        activity,
        target.targetDomain,
        bridgeHints,
        this.config.activityPubOutboundDeliveryPolicy,
      ),
    );

    // One signing request per distinct relay body, all at once, under one
    // deadline: a slow signer delays fan-out by at most that, never more.
    const signed = new Map<string, Promise<Record<string, unknown>>>();
    const relayBodyKeys = normalizedTargets.map((target, i) => {
      if (!relayDeliveryUrls.has(target.deliveryUrl)) return null;
      const key = JSON.stringify(bodies[i]);
      if (!signed.has(key)) signed.set(key, this.signForRelay(intent, bodies[i]!));
      return key;
    });
    const signedByKey = new Map<string, Record<string, unknown>>();
    await Promise.all(
      [...signed].map(async ([key, pending]) => signedByKey.set(key, await pending)),
    );

    return normalizedTargets.map((target, i) => {
      const key = relayBodyKeys[i];
      const body = (key !== null && key !== undefined ? signedByKey.get(key) : undefined) ?? bodies[i]!;
      return this.outboundJob(intent, target, body);
    });
  }

  /**
   * What a relay passes on reaches servers that never got it from us, so it
   * carries a Linked Data signature they can verify. Signing never blocks
   * publication: on any failure the relay gets the activity unsigned, as before.
   */
  private async signForRelay(
    intent: OutboxIntent,
    activity: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const signer = this.config.relayActivitySigner;
    if (!signer || "signature" in activity) return activity;
    const deadlineMs = this.config.relaySignatureDeadlineMs ?? DEFAULT_RELAY_SIGNATURE_DEADLINE_MS;
    let timer: NodeJS.Timeout | undefined;
    try {
      const signed = await Promise.race([
        signer.signActivityLd(intent.actorUri, activity),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            metrics.queueMessagesProcessed.inc({ topic: "outbox_intent_relay_ld_signature", status: "timeout" });
            resolve(null);
          }, deadlineMs);
          timer.unref?.();
        }),
      ]);
      if (signed && signed["id"] === activity["id"] && signed["signature"]) {
        metrics.queueMessagesProcessed.inc({ topic: "outbox_intent_relay_ld_signature", status: "signed" });
        return signed;
      }
      metrics.queueMessagesProcessed.inc({ topic: "outbox_intent_relay_ld_signature", status: "declined" });
    } catch (error) {
      metrics.queueMessagesProcessed.inc({ topic: "outbox_intent_relay_ld_signature", status: "failed" });
      logger.warn("Relay LD signature unavailable; publishing unsigned", {
        intentId: intent.intentId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
    return activity;
  }

  private outboundJob(
    intent: OutboxIntent,
    target: { deliveryUrl: string; targetDomain: string },
    body: Record<string, unknown>,
  ): OutboundJob {
    return {
      jobId: `${intent.activityId}::${target.deliveryUrl}`,
      activityId: intent.activityId,
      actorUri: intent.actorUri,
      activity: JSON.stringify(body),
      targetInbox: target.deliveryUrl,
      targetDomain: target.targetDomain,
      attempt: 0,
      maxAttempts: this.config.outboundJobMaxAttempts,
      notBeforeMs: 0,
      meta: intent.meta,
    };
  }

  private normalizeBridgeHints(
    bridgeHints: OutboxIntent["bridgeHints"],
  ): ActivityPubBridgeActivityHints | undefined {
    if (!bridgeHints || typeof bridgeHints !== "object" || Array.isArray(bridgeHints)) {
      return undefined;
    }

    const noteLinkPreviewUrls = Array.isArray(bridgeHints["noteLinkPreviewUrls"])
      ? bridgeHints["noteLinkPreviewUrls"].filter(
          (value): value is string => typeof value === "string" && value.trim().length > 0,
        )
      : undefined;

    return noteLinkPreviewUrls && noteLinkPreviewUrls.length > 0
      ? { noteLinkPreviewUrls }
      : undefined;
  }

  private extractObjectId(objectValue: unknown): string | undefined {
    if (!objectValue || typeof objectValue !== "object" || Array.isArray(objectValue)) {
      return undefined;
    }

    const value = objectValue as Record<string, unknown>;
    return typeof value["id"] === "string" ? value["id"] : undefined;
  }

  private isPermanentFailure(error: unknown): boolean {
    if (error instanceof OutboxIntentProcessingError) return error.permanent;
    if (error instanceof OutboundWebhookValidationError) {
      return error.statusCode >= 400 && error.statusCode < 500;
    }
    return false;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export function createOutboxIntentWorker(
  queue: RedisStreamsQueue,
  redpanda: RedPandaProducer | null,
  overrides: Partial<OutboxIntentWorkerConfig> & {
    activityPubOutboundDeliveryPolicy: ActivityPubOutboundDeliveryPolicy;
  },
): OutboxIntentWorker {
  const config: OutboxIntentWorkerConfig = {
    concurrency: parseInt(process.env["OUTBOX_INTENT_CONCURRENCY"] || "8", 10),
    outboundJobMaxAttempts: parseInt(process.env["OUTBOUND_MAX_ATTEMPTS"] || "10", 10),
    delayScheduler: createRedisOutboxIntentDelaySchedulerFromEnv(),
    sharedInboxMinRecipients: parseSharedInboxMinRecipients(process.env["OUTBOUND_SHARED_INBOX_MIN_RECIPIENTS"]),
    ...overrides,
  };

  return new OutboxIntentWorker(queue, redpanda, config);
}
/** OUTBOUND_SHARED_INBOX_MIN_RECIPIENTS: a whole number from 1; default 2. */
export function parseSharedInboxMinRecipients(raw: string | undefined): number {
  const value = Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isInteger(value) && value >= 1 && value <= 1_000_000 ? value : 2;
}
