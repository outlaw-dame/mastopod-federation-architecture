/**
 * Public streams other apps and servers subscribe to, by protocol, through
 * the sidecar. On by default; PUBLIC_STREAMS=false turns it off.
 *
 *   PUBLIC_STREAMS_REPLAY_HOURS        how far back replay reaches (default and most: 72)
 *   PUBLIC_STREAMS_REPLAY_MAX_EVENTS   most entries kept per stream (default 20000), so memory stays bounded
 *   PUBLIC_STREAMS_MAX_CONNECTIONS     most subscriber connections on this replica (default 500)
 *   PUBLIC_STREAMS_WRITER_GROUP_ID     consumer group that fills the buffer (default public-streams-writer-v1)
 */
import { Redis } from "ioredis";
import type { FastifyInstance } from "fastify";
import { logger } from "../utils/logger.js";
import type { PublicStreamName } from "./catalog.js";
import { PublicStreamBuffer } from "./PublicStreamBuffer.js";
import { PublicStreamGrantStore } from "./PublicStreamGrantStore.js";
import { PublicStreamHub } from "./PublicStreamHub.js";
import { registerPublicStreamRoutes } from "./routes.js";
import { PublicStreamWriter } from "./PublicStreamWriter.js";
import { publicFirehoseConfigFromEnv } from "./firehose/config.js";
import { PublicFirehoseAccess } from "./firehose/PublicFirehoseAccess.js";
import { PublicFirehoseMirror, publicBrokerClient } from "./firehose/PublicFirehoseMirror.js";
import { registerPublicFirehoseRoutes } from "./firehose/routes.js";

export interface PublicStreamsConfig {
  enabled: boolean;
  windowMs: number;
  maxEntries: number;
  maxConnections: number;
  writerGroupId: string;
}

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

export function publicStreamsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PublicStreamsConfig {
  return {
    enabled: (env["PUBLIC_STREAMS"] ?? "").trim().toLowerCase() !== "false",
    windowMs: intEnv(env, "PUBLIC_STREAMS_REPLAY_HOURS", 72, 1, 72) * 3_600_000,
    maxEntries: intEnv(env, "PUBLIC_STREAMS_REPLAY_MAX_EVENTS", 20_000, 100, 1_000_000),
    maxConnections: intEnv(env, "PUBLIC_STREAMS_MAX_CONNECTIONS", 500, 1, 10_000),
    writerGroupId: (env["PUBLIC_STREAMS_WRITER_GROUP_ID"] ?? "").trim() || "public-streams-writer-v1",
  };
}

export interface PublicStreamsHandle {
  stop(): Promise<void>;
}

/** Register the routes now (before listen) and start filling the buffer. Null when off. */
export function startPublicStreams(deps: {
  app: FastifyInstance;
  redisUrl: string;
  brokers: string[];
  topics: Readonly<Record<PublicStreamName, string>>;
  adminToken?: string;
  sidecarToken?: string;
  config?: PublicStreamsConfig;
}): PublicStreamsHandle | null {
  const config = deps.config ?? publicStreamsConfigFromEnv();
  if (!config.enabled) {
    logger.info("[PublicStreams] Off (PUBLIC_STREAMS=false)");
    return null;
  }
  const redis = new Redis(deps.redisUrl);
  const blocking = new Redis(deps.redisUrl, { maxRetriesPerRequest: null });
  let lastRedisError = 0;
  const onRedisError = (error: Error) => {
    if (Date.now() - lastRedisError < 60_000) return;
    lastRedisError = Date.now();
    logger.warn({ error: error.message }, "[PublicStreams] Valkey connection error");
  };
  redis.on("error", onRedisError);
  blocking.on("error", onRedisError);
  const buffer = new PublicStreamBuffer(redis, { windowMs: config.windowMs, maxEntries: config.maxEntries });
  const grants = new PublicStreamGrantStore(redis);
  const hub = new PublicStreamHub(buffer, blocking, { maxConnections: config.maxConnections, isGrantLive: (id) => grants.isLive(id) });
  hub.start();
  registerPublicStreamRoutes(deps.app, { hub, grants, windowMs: buffer.windowMs, adminToken: deps.adminToken || undefined, sidecarToken: deps.sidecarToken || undefined });
  const writer = new PublicStreamWriter(buffer, { brokers: deps.brokers, groupId: config.writerGroupId, topics: deps.topics });
  void writer.start().catch((error) => logger.error({ error: String(error) }, "[PublicStreams] Writer failed to start"));
  logger.info({ replayHours: buffer.windowMs / 3_600_000, maxEntriesPerStream: buffer.maxEntries, maxConnections: config.maxConnections }, "[PublicStreams] On");

  // The opt-in direct firehose, once its broker exists.
  let mirror: PublicFirehoseMirror | null = null;
  try {
    const firehose = publicFirehoseConfigFromEnv();
    if (firehose) {
      const access = new PublicFirehoseAccess(firehose, publicBrokerClient(firehose, "fedify-public-firehose-access"), redis);
      registerPublicFirehoseRoutes(deps.app, { access, config: firehose, adminToken: deps.adminToken || undefined, sidecarToken: deps.sidecarToken || undefined });
      mirror = new PublicFirehoseMirror(firehose, { brokers: deps.brokers, topics: deps.topics });
      void mirror.start().catch((error) => logger.error({ error: String(error) }, "[PublicFirehose] Mirror failed to start"));
      logger.info({ publicAddress: firehose.publicAddress, retentionHours: firehose.retentionMs / 3_600_000 }, "[PublicFirehose] On");
    }
  } catch (error) {
    logger.error({ error: error instanceof Error ? error.message : String(error) }, "[PublicFirehose] Off: its settings are incomplete");
  }

  return {
    async stop() {
      await mirror?.stop();
      await writer.stop();
      hub.stop();
      redis.disconnect();
    },
  };
}
