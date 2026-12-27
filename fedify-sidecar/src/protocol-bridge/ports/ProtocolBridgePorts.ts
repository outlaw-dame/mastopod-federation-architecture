import type { CanonicalActorRef } from "../canonical/CanonicalActorRef.js";
import type { CanonicalAttachment } from "../canonical/CanonicalContent.js";
import type { CanonicalIntent } from "../canonical/CanonicalIntent.js";
import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";
import type { ProtocolName, CanonicalProvenance } from "../canonical/CanonicalEnvelope.js";
import type { CanonicalLossiness, CanonicalWarning } from "../canonical/CanonicalWarnings.js";
import type { ActivityPubBridgeActivityHints } from "../events/ActivityPubBridgeEvents.js";

export interface ActivityObjectResolutionOptions {
  expectedActorUri?: string | null;
}

export interface TranslationContext {
  now?: () => Date;
  /**
   * Whether translating may fetch a linked page to build its preview card.
   * Only the author's own server should: for posts observed from other
   * servers (and from both networks' firehoses) the card the post carries is
   * used, and nothing is fetched, so a remote post can't make us request
   * pages, profiles or Safe Browsing lookups. Defaults to true.
   */
  fetchLinkPreviews?: boolean;
  /**
   * For a card built here from a fetched page: keeps our own copy of its
   * image while the post exists (the media pipeline pins it under `holder`,
   * the post's id or AT-URI, linked to the posting account's actor and DID
   * so a suspension reaches it) and returns our link for it, or null to keep
   * the page's own image URL.
   */
  keepCardImage?(imageUrl: string, holder: string, accounts?: readonly string[]): Promise<string | null>;
  /** The post was deleted: releases the card images it held. */
  releaseCardImages?(holder: string): Promise<void>;
  resolveActorRef(ref: CanonicalActorRef): Promise<CanonicalActorRef>;
  resolveObjectRef(ref: CanonicalObjectRef): Promise<CanonicalObjectRef>;
  resolveBlobUrl?(did: string, cid: string): Promise<string | null>;
  resolveActivityObject?(
    activityId: string,
    options?: ActivityObjectResolutionOptions,
  ): Promise<Record<string, unknown> | null>;
}

export interface ProjectionContext extends TranslationContext {
  buildIntentId(intent: Omit<CanonicalIntent, "canonicalIntentId"> | CanonicalIntent): string;
  /**
   * Fill a reference's missing side from a bridge's copy (Bridgy Fed): the at:// copy of a fediverse
   * post, or the fediverse copy of a Bluesky post. Absent when bridged content is not handled.
   */
  resolveBridgedObjectRef?(ref: CanonicalObjectRef): Promise<CanonicalObjectRef>;
  /** The key of an account's like, repost or follow of `subject`, when an ATProto app or the bridge wrote one (OwnActionStore). */
  ownRecordKey?(did: string, collection: string, subject: string): Promise<string | null>;
}

export type ProjectionResult<TCommand> =
  | { kind: "success"; commands: TCommand[]; lossiness: CanonicalLossiness; warnings: CanonicalWarning[] }
  | { kind: "unsupported"; reason: string }
  | { kind: "error"; code: string; message: string };

export interface ProjectionCommandMetadata {
  canonicalIntentId: string;
  sourceProtocol: ProtocolName;
  provenance: CanonicalProvenance;
  activityPubHints?: ActivityPubBridgeActivityHints;
  object?: { canonicalRefId: string; atUri?: string };
}

export interface AtAttachmentMediaHint extends Pick<
  CanonicalAttachment,
  "attachmentId" | "mediaType" | "url" | "cid" | "blobCid" | "ipfsCid" | "sha256" | "byteSize" | "duration" | "digestMultibase" | "alt" | "width" | "height" | "focalPoint" | "blurhash" | "presentation" | "captions"
> {}

export interface AtProjectionCommand {
  kind: "createRecord" | "updateRecord" | "deleteRecord";
  collection: string;
  repoDid: string;
  rkey?: string;
  record?: Record<string, unknown>;
  canonicalRefIdHint?: string;
  linkPreviewThumbUrlHint?: string | null;
  attachmentMediaHints?: AtAttachmentMediaHint[];
  metadata?: ProjectionCommandMetadata;
}

export interface ActivityPubProjectionCommand {
  kind: "publishActivity";
  activity: Record<string, unknown>;
  targetTopic: "ap.atproto-ingress.v1" | "ap.outbound.v1";
  metadata?: ProjectionCommandMetadata;
}

export interface AtprotoWritePort {
  apply(commands: AtProjectionCommand[]): Promise<void>;
}

export interface ActivityPubPublishPort {
  publish(commands: ActivityPubProjectionCommand[]): Promise<void>;
}

export interface PolicyPort {
  evaluate(intent: CanonicalIntent): Promise<{ allowed: boolean; warnings?: CanonicalWarning[]; reason?: string }>;
}

export interface ProjectionLedgerRecord {
  canonicalIntentId: string;
  sourceProtocol: ProtocolName;
  projectedToActivityPub: boolean;
  projectedToAtproto: boolean;
  firstSeenAt: string;
  lastProjectedAt: string;
}

export interface ProjectionLedgerPort {
  get(canonicalIntentId: string): Promise<ProjectionLedgerRecord | null>;
  markProjected(canonicalIntentId: string, sourceProtocol: ProtocolName, targetProtocol: ProtocolName): Promise<void>;
}

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitter: "full";
}

export interface RetryClassifier {
  isTransient(error: unknown): boolean;
}
