/**
 * V6 Event Log Topology (RedPanda)
 * 
 * Defines the canonical V6 topic structure for ActivityPub federation events.
 * RedPanda is used ONLY as an immutable append-only event log, never as a work queue.
 * 
 * Topics:
 * - ap.stream1.local-public.v1: Local public activities (from ActivityPods outbox)
 * - ap.stream2.remote-public.v1: Remote public activities (post-verification)
 * - ap.firehose.v1: Combined public ActivityPub stream (Stream1 + Stream2)
 * - ap.tombstones.v1: Delete/tombstone events kept separate from the AP firehose
 * - ap.outbound.v1: Outbound delivery readiness events (from ActivityPods)
 * - ap.inbound.v1: Inbound activity events (before MRF processing)
 * - ap.mrf.rejected.v1: MRF rejection audit trail
 */

export interface V6TopologyConfig {
  brokers: string[];
  clientId: string;
  compression: 'snappy' | 'gzip' | 'zstd' | 'lz4' | 'none';
}

export interface TopicSchema {
  name: string;
  partitions: number;
  replicationFactor: number;
  retentionMs: number;
  description: string;
}

/**
 * V6 Topic Definitions
 */
export const V6_TOPICS: Record<string, TopicSchema> = {
  // Local public activities from ActivityPods outbox
  'ap.stream1.local-public.v1': {
    name: 'ap.stream1.local-public.v1',
    partitions: 3,
    replicationFactor: 3,
    retentionMs: 7 * 24 * 60 * 60 * 1000, // 7 days
    description: 'Local public activities from ActivityPods outbox',
  },

  // Remote public activities (post-verification by sidecar)
  'ap.stream2.remote-public.v1': {
    name: 'ap.stream2.remote-public.v1',
    partitions: 3,
    replicationFactor: 3,
    retentionMs: 7 * 24 * 60 * 60 * 1000, // 7 days
    description: 'Remote public activities (post-HTTP signature verification)',
  },

  // Combined public ActivityPub stream. Tombstones remain on their dedicated
  // compacted topic and are not members of the consumable AP firehose.
  'ap.firehose.v1': {
    name: 'ap.firehose.v1',
    partitions: 1,
    replicationFactor: 3,
    retentionMs: 30 * 24 * 60 * 60 * 1000, // 30 days
    description: 'Combined public ActivityPub stream (Stream1 + Stream2)',
  },

  // Outbound delivery readiness events from ActivityPods
  'ap.outbound.v1': {
    name: 'ap.outbound.v1',
    partitions: 3,
    replicationFactor: 3,
    retentionMs: 24 * 60 * 60 * 1000, // 24 hours
    description: 'Outbound delivery readiness events (sidecar consumes for delivery)',
  },

  // Inbound activity events (before MRF processing)
  'ap.inbound.v1': {
    name: 'ap.inbound.v1',
    partitions: 3,
    replicationFactor: 3,
    retentionMs: 24 * 60 * 60 * 1000, // 24 hours
    description: 'Inbound activity events (before MRF processing)',
  },

  // MRF rejection audit trail
  'ap.mrf.rejected.v1': {
    name: 'ap.mrf.rejected.v1',
    partitions: 1,
    replicationFactor: 3,
    retentionMs: 90 * 24 * 60 * 60 * 1000, // 90 days
    description: 'MRF rejection audit trail (for compliance and debugging)',
  },

  // Tombstone events (deletes). Kept separate from ap.firehose.v1 so the AP
  // firehose remains exactly the union of Stream1 and Stream2 public activities.
  'ap.tombstones.v1': {
    name: 'ap.tombstones.v1',
    partitions: 1,
    replicationFactor: 3,
    retentionMs: 30 * 24 * 60 * 60 * 1000, // 30 days
    description: 'Tombstone events (delete notifications; separate from AP firehose)',
  },

  // Decoded Jetstream JSON is a LOW-TRUST feed, not signature-verified.
  // No canonical or permission-sensitive consumer may treat it as verified.
  'at.jetstream.unverified.v1': {
    name: 'at.jetstream.unverified.v1',
    partitions: 3,
    replicationFactor: 3,
    retentionMs: 24 * 60 * 60 * 1000,
    description: 'Unverified upstream Jetstream telemetry; never a trusted ATProto ingress topic',
  },

  // Protocol-neutral canonical intent log (from both AT and AP bridge)
  'canonical.v1': {
    name: 'canonical.v1',
    partitions: 6,
    replicationFactor: 3,
    retentionMs: 30 * 24 * 60 * 60 * 1000, // 30 days
    description: 'Durable protocol-neutral canonical intent log (AT + AP bridge, pre-projection)',
  },
  // Private poison-event quarantine for the canonical notification consumer.
  // Provision read/write ACLs before opt-in; never expose this topic as a feed.
  'canonical.notifications.dlq.v1': {
    name: 'canonical.notifications.dlq.v1',
    partitions: 3,
    replicationFactor: 3,
    retentionMs: 7 * 24 * 60 * 60 * 1000,
    description: 'Restricted replay/quarantine for malformed canonical notification records',
  },
};

/**
 * Event schemas for each topic
 */
export interface Stream1Event {
  // Local public activity
  activityId: string;
  activityType: string;
  actor: string;
  object?: any;
  published: string;
  to?: string[];
  cc?: string[];
  content?: string;
  inReplyTo?: string;
  timestamp: number;
}

export interface Stream2Event {
  // Remote public activity (post-verification)
  activityId: string;
  activityType: string;
  actor: string;
  object?: any;
  published: string;
  to?: string[];
  cc?: string[];
  content?: string;
  inReplyTo?: string;
  verifiedAt: number;
  remoteIp: string;
  timestamp: number;
}

export interface FirehoseEvent {
  // Combined public ActivityPub event originating from Stream1 or Stream2 only.
  origin: 'local' | 'remote';
  activityId: string;
  activityType: string;
  actor: string;
  object?: any;
  published: string;
  to?: string[];
  cc?: string[];
  content?: string;
  inReplyTo?: string;
  timestamp: number;
}

export interface OutboundEvent {
  // Outbound delivery readiness
  jobId: string;
  actor: string;
  activity: any;
  recipients: string[];
  sharedInbox?: string;
  timestamp: number;
}

export interface InboundEvent {
  // Inbound activity (before MRF)
  activityId: string;
  activity: any;
  actor: string;
  remoteIp: string;
  timestamp: number;
}

export interface MrfRejectionEvent {
  // MRF rejection audit
  jobId: string;
  activity: any;
  actor: string;
  reason: string;
  policy: string;
  timestamp: number;
}

export interface TombstoneEvent {
  // Delete notification
  objectId: string;
  deletedAt: string;
  timestamp: number;
}

/**
 * Canonical intent event — protocol-neutral record of every social action
 * translated by the bridge before projection to either protocol.
 */
export interface CanonicalV1ActorRef {
  canonicalAccountId?: string | null;
  did?: string | null;
  webId?: string | null;
  activityPubActorUri?: string | null;
  handle?: string | null;
}

export interface CanonicalV1ObjectRef {
  canonicalObjectId: string;
  atUri?: string | null;
  activityPubObjectId?: string | null;
  canonicalUrl?: string | null;
}

export interface CanonicalV1ContentSummary {
  kind: "note" | "article" | "profile" | "reaction" | "follow" | "share" | "poll";
  title?: string | null;
  summary?: string | null;
  plaintext?: string | null;
  language?: string | null;
  tags?: string[];
  links?: string[];
  externalUrl?: string | null;
  linkPreviewUrl?: string | null;
}

export interface CanonicalV1ReportPayload {
  subjectKind: "account" | "object";
  authoritativeProtocol?: "local" | "ap" | "at";
  reasonType:
    | "spam"
    | "harassment"
    | "abuse"
    | "impersonation"
    | "copyright"
    | "illegal"
    | "safety"
    | "other";
  reason?: string | null;
  evidence?: CanonicalV1ObjectRef[];
  requestedForwardingRemote?: boolean | null;
  clientContext?: {
    app?: string | null;
    surface?: string | null;
  } | null;
}

export interface CanonicalV1Event {
  /** Unique deterministic ID for this canonical intent. */
  canonicalIntentId: string;
  /** Discriminant for the type of social action. */
  kind:
    | "PostCreate"
    | "PostEdit"
    | "PostDelete"
    | "PostInteractionPolicyUpdate"
    | "PollCreate"
    | "PollEdit"
    | "PollDelete"
    | "PollVoteAdd"
    | "ReactionAdd"
    | "ReactionRemove"
    | "ShareAdd"
    | "ShareRemove"
    | "PinAdd"
    | "PinRemove"
    | "FollowAdd"
    | "FollowRemove"
    | "ProfileUpdate"
    | "AccountState"
    | "ReportCreate"
    | "DirectMessage";
  /** Protocol the event originated from. */
  sourceProtocol: "activitypub" | "atproto" | "activitypods";
  /** Original event ID in the source protocol. */
  sourceEventId: string;
  /**
   * Protocol-neutral visibility/admissibility signal. Public trend/search
   * consumers must still join against their own public-indexing policy, but this
   * prevents them from treating direct/followers-only canonical events as public
   * by omission.
   */
  visibility: "public" | "unlisted" | "followers" | "direct" | "unknown";
  /** Actor who performed the action. */
  actor: CanonicalV1ActorRef;
  /**
   * Primary object of the action (posts, reactions, shares, deletes).
   * Also present for FollowAdd/FollowRemove when the followed target is an
   * ActivityPub object instead of an actor.
   * Absent for actor-target follows, ProfileUpdate, and AccountState.
   */
  object?: CanonicalV1ObjectRef;
  /**
   * Target actor (for actor-target FollowAdd/FollowRemove — the person being
   * followed). For object-target follows this may carry the owning or delivery
   * actor when one is known.
   */
  subject?: CanonicalV1ActorRef;
  /**
   * AP actor URIs of users mentioned in the content (PostCreate/PostEdit only).
   * Used by the notification consumer to fan-out mention notifications.
   */
  mentions?: string[];
  /**
   * The post a PostCreate/PostEdit replies to, so its owner can be notified of the reply.
   */
  inReplyTo?: CanonicalV1ObjectRef;
  /**
   * The post a PostCreate/PostEdit quotes, so its owner can be notified of the quote.
   */
  quoteOf?: CanonicalV1ObjectRef;
  /**
   * Bounded candidate extraction surface for downstream search/feed/trend
   * consumers. This intentionally excludes full HTML and attachments; consumers
   * that need full documents should hydrate from the public content index.
   */
  content?: CanonicalV1ContentSummary;
  /**
   * Additional report metadata for ReportCreate.
   * The reported account/object still uses the top-level `subject`/`object`
   * fields when applicable so downstream consumers can index them normally.
   */
  report?: CanonicalV1ReportPayload;
  /** ISO timestamp when the original social action occurred. */
  createdAt: string;
  /** ISO timestamp when the sidecar observed the event. */
  observedAt: string;
  /** Unix milliseconds when this canonical record was written to the topic. */
  timestamp: number;
}

/**
 * Get topic configuration
 */
export function getTopicConfig(topicName: string): TopicSchema | null {
  return V6_TOPICS[topicName] || null;
}

/**
 * Get all topic names
 */
export function getAllTopicNames(): string[] {
  return Object.keys(V6_TOPICS);
}

/**
 * Validate topic name against V6 spec
 */
export function isValidTopicName(name: string): boolean {
  return name in V6_TOPICS;
}

/**
 * Get topic retention period in milliseconds
 */
export function getTopicRetention(topicName: string): number {
  const topic = getTopicConfig(topicName);
  return topic?.retentionMs || 0;
}

/**
 * Create default topology configuration
 */
export function createDefaultTopologyConfig(): V6TopologyConfig {
  return {
    brokers: (process.env["REDPANDA_BROKERS"] || 'localhost:9092').split(','),
    clientId: process.env["REDPANDA_CLIENT_ID"] || 'fedify-sidecar-v6',
    compression: (process.env["REDPANDA_COMPRESSION"] || 'zstd') as any,
  };
}
