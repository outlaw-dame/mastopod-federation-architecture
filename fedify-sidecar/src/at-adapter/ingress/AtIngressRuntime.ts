import { MANUAL_RESOLVE_COMMIT_POLICY } from "../../streams/kafka-commit-policy.js";
import { Kafka, logLevel, type Consumer, type EachBatchPayload } from "kafkajs";
import type { AtFirehoseRawEnvelope } from "./AtIngressEvents.js";
import type { AtFirehoseConsumer, AtFirehoseSource } from "./AtFirehoseConsumer.js";
import type { AtRelaySelector } from "./AtRelaySelector.js";
import type { AtIngressFrameStats, AtIngressVerifier } from "./AtIngressVerifier.js";
import { metrics } from "../../metrics/index.js";
import { ensureRedpandaCompressionCodec } from "../../streams/kafka-compression.js";
import { AT_SYNC_RAW_FETCH_BYTES_PER_PARTITION, AT_SYNC_RAW_FETCH_BYTES } from "./AtExternalFirehosePayloadLimits.js";

const SLOW_FRAME_SECONDS = 5;

export interface AtIngressRuntimeConfig {
  brokers: string[];
  clientId: string;
  consumerGroupId: string;
  rawTopic: string;
  sources: AtFirehoseSource[];
  /**
   * Frames from different repos verified at the same time. Frames of one
   * repo always go in order. Default 32; 1 restores fully serial intake.
   */
  verifyConcurrency?: number;
}

export interface AtIngressRuntimeLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface AtIngressRuntimeConsumerLike {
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

export interface AtIngressRuntimeOptions {
  config: AtIngressRuntimeConfig;
  firehoseConsumer: AtFirehoseConsumer;
  verifier: AtIngressVerifier;
  /**
   * Runs the relays among the sources, one at a time. Without it every
   * source is connected at once.
   */
  relaySelector?: Pick<AtRelaySelector, "start" | "stop" | "active">;
  /** Background repo re-syncs; they start and stop with intake. */
  resyncWorker?: { start(): void; stop(): Promise<void> };
  logger?: AtIngressRuntimeLogger;
  consumerFactory?: (groupId: string) => AtIngressRuntimeConsumerLike;
  /** First pause before retrying a frame the verifier could not handle. */
  retryBaseDelayMs?: number;
  /** Longest pause between retries of the same frame. */
  retryMaxDelayMs?: number;
  /** Test seam for the retry pause. */
  sleep?: (ms: number) => Promise<void>;
  /** First wait before retrying a source that failed to connect at startup. */
  sourceRetryBaseDelayMs?: number;
  /** Longest wait between retries of such a source. */
  sourceRetryMaxDelayMs?: number;
}

const NOOP_LOGGER: AtIngressRuntimeLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export class AtIngressRuntime {
  private readonly logger: AtIngressRuntimeLogger;
  private readonly consumerFactory: (groupId: string) => AtIngressRuntimeConsumerLike;
  private consumer: AtIngressRuntimeConsumerLike | null = null;
  private started = false;
  private readonly startedSourceIds = new Set<string>();
  private readonly acceptedSources: ReadonlySet<string>;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly sourceRetryBaseDelayMs: number;
  private readonly sourceRetryMaxDelayMs: number;
  private readonly sourceRetryTimers = new Set<NodeJS.Timeout>();
  private stopping = false;
  private readonly verifyConcurrency: number;

  public constructor(private readonly options: AtIngressRuntimeOptions) {
    // The raw Kafka topic is untrusted. Only a configured upstream URL may
    // drive Redis replay tracking or the cryptographic verification pipeline.
    this.acceptedSources = new Set(options.config.sources.map(s => s.url));
    this.logger = options.logger ?? NOOP_LOGGER;
    this.consumerFactory = options.consumerFactory ?? buildKafkaConsumerFactory(options.config);
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 250;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 30_000;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.sourceRetryBaseDelayMs = options.sourceRetryBaseDelayMs ?? 5_000;
    this.sourceRetryMaxDelayMs = options.sourceRetryMaxDelayMs ?? 300_000;
    const concurrency = options.config.verifyConcurrency ?? 32;
    this.verifyConcurrency = Number.isFinite(concurrency) ? Math.min(256, Math.max(1, Math.floor(concurrency))) : 32;
  }

  private async sleepWithHeartbeat(delayMs: number, heartbeat: () => Promise<void>): Promise<void> {
    // Heartbeat at least every 3 s so a long pause does not cost the
    // consumer its partition assignment.
    let remaining = delayMs;
    while (remaining > 0) {
      const step = Math.min(remaining, 3_000);
      await this.sleep(step);
      remaining -= step;
      await heartbeat();
    }
  }

  public async start(): Promise<void> {
    if (this.started) {
      return;
    }

    const consumer = this.consumerFactory(this.options.config.consumerGroupId);
    await consumer.connect();
    await consumer.subscribe({ topic: this.options.config.rawTopic });
    await consumer.run({
      ...MANUAL_RESOLVE_COMMIT_POLICY,
      eachBatchAutoResolve: false,
      eachBatch: async (payload) => {
        await this.processBatch(payload);
      },
    });

    // Each relay or PDS is independent: one that is down at startup must not
    // keep the others from running. It is retried in the background. Only
    // when no source at all connects does startup fail.
    this.stopping = false;
    const failed: Array<{ source: AtFirehoseSource; error: unknown }> = [];
    const { relaySelector } = this.options;
    for (const source of this.options.config.sources) {
      if (relaySelector && source.sourceType === "relay") continue;
      try {
        await this.options.firehoseConsumer.start(source);
        this.startedSourceIds.add(source.id);
      } catch (error) {
        failed.push({ source, error });
      }
    }
    let relayConnected = false;
    let relayError: unknown = new Error("No ATProto relay could be reached");
    try {
      relayConnected = await relaySelector?.start() ?? false;
    } catch (error) {
      relayError = error;
    }
    if (this.startedSourceIds.size === 0 && !relayConnected && (failed.length > 0 || relaySelector)) {
      await relaySelector?.stop().catch(() => undefined);
      await consumer.stop().catch(() => undefined);
      await consumer.disconnect().catch(() => undefined);
      this.consumer = null;
      throw failed[0]?.error ?? relayError;
    }
    for (const { source, error } of failed) {
      this.logger.warn("AT firehose source failed to connect; retrying in the background", {
        sourceId: source.id,
        error: asErrorMessage(error),
      });
      this.scheduleSourceRetry(source, 1);
    }

    this.consumer = consumer;
    this.started = true;
    this.options.resyncWorker?.start();
    this.logger.info("AT ingress runtime started", {
      rawTopic: this.options.config.rawTopic,
      sources: this.options.config.sources.map((source) => source.id),
      ...(relaySelector ? { relay: relaySelector.active?.id ?? null } : {}),
    });
  }

  private scheduleSourceRetry(source: AtFirehoseSource, attempt: number): void {
    if (this.stopping) return;
    const delayMs = retryDelayMs(attempt, this.sourceRetryBaseDelayMs, this.sourceRetryMaxDelayMs);
    const timer = setTimeout(() => {
      this.sourceRetryTimers.delete(timer);
      if (this.stopping || this.startedSourceIds.has(source.id)) return;
      void this.options.firehoseConsumer.start(source).then(
        () => {
          if (this.stopping) {
            void this.options.firehoseConsumer.stop(source.id).catch(() => undefined);
            return;
          }
          this.startedSourceIds.add(source.id);
          this.logger.info("AT firehose source connected after retry", { sourceId: source.id, attempt });
        },
        (error: unknown) => {
          if (attempt === 1 || attempt % 10 === 0) {
            this.logger.warn("AT firehose source still unreachable", {
              sourceId: source.id,
              attempt,
              error: asErrorMessage(error),
            });
          }
          this.scheduleSourceRetry(source, attempt + 1);
        },
      );
    }, delayMs);
    timer.unref?.();
    this.sourceRetryTimers.add(timer);
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    for (const timer of this.sourceRetryTimers) clearTimeout(timer);
    this.sourceRetryTimers.clear();
    // Begins now: it takes no more repos while the rest shuts down.
    const resyncStop = this.options.resyncWorker?.stop().catch((error: unknown) => {
      this.logger.warn("AT re-sync worker did not stop cleanly", { error: asErrorMessage(error) });
    });
    // Stop every source at once. Each source terminates its socket as soon as
    // its stop() is called, so a slow checkpoint flush or lease release on one
    // source (for example during a Redis outage) cannot keep another source
    // ingesting while it waits its turn.
    const sourceStops = await Promise.allSettled([
      ...Array.from(this.startedSourceIds, async (sourceId) => {
        try {
          await this.options.firehoseConsumer.stop(sourceId);
        } finally {
          this.startedSourceIds.delete(sourceId);
        }
      }),
      ...(this.options.relaySelector ? [this.options.relaySelector.stop()] : []),
    ]);

    if (this.consumer) {
      try {
        await this.consumer.stop();
      } finally {
        try {
          await this.consumer.disconnect();
        } finally {
          this.consumer = null;
        }
      }
    }

    await resyncStop;
    this.started = false;
    const failure = sourceStops.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failure) throw failure.reason;
  }

  public async handleRawEnvelope(event: unknown): Promise<boolean> {
    const envelope = asAtFirehoseRawEnvelope(event);
    if (!envelope) {
      this.logger.warn("Dropping malformed at.firehose.raw.v1 envelope");
      return true;
    }

    if (!this.acceptedSources.has(envelope.source)) {
      // Do not log attacker-supplied URLs or create per-source Redis keys.
      this.logger.warn("Dropping raw AT firehose envelope for unknown source");
      return true;
    }
    if (envelope.eventType === "#info") return true;
    const stats: AtIngressFrameStats = {};
    const started = performance.now();
    const handled = await this.options.verifier.handleRawEvent(envelope, stats);
    const seconds = (performance.now() - started) / 1000;
    metrics.atIngressFrameSeconds.observe({ relevant: stats.relevant === false ? "false" : "true" }, seconds);
    if (seconds >= SLOW_FRAME_SECONDS) {
      // A slow frame holds its whole batch: name what it was.
      this.logger.warn("Slow AT firehose frame", {
        eventType: envelope.eventType,
        did: envelope.did,
        reason: stats.reason,
        seconds: Math.round(seconds * 10) / 10,
        verifyMs: stats.verifyMs,
        rebuildWaitMs: stats.rebuildWaitMs,
        rebuildMs: stats.rebuildMs,
      });
    }
    return handled;
  }

  /**
   * Verification waits on the network (DID documents, handles), so frames of
   * different repos run side by side, up to verifyConcurrency at a time. All
   * frames of one repo (the envelope's DID) run strictly in order, which
   * keeps commit chains, the cross-source duplicate check and sync rebuilds
   * per repo exactly as in a serial intake. Offsets are committed only up to
   * the last frame below which every frame has finished.
   */
  private async processBatch(payload: EachBatchPayload): Promise<void> {
    const {
      batch,
      resolveOffset,
      heartbeat,
      commitOffsetsIfNecessary,
      isRunning,
      isStale,
    } = payload;
    const messages = batch.messages;
    const batchStarted = performance.now();
    let dispatchedAt = batchStarted;
    metrics.atIngressBatchMessages.observe(messages.length);
    const done = new Array<boolean>(messages.length).fill(false);
    let watermark = 0;
    const advance = () => {
      let last: string | null = null;
      while (watermark < messages.length && done[watermark]) {
        last = messages[watermark]!.offset;
        watermark += 1;
      }
      if (last !== null) resolveOffset(last);
    };
    const lanes = new Map<string, Promise<void>>();
    const inFlight = new Set<Promise<void>>();
    let failure: unknown = null;
    // Keep the group membership alive while slow lookups run in parallel.
    const keepAlive = setInterval(() => {
      void heartbeat().catch(() => undefined);
    }, 3_000);
    keepAlive.unref?.();

    try {
      for (let index = 0; index < messages.length; index += 1) {
        if (!isRunning() || isStale() || failure !== null) break;
        const message = messages[index]!;
        const parsed = parseRawMessage(message.value);
        if (parsed.kind !== "envelope") {
          if (parsed.kind === "malformed") {
            // Malformed raw JSON is an untrusted transport error, not a
            // transient verifier failure. Do not strand the partition.
            this.logger.warn("Dropping non-JSON raw AT firehose envelope");
          }
          done[index] = true;
          advance();
          continue;
        }

        const lane = laneKey(parsed.value, message.offset);
        const previous = lanes.get(lane) ?? Promise.resolve();
        const task = previous
          .then(() => this.processEnvelope(parsed.value, batch, message.offset, heartbeat, isRunning, isStale))
          .then((handled) => {
            if (!handled) return;
            done[index] = true;
            advance();
          })
          .catch((error: unknown) => {
            failure ??= error;
          });
        lanes.set(lane, task);
        inFlight.add(task);
        void task.finally(() => {
          inFlight.delete(task);
          if (lanes.get(lane) === task) lanes.delete(lane);
        });
        while (inFlight.size >= this.verifyConcurrency) {
          await Promise.race(inFlight);
        }
        if (index % 100 === 99) await commitOffsetsIfNecessary();
      }
    } catch (error) {
      failure ??= error;
    } finally {
      dispatchedAt = performance.now();
      // Never leave lanes running past this batch: after a rebalance the
      // same partition is fetched again, and a second lane for one repo
      // would break its ordering.
      await Promise.all(inFlight);
      clearInterval(keepAlive);
      const ended = performance.now();
      metrics.atIngressBatchSeconds.observe({ phase: "total" }, (ended - batchStarted) / 1000);
      metrics.atIngressBatchSeconds.observe({ phase: "tail" }, (ended - dispatchedAt) / 1000);
    }
    if (failure !== null) throw failure;
    await commitOffsetsIfNecessary();
    await heartbeat();
  }

  /**
   * Handle one envelope, retrying in place while the verifier reports an
   * outage. Returns false only when the consumer stopped first, so the frame
   * stays uncommitted and is read again.
   */
  private async processEnvelope(
    envelope: unknown,
    batch: EachBatchPayload["batch"],
    offset: string,
    heartbeat: () => Promise<void>,
    isRunning: () => boolean,
    isStale: () => boolean,
  ): Promise<boolean> {
    // The verifier records deterministic failures on at.verify-failed.v1
    // and reports them handled. What still comes back unhandled is a
    // storage or broker outage that every later frame would hit too, so
    // retry this frame in place with a growing pause. Throwing instead
    // would restart the consumer group on every attempt.
    for (let attempt = 1; ; attempt += 1) {
      if (!isRunning() || isStale()) return false;
      let handled = false;
      let failure: unknown;
      try {
        handled = await this.handleRawEnvelope(envelope);
      } catch (error) {
        failure = error;
      }
      if (handled) return true;
      if (!isRunning() || isStale()) return false;
      const delayMs = retryDelayMs(attempt, this.retryBaseDelayMs, this.retryMaxDelayMs);
      if (attempt === 1 || attempt % 10 === 0) {
        this.logger.warn("AT ingress verifier could not handle a raw firehose envelope; retrying", {
          topic: batch.topic,
          partition: batch.partition,
          offset,
          attempt,
          retryInMs: delayMs,
          ...(failure !== undefined ? { error: asErrorMessage(failure) } : {}),
        });
      }
      await this.sleepWithHeartbeat(delayMs, heartbeat);
    }
  }
}

function buildKafkaConsumerFactory(
  config: AtIngressRuntimeConfig,
): (groupId: string) => Consumer {
  ensureRedpandaCompressionCodec();

  const kafka = new Kafka({
    clientId: `${config.clientId}-at-ingress`,
    brokers: config.brokers,
    logLevel: logLevel.WARN,
    retry: {
      initialRetryTime: 100,
      retries: 8,
    },
  });

  return (groupId: string) => kafka.consumer({
    groupId,
    allowAutoTopicCreation: false,
    // KafkaJS defaults to a 1 MiB partition fetch. A legitimate 5 MiB
    // CBOR frame expands to ~6.67 MiB inside the raw JSON envelope.
    maxBytesPerPartition: AT_SYNC_RAW_FETCH_BYTES_PER_PARTITION,
    maxBytes: AT_SYNC_RAW_FETCH_BYTES,
  });
}

function readMessageValue(value: Buffer | Uint8Array | null): string | null {
  if (!value) {
    return null;
  }
  return Buffer.from(value).toString("utf8");
}

function retryDelayMs(attempt: number, baseMs: number, maxMs: number): number {
  const exponent = Math.min(attempt - 1, 20);
  const capped = Math.min(maxMs, baseMs * 2 ** exponent);
  // Up to 20% jitter so replicas do not retry in step after an outage.
  return Math.round(capped * (0.8 + Math.random() * 0.2));
}

function asErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const RAW_EVENTS = new Set(["#commit", "#identity", "#account", "#sync", "#info"]);
const MAX_RAW_CBOR_BASE64_BYTES = 7 * 1024 * 1024;

function asAtFirehoseRawEnvelope(event: unknown): AtFirehoseRawEnvelope | null {
  if (!event || typeof event !== "object" || Array.isArray(event)) return null;

  const e = event as Record<string, unknown>;
  if (typeof e["source"] !== "string" ||
      e["source"].length === 0 || e["source"].length > 2048 ||
      typeof e["rawCborBase64"] !== "string" ||
      e["rawCborBase64"].length === 0 ||
      e["rawCborBase64"].length > MAX_RAW_CBOR_BASE64_BYTES ||
      typeof e["eventType"] !== "string" || !RAW_EVENTS.has(e["eventType"]) ||
      typeof e["receivedAt"] !== "string" ||
      e["receivedAt"].length > 64 ||
      !Number.isSafeInteger(e["seq"])) return null;
  const seq = e["seq"] as number;
  if (seq < 0 && !(e["eventType"] === "#info" && seq === -1)) return null;
  const sourceType = e["sourceType"];
  if (sourceType !== undefined && sourceType !== "relay" && sourceType !== "pds") return null;
  const did = e["did"];
  if (did !== undefined && did !== null &&
      (typeof did !== "string" || did.length > 2048)) return null;
  return event as AtFirehoseRawEnvelope;
}

type ParsedRawMessage =
  | { kind: "empty" }
  | { kind: "malformed" }
  | { kind: "envelope"; value: unknown };

function parseRawMessage(value: Buffer | Uint8Array | null): ParsedRawMessage {
  const text = readMessageValue(value);
  if (!text) return { kind: "empty" };
  try {
    return { kind: "envelope", value: JSON.parse(text) };
  } catch {
    return { kind: "malformed" };
  }
}

/** Frames of one repo share a lane; anything without a usable DID gets its own. */
function laneKey(envelope: unknown, offset: string): string {
  if (envelope && typeof envelope === "object") {
    const did = (envelope as Record<string, unknown>)["did"];
    if (typeof did === "string" && did.startsWith("did:") && did.length <= 2048) return did;
  }
  return `offset:${offset}`;
}
