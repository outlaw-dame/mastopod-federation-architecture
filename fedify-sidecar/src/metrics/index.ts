/**
 * Prometheus Metrics for Fedify Sidecar
 * 
 * Provides comprehensive monitoring for:
 * - Delivery performance (latency, success/failure)
 * - Queue depth and processing
 * - Connection pooling
 * - Signature caching
 * - Stream processing
 */

import { Registry, Counter, Histogram, Gauge, collectDefaultMetrics } from "prom-client";

// Create a custom registry
export const registry = new Registry();

// Collect default Node.js metrics
collectDefaultMetrics({ register: registry });

// ============================================================================
// Delivery Metrics
// ============================================================================

export const deliveriesTotal = new Counter({
  name: "federation_deliveries_total",
  help: "Total number of delivery attempts",
  labelNames: ["domain", "type", "status"] as const,
  registers: [registry],
});

export const deliveryLatency = new Histogram({
  name: "federation_delivery_latency_seconds",
  help: "Delivery latency in seconds",
  labelNames: ["domain", "type", "status"] as const,
  buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [registry],
});

export const deliveriesOptimized = new Counter({
  name: "federation_deliveries_optimized_total",
  help: "Number of deliveries saved by shared inbox optimization",
  labelNames: ["domain", "type"] as const,
  registers: [registry],
});

export const batchDeliveryDuration = new Histogram({
  name: "federation_batch_delivery_duration_seconds",
  help: "Duration of batch delivery processing",
  buckets: [0.5, 1, 2.5, 5, 10, 30, 60],
  registers: [registry],
});

// ============================================================================
// Queue Metrics
// ============================================================================

export const queueDepth = new Gauge({
  name: "federation_queue_depth",
  help: "Current depth of message queues",
  labelNames: ["topic"] as const,
  registers: [registry],
});

export const queueMessagesProcessed = new Counter({
  name: "federation_queue_messages_processed_total",
  help: "Total messages processed from queues",
  labelNames: ["topic", "status"] as const,
  registers: [registry],
});

export const queueProcessingLatency = new Histogram({
  name: "federation_queue_processing_latency_seconds",
  help: "Time from enqueue to processing completion",
  labelNames: ["topic"] as const,
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 5, 30],
  registers: [registry],
});

// ============================================================================
// Signature Metrics
// ============================================================================

export const signatureCacheHits = new Counter({
  name: "federation_signature_cache_hits_total",
  help: "HTTP signature cache hits",
  registers: [registry],
});

export const signatureCacheMisses = new Counter({
  name: "federation_signature_cache_misses_total",
  help: "HTTP signature cache misses",
  registers: [registry],
});

export const signatureGenerationLatency = new Histogram({
  name: "federation_signature_generation_latency_seconds",
  help: "Time to generate HTTP signatures",
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5],
  registers: [registry],
});

// ============================================================================
// Connection Pool Metrics
// ============================================================================

export const connectionPoolSize = new Gauge({
  name: "federation_connection_pool_size",
  help: "Number of connection pools (per domain)",
  registers: [registry],
});

export const activeConnections = new Gauge({
  name: "federation_active_connections",
  help: "Number of active HTTP connections",
  labelNames: ["domain"] as const,
  registers: [registry],
});

// ============================================================================
// Stream Metrics
// ============================================================================

export const streamMessagesPublished = new Counter({
  name: "federation_stream_messages_published_total",
  help: "Total messages published to streams",
  labelNames: ["stream"] as const,
  registers: [registry],
});

export const streamMessagesConsumed = new Counter({
  name: "federation_stream_messages_consumed_total",
  help: "Total messages consumed from streams",
  labelNames: ["stream"] as const,
  registers: [registry],
});

export const streamLag = new Gauge({
  name: "federation_stream_consumer_lag",
  help: "Messages a Redpanda reader has yet to read, checked every five minutes",
  labelNames: ["group", "topic", "partition"] as const,
  registers: [registry],
});

// ============================================================================
// Inbox Metrics
// ============================================================================

export const inboxActivitiesReceived = new Counter({
  name: "federation_inbox_activities_received_total",
  help: "Total activities received in inbox",
  labelNames: ["type", "source_domain"] as const,
  registers: [registry],
});

export const inboxSignatureVerification = new Counter({
  name: "federation_inbox_signature_verification_total",
  help: "HTTP signature verification results",
  labelNames: ["result"] as const,
  registers: [registry],
});

export const inboxProcessingLatency = new Histogram({
  name: "federation_inbox_processing_latency_seconds",
  help: "Time to process incoming activities",
  labelNames: ["type"] as const,
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 5],
  registers: [registry],
});

// ============================================================================
// OpenSearch Metrics
// ============================================================================

export const opensearchIndexLatency = new Histogram({
  name: "federation_opensearch_index_latency_seconds",
  help: "Time to index activities in OpenSearch",
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 5],
  registers: [registry],
});

export const opensearchIndexTotal = new Counter({
  name: "federation_opensearch_index_total",
  help: "Total activities indexed in OpenSearch",
  labelNames: ["status"] as const,
  registers: [registry],
});

export const opensearchBulkSize = new Histogram({
  name: "federation_opensearch_bulk_size",
  help: "Number of documents per bulk index operation",
  buckets: [1, 5, 10, 25, 50, 100, 250],
  registers: [registry],
});

// ============================================================================
// Error Metrics
// ============================================================================

export const errorsTotal = new Counter({
  name: "federation_errors_total",
  help: "Total errors by category",
  labelNames: ["category", "code"] as const,
  registers: [registry],
});

// ============================================================================
// Additional Delivery Metrics (for delivery worker)
// ============================================================================

export const deliverySuccess = new Counter({
  name: "fedify_delivery_success_total",
  help: "Total successful deliveries",
  labelNames: ["domain"] as const,
  registers: [registry],
});

export const deliveryRetries = new Counter({
  name: "fedify_delivery_retries_total",
  help: "Total delivery retries",
  labelNames: ["domain"] as const,
  registers: [registry],
});

export const deliveryDlq = new Counter({
  name: "fedify_delivery_dlq_total",
  help: "Total deliveries moved to DLQ",
  labelNames: ["domain"] as const,
  registers: [registry],
});

export const deliveryDuplicatesSkipped = new Counter({
  name: "fedify_delivery_duplicates_skipped_total",
  help: "Total duplicate deliveries skipped",
  labelNames: ["domain"] as const,
  registers: [registry],
});

// ============================================================================
// Additional Inbound Metrics
// ============================================================================

export const inboundReceived = new Counter({
  name: "fedify_inbound_received_total",
  help: "Total inbound activities received",
  labelNames: ["domain"] as const,
  registers: [registry],
});

export const inboundProcessed = new Counter({
  name: "fedify_inbound_processed_total",
  help: "Total inbound activities processed",
  labelNames: ["domain"] as const,
  registers: [registry],
});

export const inboundErrors = new Counter({
  name: "fedify_inbound_errors_total",
  help: "Total inbound processing errors",
  registers: [registry],
});

export const inboundSignatureFailures = new Counter({
  name: "fedify_inbound_signature_failures_total",
  help: "Total inbound signature verification failures",
  labelNames: ["domain"] as const,
  registers: [registry],
});

export const inboundLatency = new Histogram({
  name: "fedify_inbound_latency_seconds",
  help: "Inbound processing latency in seconds",
  labelNames: ["domain"] as const,
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5],
  registers: [registry],
});

export const inboundActivityPubActivities = new Counter({
  name: "fedify_inbound_activitypub_activities_total",
  help: "Total ActivityPub inbound activities by stage and activity type",
  labelNames: ["stage", "activity_type"] as const,
  registers: [registry],
});

export const federationBlockDecisions = new Counter({
  name: "fedify_federation_block_decisions_total",
  help: "Server block-list matches by severity, the edge that checked (ingress, domain-check, public-stream, discovery, media) and whether it was enforced",
  labelNames: ["severity", "point", "enforced"] as const,
  registers: [registry],
});

export const moderationListsInForce = new Gauge({
  name: "fedify_moderation_lists_in_force",
  help: "1 while this server's block lists (server-blocks) or listed words (words) are loaded and enforced, 0 when they are not",
  labelNames: ["list"] as const,
  registers: [registry],
});

export const contentTermDecisions = new Counter({
  name: "fedify_content_term_decisions_total",
  help: "Posts matched by a content term, by tier, source (ap, at, local, read) and outcome (rejected, would-reject, other-use, unjudged)",
  labelNames: ["tier", "protocol", "outcome"] as const,
  registers: [registry],
});

export const contentHarmPosts = new Counter({
  name: "fedify_content_harm_posts_total",
  help: "Public posts counted by the harm check, by source (ap, at, local) and outcome (read, suspect, asked, harmful, its kinds, left-out, unanswered, unread, skipped)",
  labelNames: ["protocol", "outcome"] as const,
  registers: [registry],
});

export const apRelayHydration = new Counter({
  name: "fedify_ap_relay_hydration_total",
  help: "Relay Announce{object: URL} hydration attempts by outcome (hydrated, skipped, rejected, error) and reason",
  labelNames: ["outcome", "reason"] as const,
  registers: [registry],
});

export const memoryApWebhookDeliveries = new Counter({
  name: "fedify_memory_ap_webhook_deliveries_total",
  help: "Relay and sidecar-actor posts sent to Memory's AP webhook, by outcome (delivered, refused, failed)",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const memoryAtWebhookEvents = new Counter({
  name: "fedify_memory_at_webhook_events_total",
  help: "ATProto events passed on to Memory, by outcome (delivered, refused)",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const storiesFromElsewhere = new Counter({
  name: "fedify_stories_from_elsewhere_total",
  help: "Stories from other apps and servers, by network and outcome (taken, gone, left-out)",
  labelNames: ["network", "outcome"] as const,
  registers: [registry],
});

export const apConversationBackfillPosts = new Counter({
  name: "fedify_ap_conversation_backfill_posts_total",
  help: "Posts handled by conversation backfill, by outcome (published, unchanged, screened, rejected, fetch-failed, known) and how they were found",
  labelNames: ["outcome", "route"] as const,
  registers: [registry],
});

export const apConversationBackfillPasses = new Counter({
  name: "fedify_ap_conversation_backfill_passes_total",
  help: "Conversation backfill pass outcomes (done without an observed cutoff or transient failure; truncated; incomplete; skipped-busy; skipped-source-rate; skipped-cooldown; no-thread; error)",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const apConversationBackfillRoutes = new Counter({
  name: "fedify_ap_conversation_backfill_routes_total",
  help: "How conversation backfill read a thread: context collection, activity history, or replies crawl",
  labelNames: ["route"] as const,
  registers: [registry],
});

export const atThreadBackfillPosts = new Counter({
  name: "fedify_at_thread_backfill_posts_total",
  help: "Posts handled by ATProto thread backfill, by outcome (published, unchanged, absent, failed, known, hidden) and how they were found (parent, root, thread)",
  labelNames: ["outcome", "route"] as const,
  registers: [registry],
});

export const atThreadBackfillPasses = new Counter({
  name: "fedify_at_thread_backfill_passes_total",
  help: "ATProto thread backfill passes by outcome (done, skipped-busy, skipped-cooldown, no-thread, error)",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

// ============================================================================
// Outbound Webhook Metrics
// ============================================================================

export const outboundWebhookRequestsTotal = new Counter({
  name: "fedify_outbound_webhook_requests_total",
  help: "Total outbound webhook requests by terminal status",
  labelNames: ["status"] as const,
  registers: [registry],
});

export const outboundWebhookTargetCount = new Histogram({
  name: "fedify_outbound_webhook_target_count",
  help: "Number of delivery targets submitted per outbound webhook request",
  buckets: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
  registers: [registry],
});

export const outboundWebhookQueueingLatency = new Histogram({
  name: "fedify_outbound_webhook_queueing_latency_seconds",
  help: "Time spent validating and enqueueing outbound delivery jobs per webhook request",
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

export const outboundWebhookTargetsDedupedTotal = new Counter({
  name: "fedify_outbound_webhook_targets_deduped_total",
  help: "Number of duplicate or invalid outbound webhook targets skipped before enqueue",
  labelNames: ["reason"] as const,
  registers: [registry],
});

export const outboundWebhookBackpressureRejectionsTotal = new Counter({
  name: "fedify_outbound_webhook_backpressure_rejections_total",
  help: "Number of outbound webhook requests rejected due to queue backpressure",
  labelNames: ["reason"] as const,
  registers: [registry],
});

// ============================================================================
// Protocol Bridge Metrics
// ============================================================================

export const protocolBridgeProjectionOutcomes = new Counter({
  name: "fedify_protocol_bridge_projection_outcomes_total",
  help: "Protocol bridge projection outcomes by direction, outcome, and reason",
  labelNames: ["direction", "outcome", "reason"] as const,
  registers: [registry],
});

export const atIngressCrossSourceDuplicates = new Counter({
  name: "fedify_at_ingress_cross_source_duplicates_total",
  help: "ATProto commits skipped because another relay or PDS already delivered the same repo revision",
  labelNames: ["source_host"] as const,
  registers: [registry],
});

export const atFirehoseFramesBySource = new Counter({
  name: "fedify_at_firehose_frames_total",
  help: "Frames taken from each configured ATProto relay or PDS firehose",
  labelNames: ["source_host", "source_type"] as const,
  registers: [registry],
});

export const atFirehosePrefilter = new Counter({
  name: "fedify_at_firehose_prefilter_total",
  help: "Relay frames by what the filter in front of the raw topic did: kept, kept_recent_repo (repo had a kept frame lately), kept_unclassified (no DID or lookup failed), dropped",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const atFirehoseOutdatedCursor = new Counter({
  name: "fedify_at_firehose_outdated_cursor_total",
  help: "Times an ATProto relay or PDS said our cursor was older than it keeps, so frames were missed",
  labelNames: ["source_host"] as const,
  registers: [registry],
});

export const atIngressGapRecoveryRepos = new Counter({
  name: "fedify_at_ingress_gap_recovery_repos_total",
  help: "Followed ATProto repos checked after a missed-frames gap, by outcome",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const atIngressRecoveredRecords = new Counter({
  name: "fedify_at_ingress_recovered_records_total",
  help: "ATProto records published late because a repo rebuild found them written while we weren't listening",
  registers: [registry],
});

export const atIngressResyncs = new Counter({
  name: "fedify_at_ingress_resyncs_total",
  help: "Background ATProto repo re-syncs by outcome (done, retry with frames parked, backoff, dropped)",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const atIngressResyncSeconds = new Histogram({
  name: "fedify_at_ingress_resync_seconds",
  help: "Time one background ATProto repo re-sync took to read the repo's head and missed records",
  buckets: [0.1, 0.5, 2, 5, 15, 30, 60, 120],
  registers: [registry],
});

export const atIngressResyncFrames = new Counter({
  name: "fedify_at_ingress_resync_frames_total",
  help: "ATProto frames that met a re-sync of their repo (parked, overflow: no room, waiting: next try scheduled)",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const atIngressResyncPendingRepos = new Gauge({
  name: "fedify_at_ingress_resync_pending_repos",
  help: "ATProto repos waiting for a re-sync or being re-synced",
  registers: [registry],
});

export const atIngressResyncParkedBytes = new Gauge({
  name: "fedify_at_ingress_resync_parked_bytes",
  help: "Bytes of ATProto frames parked in Redis behind a re-sync",
  registers: [registry],
});

export const atIngressFrameSeconds = new Histogram({
  name: "fedify_at_ingress_frame_seconds",
  help: "Time to handle one external ATProto frame, by relevance (relevant frames include CAR, signature and DID work)",
  labelNames: ["relevant"] as const,
  buckets: [0.001, 0.005, 0.02, 0.1, 0.5, 2, 5, 15, 60],
  registers: [registry],
});

export const atIngressBatchMessages = new Histogram({
  name: "fedify_at_ingress_batch_messages",
  help: "Raw ATProto frames per fetched batch",
  buckets: [1, 10, 50, 200, 500, 1000, 2000, 5000],
  registers: [registry],
});

export const atIngressBatchSeconds = new Histogram({
  name: "fedify_at_ingress_batch_seconds",
  help: "Time to handle one batch of raw ATProto frames, and (phase=tail) the part spent waiting for its slowest frames after the last was started",
  labelNames: ["phase"] as const,
  buckets: [0.05, 0.2, 1, 2, 5, 10, 30, 60, 120],
  registers: [registry],
});

export const atIngressRelevanceDecisions = new Counter({
  name: "fedify_at_ingress_relevance_decisions_total",
  help: "External ATProto relay frames by relevance decision, before any CAR, signature or DID work",
  labelNames: ["relevant", "scope", "reason"] as const,
  registers: [registry],
});

export const atIngressFollowedTagPosts = new Counter({
  name: "fedify_at_ingress_followed_tag_posts_total",
  help: "New ATProto posts from repos nobody here follows, looked at for followed hashtags: checked (raw scan), candidate (scan matched, sent to verification), kept (verified and tagged)",
  labelNames: ["stage"] as const,
  registers: [registry],
});

export const atIngressTopicSamplePosts = new Counter({
  name: "fedify_at_ingress_topic_sample_posts_total",
  help: "ATProto posts looked at for the capped topic sample: candidate (sent to verification), ok (taken), and why others were not (seen, total, tag, author, not_sampled, error)",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const apRelaySubscriptionAttempts = new Counter({
  name: "fedify_ap_relay_subscription_attempts_total",
  help: "AP relay subscription outcomes by relay and status",
  labelNames: ["relay", "status"] as const,
  registers: [registry],
});

export const originReconciliationJobsTotal = new Counter({
  name: "fedify_origin_reconciliation_jobs_total",
  help: "Origin reconciliation job outcomes by result and scheduling reason",
  labelNames: ["result", "reason"] as const,
  registers: [registry],
});

export const originReconciliationFetchesTotal = new Counter({
  name: "fedify_origin_reconciliation_fetches_total",
  help: "Origin reconciliation fetch attempts by host and result",
  labelNames: ["origin_host", "result"] as const,
  registers: [registry],
});

export const originReconciliationFetchLatency = new Histogram({
  name: "fedify_origin_reconciliation_fetch_latency_seconds",
  help: "Origin reconciliation fetch latency by host",
  labelNames: ["origin_host"] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [registry],
});

export const originReconciliationNoopTotal = new Counter({
  name: "fedify_origin_reconciliation_noop_total",
  help: "Origin reconciliation polls that observed no meaningful change",
  labelNames: ["origin_host"] as const,
  registers: [registry],
});

export const originReconciliationChangedTotal = new Counter({
  name: "fedify_origin_reconciliation_changed_total",
  help: "Origin reconciliation polls that observed meaningful change",
  labelNames: ["origin_host"] as const,
  registers: [registry],
});

export const originReconciliationHostBackoffTotal = new Counter({
  name: "fedify_origin_reconciliation_host_backoff_total",
  help: "Origin reconciliation host-level deferrals and permanent stops",
  labelNames: ["origin_host", "reason"] as const,
  registers: [registry],
});

// ============================================================================
// Feed Metrics
// ============================================================================

export const feedRequestsTotal = new Counter({
  name: "fedify_feed_requests_total",
  help: "Feed API requests grouped by endpoint and terminal status",
  labelNames: ["endpoint", "status"] as const,
  registers: [registry],
});

export const feedRequestLatency = new Histogram({
  name: "fedify_feed_request_latency_seconds",
  help: "Feed API request latency in seconds by endpoint",
  labelNames: ["endpoint"] as const,
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

export const feedHydrationOmissionsTotal = new Counter({
  name: "fedify_feed_hydration_omissions_total",
  help: "Hydration omissions grouped by omission reason",
  labelNames: ["reason"] as const,
  registers: [registry],
});

export const feedOpenSearchRetriesTotal = new Counter({
  name: "fedify_feed_opensearch_retries_total",
  help: "OpenSearch retry attempts made by feed components",
  labelNames: ["component", "reason"] as const,
  registers: [registry],
});

export const feedSearchReadRetriesTotal = new Counter({
  name: "fedify_feed_search_read_retries_total",
  help: "Retry attempts made by feed search read components grouped by backend",
  labelNames: ["backend", "component", "reason"] as const,
  registers: [registry],
});

export const feedStreamConnectionsTotal = new Counter({
  name: "fedify_feed_stream_connections_total",
  help: "Total durable stream connection attempts by transport and outcome",
  labelNames: ["transport", "outcome"] as const,
  registers: [registry],
});

export const feedStreamActiveConnections = new Gauge({
  name: "fedify_feed_stream_active_connections",
  help: "Current number of active durable stream connections by transport",
  labelNames: ["transport"] as const,
  registers: [registry],
});

export const feedStreamEnvelopesPublished = new Counter({
  name: "fedify_feed_stream_envelopes_published_total",
  help: "Total stream envelopes published to connections",
  labelNames: ["stream"] as const,
  registers: [registry],
});

export const fepStreamingControlRequestsTotal = new Counter({
  name: "fedify_fep_streaming_control_requests_total",
  help: "Public FEP-3ab2 control-plane request outcomes by endpoint and outcome",
  labelNames: ["endpoint", "outcome"] as const,
  registers: [registry],
});

export const fepStreamingSessionsTotal = new Counter({
  name: "fedify_fep_streaming_sessions_total",
  help: "Public FEP-3ab2 streaming session lifecycle actions",
  labelNames: ["action"] as const,
  registers: [registry],
});

export const fepStreamingConnectionsTotal = new Counter({
  name: "fedify_fep_streaming_connections_total",
  help: "Public FEP-3ab2 stream connection attempts grouped by outcome",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const fepStreamingActiveConnections = new Gauge({
  name: "fedify_fep_streaming_active_connections",
  help: "Current number of active public FEP-3ab2 SSE connections",
  registers: [registry],
});

export const fepStreamingReplayRequestsTotal = new Counter({
  name: "fedify_fep_streaming_replay_requests_total",
  help: "Public FEP-3ab2 replay request outcomes during SSE reconnect handling",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const fepStreamingReplayEventsTotal = new Counter({
  name: "fedify_fep_streaming_replay_events_total",
  help: "Public FEP-3ab2 replay event lifecycle actions",
  labelNames: ["action"] as const,
  registers: [registry],
});

export const fepStreamingEventsPublished = new Counter({
  name: "fedify_fep_streaming_events_published_total",
  help: "Public FEP-3ab2 events published to active SSE subscribers",
  labelNames: ["topic_group", "event"] as const,
  registers: [registry],
});

// ============================================================================
// Capability Metrics
// ============================================================================

/**
 * Per-capability gate decisions.  `outcome` is one of:
 *   "allowed"          — gate check passed
 *   "denied_feature_disabled"   — capability is disabled
 *   "denied_limit_exceeded"     — plan limit was exceeded
 *   "denied_protocol_disabled"  — required protocol is inactive
 */
export const capabilityGateTotal = new Counter({
  name: "fedify_capability_gate_total",
  help: "Total capability gate decisions by capability and outcome",
  labelNames: ["capability", "outcome"] as const,
  registers: [registry],
});

/**
 * Per-capability readiness gauge.
 *   1  = enabled
 *   0  = disabled
 *  -1  = degraded (enabled but dependency unavailable)
 */
export const capabilityHealthGauge = new Gauge({
  name: "fedify_capability_health",
  help: "Current health status of each declared capability (1=enabled, 0=disabled, -1=degraded)",
  labelNames: ["capability"] as const,
  registers: [registry],
});

// ============================================================================
// Aggregated Metrics Object
// ============================================================================

export const metrics = {
  // Delivery
  deliveriesTotal,
  deliveryLatency,
  deliveriesOptimized,
  batchDeliveryDuration,
  
  // Queue
  queueDepth,
  queueMessagesProcessed,
  queueProcessingLatency,
  
  // Signature
  signatureCacheHits,
  signatureCacheMisses,
  signatureGenerationLatency,
  
  // Connection
  connectionPoolSize,
  activeConnections,
  
  // Stream
  streamMessagesPublished,
  streamMessagesConsumed,
  streamLag,
  
  // Inbox
  inboxActivitiesReceived,
  inboxSignatureVerification,
  inboxProcessingLatency,
  
  // OpenSearch
  opensearchIndexLatency,
  opensearchIndexTotal,
  opensearchBulkSize,
  
  // Errors
  errorsTotal,
  
  // Additional delivery metrics
  deliverySuccess,
  deliveryRetries,
  deliveryDlq,
  deliveryDuplicatesSkipped,
  
  // Additional inbound metrics
  inboundReceived,
  inboundProcessed,
  inboundErrors,
  inboundSignatureFailures,
  inboundLatency,
  inboundActivityPubActivities,
  federationBlockDecisions,
  moderationListsInForce,
  contentTermDecisions,
  contentHarmPosts,
  apRelayHydration,
  memoryApWebhookDeliveries,
  memoryAtWebhookEvents,
  storiesFromElsewhere,
  apConversationBackfillPosts,
  apConversationBackfillPasses,
  apConversationBackfillRoutes,
  atThreadBackfillPosts,
  atThreadBackfillPasses,

  // Outbound webhook
  outboundWebhookRequestsTotal,
  outboundWebhookTargetCount,
  outboundWebhookQueueingLatency,
  outboundWebhookTargetsDedupedTotal,
  outboundWebhookBackpressureRejectionsTotal,

  // Protocol bridge
  protocolBridgeProjectionOutcomes,

  // AP relay
  apRelaySubscriptionAttempts,
  atIngressRelevanceDecisions,
  atIngressFrameSeconds,
  atIngressRecoveredRecords,
  atIngressResyncs,
  atIngressResyncSeconds,
  atIngressResyncFrames,
  atIngressResyncPendingRepos,
  atIngressResyncParkedBytes,
  atFirehoseOutdatedCursor,
  atIngressGapRecoveryRepos,
  atIngressBatchMessages,
  atIngressBatchSeconds,
  atIngressCrossSourceDuplicates,
  atFirehoseFramesBySource,
  atFirehosePrefilter,

  // Origin reconciliation
  originReconciliationJobsTotal,
  originReconciliationFetchesTotal,
  originReconciliationFetchLatency,
  originReconciliationNoopTotal,
  originReconciliationChangedTotal,
  originReconciliationHostBackoffTotal,

  // Feed
  feedRequestsTotal,
  feedRequestLatency,
  feedHydrationOmissionsTotal,
  feedOpenSearchRetriesTotal,
  feedSearchReadRetriesTotal,
  feedStreamConnectionsTotal,
  feedStreamActiveConnections,
  feedStreamEnvelopesPublished,
  fepStreamingControlRequestsTotal,
  fepStreamingSessionsTotal,
  fepStreamingConnectionsTotal,
  fepStreamingActiveConnections,
  fepStreamingReplayRequestsTotal,
  fepStreamingReplayEventsTotal,
  fepStreamingEventsPublished,

  // Capability
  capabilityGateTotal,
  capabilityHealthGauge,
};

/**
 * Get all metrics in Prometheus format
 */
export async function getMetrics(): Promise<string> {
  return registry.metrics();
}

/**
 * Get metrics content type
 */
export function getMetricsContentType(): string {
  return registry.contentType;
}
