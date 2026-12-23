/**
 * Passes verified ATProto posts on to Memory, Paper's app, which shows threads,
 * hashtags and popular posts from its own store. The fediverse half is
 * InboundWorker.forwardToMemory; search reads at.ingress.v1 by itself.
 *
 * Only what Memory shows is sent: posts, their edits and deletions, and whether
 * an account is active. Likes, follows and the rest of the topic stay here.
 *
 * A consumer group of its own keeps the place: while Memory can't be reached
 * nothing is skipped, and posts already in the topic are sent on the first run.
 * Memory's writes are upserts, so sending something twice does no harm.
 *
 * On when MEMORY_AP_WEBHOOK_URL is set and ends in /ap/webhook/ingress: the same
 * server, secret (AP_BRIDGE_SECRET) and rules, at /at/webhook/ingress.
 * MEMORY_AT_WEBHOOK_URL names another address, or "off".
 */
import { type Consumer, type EachBatchPayload, Kafka, logLevel } from "kafkajs";
import { type MemoryApWebhookConfig, resolveMemoryApWebhookConfig } from "../../delivery/memory-ap-webhook-config.js";
import { ensureRedpandaCompressionCodec } from "../../streams/kafka-compression.js";
import type { AtIngressEvent } from "./AtIngressEvents.js";
import { AtIngressWebhookForwarder } from "./AtIngressWebhookForwarder.js";

const CHUNK = 50;
const POSTS = "app.bsky.feed.post";
/** Memory can't take the events themselves: sending them again won't help. */
const PERMANENT = new Set([400, 413, 422]);
const AP_PATH = "/ap/webhook/ingress";

type Logger = {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
};

/** Where to send ATProto posts, as the environment says. */
export function resolveMemoryAtWebhookConfig(env: NodeJS.ProcessEnv): MemoryApWebhookConfig {
  const set = env["MEMORY_AT_WEBHOOK_URL"]?.trim() ?? "";
  if (/^(off|false|0|no)$/iu.test(set)) return { enabled: false, reason: null };
  const ap = env["MEMORY_AP_WEBHOOK_URL"]?.trim() ?? "";
  const url = set || (ap.endsWith(AP_PATH) ? `${ap.slice(0, -AP_PATH.length)}/at/webhook/ingress` : "");
  return resolveMemoryApWebhookConfig({ MEMORY_AP_WEBHOOK_URL: url, AP_BRIDGE_SECRET: env["AP_BRIDGE_SECRET"] });
}

/** An event of at.ingress.v1 when Memory has a use for it. */
export function forMemory(raw: Buffer | null): AtIngressEvent | null {
  if (!raw) return null;
  let event: AtIngressEvent;
  try {
    event = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  if (event?.eventType === "#account") return event.account ? event : null;
  return event?.eventType === "#commit" && event.commit && event.commit.collection === POSTS ? event : null;
}

export class AtIngressToMemory {
  private consumer: Consumer | null = null;
  private readonly forwarder: Pick<AtIngressWebhookForwarder, "forwardBatch">;

  constructor(private readonly config: {
    brokers: string[];
    clientId: string;
    groupId: string;
    topic: string;
    url: string;
    secret: string;
    onDelivered?: (outcome: "delivered" | "refused", events: number) => void;
    forwarder?: Pick<AtIngressWebhookForwarder, "forwardBatch">;
  }, private readonly logger: Logger) {
    if (config.forwarder) this.forwarder = config.forwarder;
    else {
      const forwarder = new AtIngressWebhookForwarder();
      forwarder.registerEndpoint({ id: "memory", url: config.url, secret: config.secret });
      this.forwarder = forwarder;
    }
  }

  async start(): Promise<void> {
    ensureRedpandaCompressionCodec();
    const kafka = new Kafka({ clientId: `${this.config.clientId}-at-to-memory`, brokers: this.config.brokers, logLevel: logLevel.WARN });
    // Retries go on for as long as Memory can't be reached.
    const consumer = kafka.consumer({ groupId: this.config.groupId, allowAutoTopicCreation: false, sessionTimeout: 90_000, retry: { retries: 8, restartOnFailure: async () => true } });
    this.consumer = consumer;
    await consumer.connect();
    await consumer.subscribe({ topic: this.config.topic, fromBeginning: true });
    await consumer.run({ eachBatchAutoResolve: false, eachBatch: (payload) => this.handle(payload) });
    this.logger.info("ATProto posts are passed on to Memory", { topic: this.config.topic });
  }

  async stop(): Promise<void> {
    const consumer = this.consumer;
    this.consumer = null;
    await consumer?.disconnect().catch(() => undefined);
  }

  /** Sends a batch in order, moving on only past what Memory answered for. Public for tests. */
  async handle({ batch, resolveOffset, heartbeat, isRunning, isStale, commitOffsetsIfNecessary }:
    Pick<EachBatchPayload, "batch" | "resolveOffset" | "heartbeat" | "isRunning" | "isStale" | "commitOffsetsIfNecessary">): Promise<void> {
    let events: AtIngressEvent[] = [];
    const last = batch.messages.length - 1;
    for (const [index, message] of batch.messages.entries()) {
      if (!isRunning() || isStale()) return;
      const event = forMemory(message.value);
      if (event) events.push(event);
      if (events.length < CHUNK && index < last) continue;
      if (events.length) await this.send(events);
      events = [];
      resolveOffset(message.offset);
      await commitOffsetsIfNecessary();
      await heartbeat();
    }
  }

  private async send(events: AtIngressEvent[]): Promise<void> {
    const [result] = await this.forwarder.forwardBatch(events);
    if (result?.success) {
      this.config.onDelivered?.("delivered", events.length);
      return;
    }
    if (result?.statusCode && PERMANENT.has(result.statusCode)) {
      this.config.onDelivered?.("refused", events.length);
      this.logger.warn("Memory refused ATProto posts; they are left out", { status: result.statusCode, events: events.length });
      return;
    }
    this.logger.warn("Memory did not take ATProto posts; trying again", { status: result?.statusCode, error: result?.error });
    throw new Error("Memory did not take ATProto posts");
  }
}
