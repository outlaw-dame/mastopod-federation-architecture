import { createHash } from "node:crypto";
import type { AtprotoRepoRegistry } from "../../atproto/repo/AtprotoRepoRegistry.js";
import type { EventPublisher } from "../../core-domain/events/CoreIdentityEvents.js";
import { DefaultAtFirehoseConsumer, type AtFirehoseSource } from "./AtFirehoseConsumer.js";
import { RedisAtFirehoseSourceFence, type FirehoseFenceRedis } from "./RedisAtFirehoseSourceFence.js";
import { DefaultAtFirehoseCursorManager, type RedisCursorClient } from "./AtFirehoseCursorManager.js";
import { DefaultAtFirehoseDecoder } from "./AtFirehoseDecoder.js";
import { DefaultAtIngressAuditPublisher } from "./AtIngressAuditPublisher.js";
import { RedisAtIngressCheckpointStore, type RedisClient as CheckpointRedisClient } from "./AtIngressCheckpointStore.js";
import { Phase55AEventClassifier, type RedisClassifierClient } from "./AtIngressEventClassifier.js";
import {
  DefaultAtIngressVerifier,
  type AtCommitVerifier,
  type AtVerifiedCommitObserver,
} from "./AtIngressVerifier.js";
import type { SpamEvaluator } from "../../mrf/SpamEvaluator.js";
import {
  AcceptAllAtIngressRelevancePolicy,
  type AtIngressRelevancePolicy,
} from "./AtIngressRelevancePolicy.js";
import { RedisAtCrossSourceCommitDedupe } from "./AtCrossSourceCommitDedupe.js";
import { AtIngressRuntime, type AtIngressRuntimeConfig, type AtIngressRuntimeLogger } from "./AtIngressRuntime.js";
import { HttpAtIdentityResolver, type HttpAtIdentityResolverOptions } from "./HttpAtIdentityResolver.js";
import { HttpAtSyncRebuilder, type HttpAtSyncRebuilderOptions } from "./HttpAtSyncRebuilder.js";
import { AtIngressGapRecovery, type AtGapRecoveryRedis } from "./AtIngressGapRecovery.js";

type AtIngressRedisClient =
  & CheckpointRedisClient
  & RedisCursorClient
  & RedisClassifierClient
  & FirehoseFenceRedis;

export interface AtExternalFirehoseBootstrapOptions {
  runtimeConfig: AtIngressRuntimeConfig;
  redis: AtIngressRedisClient;
  eventPublisher: EventPublisher;
  repoRegistry: AtprotoRepoRegistry;
  commitVerifier?: AtCommitVerifier | null;
  logger?: AtIngressRuntimeLogger;
  identityResolverOptions?: HttpAtIdentityResolverOptions;
  /**
   * Share one resolver (and its cache) with the commit verifier, so an
   * #identity event or a key rotation clears the document both use.
   */
  identityResolver?: HttpAtIdentityResolver;
  syncRebuilderOptions?: Omit<HttpAtSyncRebuilderOptions, "repoRegistry" | "identityResolver">;
  spamEvaluator?: SpamEvaluator;
  commitObserver?: AtVerifiedCommitObserver;
  /**
   * Decides which relay frames are verified at all. Production passes the
   * "local" policy (see buildAtIngressRelevance); absent means accept all.
   */
  relevancePolicy?: AtIngressRelevancePolicy | null;
}

export type AtExternalFirehoseBootstrapResult =
  | {
      kind: "disabled";
      reason: "no_sources" | "missing_commit_verifier";
      message: string;
      sources: AtFirehoseSource[];
      runtime: null;
    }
  | {
      kind: "ready";
      runtime: AtIngressRuntime;
      sources: AtFirehoseSource[];
      identityResolver: HttpAtIdentityResolver;
      syncRebuilder: HttpAtSyncRebuilder;
      verifier: DefaultAtIngressVerifier;
      relevancePolicy: AtIngressRelevancePolicy;
    };

export function buildAtExternalFirehoseBootstrap(
  options: AtExternalFirehoseBootstrapOptions,
): AtExternalFirehoseBootstrapResult {
  if (options.runtimeConfig.sources.length === 0) {
    return {
      kind: "disabled",
      reason: "no_sources",
      message: "No external AT firehose sources were configured",
      sources: [],
      runtime: null,
    };
  }

  if (!options.commitVerifier) {
    return {
      kind: "disabled",
      reason: "missing_commit_verifier",
      message: "A production AT commit verifier is required before external firehose intake can be started",
      sources: options.runtimeConfig.sources,
      runtime: null,
    };
  }

  const decoder = new DefaultAtFirehoseDecoder();
  const checkpointStore = new RedisAtIngressCheckpointStore(options.redis);
  const cursorManager = new DefaultAtFirehoseCursorManager(options.redis, checkpointStore);
  // Set once the verifier exists; a source reports an outdated cursor only
  // after it is connected, which is after this function returns.
  let gapRecovery: AtIngressGapRecovery | null = null;
  const firehoseConsumer = new DefaultAtFirehoseConsumer(
    decoder,
    cursorManager,
    options.eventPublisher,
    options.runtimeConfig.rawTopic,
    new RedisAtFirehoseSourceFence(options.redis),
    (source) => gapRecovery?.trigger(source.url),
  );
  const classifier = new Phase55AEventClassifier(options.redis);
  const relevancePolicy = options.relevancePolicy ?? new AcceptAllAtIngressRelevancePolicy();
  const auditPublisher = new DefaultAtIngressAuditPublisher(options.eventPublisher);
  const identityResolver = options.identityResolver ?? new HttpAtIdentityResolver(options.identityResolverOptions);
  const syncRebuilder = new HttpAtSyncRebuilder({
    repoRegistry: options.repoRegistry,
    identityResolver,
    ...options.syncRebuilderOptions,
  });
  const verifier = new DefaultAtIngressVerifier(
    decoder,
    classifier,
    auditPublisher,
    options.eventPublisher,
    options.commitVerifier,
    identityResolver,
    syncRebuilder,
    options.spamEvaluator,
    options.commitObserver,
    relevancePolicy,
    new RedisAtCrossSourceCommitDedupe(options.redis),
  );
  const sweepRedis = options.redis as unknown as Partial<AtGapRecoveryRedis>;
  if (typeof sweepRedis.scan === "function" && typeof sweepRedis.del === "function" && typeof sweepRedis.get === "function") {
    gapRecovery = new AtIngressGapRecovery({
      redis: sweepRedis as AtGapRecoveryRedis,
      recoverRepo: (did, source) => verifier.recoverRepo(did, source),
      ...(options.logger ? { logger: options.logger } : {}),
    });
  }
  const runtime = new AtIngressRuntime({
    config: options.runtimeConfig,
    firehoseConsumer,
    verifier,
    logger: options.logger,
  });

  return {
    kind: "ready",
    runtime,
    sources: options.runtimeConfig.sources,
    identityResolver,
    syncRebuilder,
    verifier,
    relevancePolicy,
  };
}

export function parseAtExternalFirehoseSources(raw: string | null | undefined): AtFirehoseSource[] {
  if (!raw) {
    return [];
  }

  if (raw.length > 8192) throw new Error("External AT source list exceeds 8 KiB");
  const entries = raw
    .split(/[\n,]/g)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length > 8) throw new Error("Too many external firehose sources (maximum eight)");

  const seen = new Set<string>();
  const sources: AtFirehoseSource[] = [];

  for (const entry of entries) {
    const source = parseAtExternalFirehoseSourceEntry(entry);
    if (seen.has(source.id)) {
      continue;
    }
    seen.add(source.id);
    sources.push(source);
  }

  return sources;
}

function parseAtExternalFirehoseSourceEntry(entry: string): AtFirehoseSource {
  const pipeIndex = entry.indexOf("|");
  const sourceTypeCandidate = pipeIndex >= 0 ? entry.slice(0, pipeIndex).trim().toLowerCase() : "";
  const rawUrl = pipeIndex >= 0 ? entry.slice(pipeIndex + 1).trim() : entry;
  if (pipeIndex >= 0 && sourceTypeCandidate !== "pds" &&
      sourceTypeCandidate !== "relay") {
    throw new Error("External firehose source type must be relay or pds");
  }
  const sourceType = sourceTypeCandidate === "pds" ? "pds" : "relay";
  const normalizedUrl = normalizeExternalFirehoseSourceUrl(rawUrl);

  return {
    id: buildExternalFirehoseSourceId(sourceType, normalizedUrl),
    url: normalizedUrl,
    sourceType,
  };
}

function normalizeExternalFirehoseSourceUrl(rawUrl: string): string {
  let parsed: URL;
  try { parsed = new URL(rawUrl); }
  catch { throw new Error("Invalid external AT firehose source URL"); }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error("External AT firehose sources must use ws:// or wss://");
  }
  const loopback = ["127.0.0.1","localhost","[::1]"].includes(parsed.hostname);
  if (parsed.protocol === "ws:" && !(loopback && process.env["NODE_ENV"] === "test")) {
    throw new Error("External AT firehose requires WSS outside disposable loopback tests");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("External firehose URL must not include credentials, query or fragment");
  }
  if (!["/", "/xrpc/com.atproto.sync.subscribeRepos"].includes(parsed.pathname)) {
    throw new Error("External firehose URL must target subscribeRepos");
  }
  return parsed.toString();
}

function buildExternalFirehoseSourceId(sourceType: AtFirehoseSource["sourceType"], url: string): string {
  const digest = createHash("sha256").update(`${sourceType}|${url}`).digest("hex").slice(0, 16);
  return `${sourceType}-${digest}`;
}
