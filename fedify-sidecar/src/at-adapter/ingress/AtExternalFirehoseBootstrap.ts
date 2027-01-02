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
import type { RelayFeedCounts } from "../../discovery/RelayFeedCounts.js";
import type { LikedTogether } from "../../discovery/LikedTogether.js";
import type { RelayPostCounts } from "../../discovery/RelayPostCounts.js";
import type { RelayTagCounts } from "../../discovery/RelayTagCounts.js";
import type { RelayLinkCounts } from "../../discovery/RelayLinkCounts.js";
import type { RelayTagPosts } from "../../discovery/RelayTagPosts.js";
import { RelevanceAtFirehosePrefilter } from "./AtFirehosePrefilter.js";
import { RedisAtCrossSourceCommitDedupe } from "./AtCrossSourceCommitDedupe.js";
import { AtIngressRuntime, type AtIngressRuntimeConfig, type AtIngressRuntimeLogger } from "./AtIngressRuntime.js";
import { AtRelaySelector, RedisAtRelayStore } from "./AtRelaySelector.js";
import { HttpAtIdentityResolver, type HttpAtIdentityResolverOptions } from "./HttpAtIdentityResolver.js";
import { HttpAtSyncRebuilder, type HttpAtSyncRebuilderOptions } from "./HttpAtSyncRebuilder.js";
import { AtIngressGapRecovery, type AtGapRecoveryRedis } from "./AtIngressGapRecovery.js";
import { RedisAtIngressResyncQueue, type AtResyncQueueLimits } from "./AtIngressResyncQueue.js";
import { AtIngressResyncWorker } from "./AtIngressResyncWorker.js";
import { AtIngressHttpClient } from "./AtIngressHttpClient.js";
import type { ConversationRecheck } from "../../federation/conversation-backfill/ConversationRecheck.js";
import {
  AppViewThreadIndex,
  AtThreadBackfill,
  ConstellationThreadIndex,
  RedisAtThreadBackfillClaims,
  type AtThreadBackfillEvent,
  type AtThreadBackfillLimits,
  type AtThreadBackfillRedis,
} from "./AtThreadBackfill.js";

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
  /** Counts hashtags across everything the relays send, for trending. Works where the prefilter runs. */
  tagCounts?: Pick<RelayTagCounts, "observe">;
  /** Counts likes and reposts across everything the relays send, for popular posts. Works where the prefilter runs. */
  postCounts?: Pick<RelayPostCounts, "observe">;
  /** Remembers where the newest posts of each hashtag are, so one can be opened. Works where the prefilter runs. */
  tagPosts?: Pick<RelayTagPosts, "observe">;
  /** Counts likes of feeds, for trending feeds. Works where the prefilter runs. */
  feedCounts?: Pick<RelayFeedCounts, "observe">;
  /** Counts the web pages posts link to and remembers where those posts are. Works where the prefilter runs. */
  links?: { counts: Pick<RelayLinkCounts, "observe">; posts: Pick<RelayTagPosts, "observe"> };
  /** Finds videos the same people like, for Clips. Works where the prefilter runs. */
  likedTogether?: Pick<LikedTogether, "observe">;
  /**
   * Drop irrelevant frames before the raw topic instead of after it. On unless
   * false; has no effect when every frame is relevant (AT_INGRESS_RELEVANCE=all).
   */
  prefilter?: boolean;
  /**
   * Listen to one relay at a time, with the others as backups. On unless
   * false, which connects to every relay at once.
   */
  singleRelay?: boolean;
  /** How long the relay in use may send nothing before a backup takes over (default 60 s). */
  relayIdleMs?: number;
  /**
   * Repo re-syncs run in the background, so one slow PDS can't hold up other
   * accounts. On unless enabled is false, which runs new ones in place
   * again and only finishes what is already queued: frames left parked would
   * otherwise be replayed over newer state one day.
   */
  backgroundResync?: { enabled?: boolean; concurrency?: number; limits?: Partial<AtResyncQueueLimits> };
  /** A later look at tagged first posts' replies (ConversationRecheck). */
  conversationRecheck?: ConversationRecheck | null;
  /**
   * Conversation backfill: a verified reply brings in its parent, the
   * thread's first post and the rest of the thread, each read from its
   * author's PDS and proven. On unless enabled is false.
   */
  threadBackfill?: {
    enabled?: boolean;
    /** AppView used to list a thread's posts and their counts. */
    appViewUrl?: string | null;
    /** Constellation backlink index; when set, it lists the thread instead. */
    constellationUrl?: string | null;
    limits?: Partial<AtThreadBackfillLimits>;
    isLocalDid?(did: string): Promise<boolean>;
    onEvent?(event: AtThreadBackfillEvent): void;
  };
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
      /** Reads threads and single posts from their authors' PDSes; null when that is off. */
      threadBackfill: AtThreadBackfill | null;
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
  const relevancePolicy = options.relevancePolicy ?? new AcceptAllAtIngressRelevancePolicy();
  const prefilter = options.prefilter !== false && relevancePolicy.mode !== "all"
    ? new RelevanceAtFirehosePrefilter(relevancePolicy, undefined, undefined, options.tagCounts, options.postCounts, options.tagPosts, options.feedCounts, options.links, options.likedTogether)
    : undefined;
  const firehoseConsumer = new DefaultAtFirehoseConsumer(
    decoder,
    cursorManager,
    options.eventPublisher,
    options.runtimeConfig.rawTopic,
    new RedisAtFirehoseSourceFence(options.redis),
    (source) => gapRecovery?.trigger(source.url),
    prefilter,
  );
  const classifier = new Phase55AEventClassifier(options.redis);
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
  const resyncQueue = new RedisAtIngressResyncQueue(options.redis, options.backgroundResync?.limits);
  verifier.setResyncQueue(resyncQueue, { acceptNew: options.backgroundResync?.enabled !== false });
  const resyncWorker = new AtIngressResyncWorker({
    queue: resyncQueue,
    processor: verifier,
    ...(options.backgroundResync?.concurrency ? { concurrency: options.backgroundResync.concurrency } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  const sweepRedis = options.redis as unknown as Partial<AtGapRecoveryRedis>;
  if (typeof sweepRedis.scan === "function" && typeof sweepRedis.del === "function" && typeof sweepRedis.get === "function") {
    gapRecovery = new AtIngressGapRecovery({
      redis: sweepRedis as AtGapRecoveryRedis,
      recoverRepo: (did, source) => verifier.recoverRepo(did, source),
      ...(options.logger ? { logger: options.logger } : {}),
    });
  }
  let threadBackfill: AtThreadBackfill | null = null;
  const threadRedis = options.redis as unknown as Partial<AtThreadBackfillRedis>;
  if (
    options.threadBackfill?.enabled !== false &&
    typeof threadRedis.set === "function" &&
    typeof threadRedis.get === "function" &&
    typeof threadRedis.del === "function"
  ) {
    const settings = options.threadBackfill ?? {};
    // Public addresses only: index URLs come from configuration, but the
    // client is the same SSRF-safe one the PDS reads use.
    const indexHttp = new AtIngressHttpClient({ timeoutMs: 8_000, maxAttempts: 2 });
    const index = settings.constellationUrl
      ? new ConstellationThreadIndex(indexHttp, settings.constellationUrl)
      : settings.appViewUrl === null
        ? undefined
        : new AppViewThreadIndex(indexHttp, settings.appViewUrl ?? "https://public.api.bsky.app");
    const backfill = new AtThreadBackfill({
      fetchRecord: (did, collection, rkey) => syncRebuilder.fetchProvenRecord(did, collection, rkey),
      ...(index ? { index } : {}),
      claims: new RedisAtThreadBackfillClaims(threadRedis as AtThreadBackfillRedis),
      publish: (post) => verifier.publishThreadPost(post),
      ...(settings.isLocalDid ? { isLocalDid: settings.isLocalDid } : {}),
      onBusy: (uri) => void options.conversationRecheck?.scheduleSoon("at", uri),
      ...(settings.limits ? { limits: settings.limits } : {}),
      ...(settings.onEvent ? { onEvent: settings.onEvent } : {}),
    });
    threadBackfill = backfill;
    verifier.setThreadBackfill(backfill);
    if (options.conversationRecheck) {
      const recheck = options.conversationRecheck;
      recheck.register("at", (uri) => backfill.open(uri));
      verifier.setConversationRecheck((uri) => void recheck.schedule("at", uri));
    }
  }
  const relays = options.runtimeConfig.sources.filter((source) => source.sourceType === "relay");
  const relaySelector = options.singleRelay !== false && relays.length > 1
    ? new AtRelaySelector({
      relays,
      consumer: firehoseConsumer,
      store: new RedisAtRelayStore(options.redis),
      // What followed accounts posted while no relay was connected.
      onSwitched: (relay) => gapRecovery?.require(relay.url),
      ...(options.relayIdleMs ? { idleMs: options.relayIdleMs } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    })
    : undefined;
  const runtime = new AtIngressRuntime({
    config: options.runtimeConfig,
    firehoseConsumer,
    verifier,
    resyncWorker,
    ...(relaySelector ? { relaySelector } : {}),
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
    threadBackfill,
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
