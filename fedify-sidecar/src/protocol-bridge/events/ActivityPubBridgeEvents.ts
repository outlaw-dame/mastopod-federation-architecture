import type { CanonicalProvenance, ProtocolName } from "../canonical/CanonicalEnvelope.js";

export interface ActivityPubBridgeActivityHints {
  noteLinkPreviewUrls?: string[];
}

export interface ActivityPubBridgeMetadata {
  canonicalIntentId: string;
  sourceProtocol: ProtocolName;
  provenance: CanonicalProvenance;
  activityPubHints?: ActivityPubBridgeActivityHints;
  /** The post's ids on the ATProto side (own accounts' posts, OwnPostPublisher). */
  object?: { canonicalRefId: string; atUri?: string };
  /** A post from before its author moved here: the Pod stores it under its own date and tells nobody (OldPostsPublisher). */
  quiet?: boolean;
}

export interface ActivityPubBridgeIngressEvent {
  version: 1;
  activityId: string;
  actor: string;
  activity: Record<string, unknown>;
  bridge: ActivityPubBridgeMetadata;
  receivedAt: string;
}

export interface ActivityPubBridgeOutboundDelivery {
  jobId?: string;
  actor: string;
  targetDomain?: string;
  recipients: string[];
  sharedInbox?: string;
}

export interface ActivityPubBridgeOutboundEvent extends ActivityPubBridgeOutboundDelivery {
  activity: Record<string, unknown>;
  bridge: ActivityPubBridgeMetadata;
  timestamp: number;
}
