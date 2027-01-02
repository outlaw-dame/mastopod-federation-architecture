import type { CanonicalActorRef } from "./CanonicalActorRef.js";
import type { CanonicalAttachment, CanonicalContent, CanonicalCustomEmoji, CanonicalFacet, CanonicalLinkPreview, CanonicalPollOption } from "./CanonicalContent.js";
import type { CanonicalIntentBase } from "./CanonicalEnvelope.js";
import type { CanonicalObjectRef } from "./CanonicalObjectRef.js";
import { canonicalActorIdentityKey } from "./CanonicalActorRef.js";
import { canonicalObjectIdentityKey } from "./CanonicalObjectRef.js";

// ---------------------------------------------------------------------------
// Interaction policy
// ---------------------------------------------------------------------------

/**
 * Who may reply to a post.
 *
 * Maps to ATProto `app.bsky.feed.threadgate` rules and to the GoToSocial
 * `interactionPolicy.canReply` ActivityPub vocabulary.
 *
 * - "everyone"   → no threadgate; AP `automaticApproval: PUBLIC`
 * - "followers"  → the author's followers: threadgate `followerRule`; AP `${actor}/followers`
 * - "following"  → the accounts the author follows: threadgate `followingRule`; AP `${actor}/following`
 * - "mentioned"  → threadgate `mentionRule`; AP the author and the mentioned accounts
 * - "nobody"     → threadgate `allow: []`; AP the author alone. Never an empty `canReply`, which means anyone.
 *
 * Whoever a post mentions may answer it under "followers" and "following" too, as on GoToSocial.
 */
export type CanonicalReplyPolicy = "everyone" | "followers" | "following" | "mentioned" | "nobody";

/**
 * Who may quote a post.
 *
 * Maps to ATProto `app.bsky.feed.postgate` embedding rules and to the
 * FEP-044f / GoToSocial `interactionPolicy.canQuote` ActivityPub vocabulary.
 *
 * - "everyone" → no postgate; AP `automaticApproval: PUBLIC`
 * - "nobody"   → postgate `disableRule`; AP `automaticApproval: ${actor}` (the author alone)
 *
 * A postgate has no rule for followers, so a post its followers may quote is "nobody" here: never wider than asked.
 */
export type CanonicalQuotePolicy = "everyone" | "nobody";

/**
 * Cross-protocol interaction policy for a post.  Optional: when absent the
 * defaults apply (everyone can reply, everyone can quote).
 */
export interface CanonicalInteractionPolicy {
  canReply: CanonicalReplyPolicy;
  canQuote: CanonicalQuotePolicy;
}

export type CanonicalIntentKind =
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

export interface CanonicalPostCreateIntent extends CanonicalIntentBase {
  kind: "PostCreate";
  object: CanonicalObjectRef;
  content: CanonicalContent;
  inReplyTo?: CanonicalObjectRef | null;
  /** FEP-7888 / FEP-11dd: root of the reply thread, used as the AP `context` property. */
  replyRoot?: CanonicalObjectRef | null;
  quoteOf?: CanonicalObjectRef | null;
  /**
   * FEP-7888 §"Keeping relevant entities in the loop": `attributedTo` of the
   * foreign context collection, extracted from an inbound AP object whose
   * `context` field was an inline Collection carrying an `attributedTo` actor.
   * When set and the actor is a different origin than the publisher, they are
   * added to the activity's CC so the context owner stays in the loop.
   */
  contextAttributedTo?: string | null;
  /**
   * Cross-protocol interaction policy.  Absent/null means "use defaults"
   * (everyone can reply, everyone can quote).  Set only when the originating
   * platform advertises a non-default policy.
   */
  interactionPolicy?: CanonicalInteractionPolicy | null;
}

export interface CanonicalPostEditIntent extends CanonicalIntentBase {
  kind: "PostEdit";
  object: CanonicalObjectRef;
  content: CanonicalContent;
  /**
   * When this edit was made (AP `updated`, or the ATProto commit time). `createdAt` stays the
   * post's original publish time on an edit, because ATProto locks a post's createdAt.
   * Absent on older intents: projectors fall back to `observedAt`.
   */
  editedAt?: string | null;
  inReplyTo?: CanonicalObjectRef | null;
  /** FEP-7888 / FEP-11dd: root of the reply thread, used as the AP `context` property. */
  replyRoot?: CanonicalObjectRef | null;
  quoteOf?: CanonicalObjectRef | null;
  /**
   * FEP-7888 §"Keeping relevant entities in the loop": `attributedTo` of the
   * foreign context collection.  See `CanonicalPostCreateIntent.contextAttributedTo`.
   */
  contextAttributedTo?: string | null;
  /**
   * Cross-protocol interaction policy.  Absent/null means "use defaults"
   * (everyone can reply, everyone can quote).  Set only when the originating
   * platform advertises a non-default policy.
   */
  interactionPolicy?: CanonicalInteractionPolicy | null;
}

export interface CanonicalPostDeleteIntent extends CanonicalIntentBase {
  kind: "PostDelete";
  object: CanonicalObjectRef;
}

/**
 * Signals that the interaction policy for an existing post has changed.
 * Produced by ATProto threadgate / postgate commit events, allowing the policy
 * to be reflected cross-protocol (e.g. as an AP Update activity containing an
 * updated `interactionPolicy` object).
 *
 * Both `canReply` and `canQuote` are optional.  Absent means "no change for
 * that axis" — projectors SHOULD apply defaults ("everyone") for absent fields
 * rather than attempting to fetch current remote state.
 *
 * ATProto context:
 *   - threadgate (app.bsky.feed.threadgate) controls `canReply`
 *   - postgate   (app.bsky.feed.postgate)   controls `canQuote`
 *   Each gate record shares an rkey with its parent post.  Because they arrive
 *   as separate firehose commit events the intent carries only the axis that
 *   changed; the other axis is left absent.
 */
export interface CanonicalPostInteractionPolicyUpdateIntent extends CanonicalIntentBase {
  kind: "PostInteractionPolicyUpdate";
  /** The post whose interaction policy is being updated. */
  object: CanonicalObjectRef;
  /**
   * New reply policy.  Absent/null means this event only concerns `canQuote`;
   * projectors should treat the reply policy as "everyone" (default).
   */
  canReply?: CanonicalReplyPolicy | null;
  /**
   * New quote policy.  Absent/null means this event only concerns `canReply`;
   * projectors should treat the quote policy as "everyone" (default).
   */
  canQuote?: CanonicalQuotePolicy | null;
}

// ---------------------------------------------------------------------------
// Poll intents (FEP-9967)
// ---------------------------------------------------------------------------

/**
 * A new poll (Question) has been published.
 *
 * FEP-9967: The Question object carries `oneOf` (single-choice) or `anyOf`
 * (multiple-choice) option arrays.  Vote counts in `options[].voteCount` are
 * the totals at the time the event was observed.
 */
export interface CanonicalPollCreateIntent extends CanonicalIntentBase {
  kind: "PollCreate";
  /** The published Question object. */
  object: CanonicalObjectRef;
  /** The poll question text (AP `content` or `name`). */
  question: string;
  /** Voting mode: "oneOf" = single choice, "anyOf" = multiple choice. */
  mode: "oneOf" | "anyOf";
  /** Poll options, in order.  Names MUST be unique within a poll. */
  options: CanonicalPollOption[];
  /** ISO 8601 end time after which voting closes.  Absent = no expiry. */
  endTime?: string | null;
  /**
   * Mastodon extension: total unique voters (as opposed to total votes).
   * Absent when the originating server does not advertise it.
   */
  votersCount?: number | null;
  interactionPolicy?: CanonicalInteractionPolicy | null;
}

/**
 * An existing poll (Question) has been updated — either the author changed
 * options/type, or vote counts changed because a vote was received and the
 * author published an Update.
 */
export interface CanonicalPollEditIntent extends CanonicalIntentBase {
  kind: "PollEdit";
  object: CanonicalObjectRef;
  question: string;
  mode: "oneOf" | "anyOf";
  options: CanonicalPollOption[];
  endTime?: string | null;
  votersCount?: number | null;
  interactionPolicy?: CanonicalInteractionPolicy | null;
}

/** A poll has been deleted. */
export interface CanonicalPollDeleteIntent extends CanonicalIntentBase {
  kind: "PollDelete";
  object: CanonicalObjectRef;
}

/**
 * A vote has been cast.
 *
 * FEP-9967: votes are represented as `Note` objects with `name` = option text
 * and `inReplyTo` = poll URI, sent via Create to the poll author only.
 * `object` is the canonical ref for the vote Note itself.
 * `pollRef` is the poll being voted on.
 */
export interface CanonicalPollVoteAddIntent extends CanonicalIntentBase {
  kind: "PollVoteAdd";
  /** The vote Note object itself. */
  object: CanonicalObjectRef;
  /** The poll being voted on. */
  pollRef: CanonicalObjectRef;
  /** The name of the poll option being selected. */
  optionName: string;
}

export interface CanonicalReactionAddIntent extends CanonicalIntentBase {
  kind: "ReactionAdd";
  object: CanonicalObjectRef;
  reactionType: "like" | "emoji";
  reactionContent?: string | null;
  reactionEmoji?: CanonicalCustomEmoji | null;
}

export interface CanonicalReactionRemoveIntent extends CanonicalIntentBase {
  kind: "ReactionRemove";
  object: CanonicalObjectRef;
  reactionType: "like" | "emoji";
  reactionContent?: string | null;
  reactionEmoji?: CanonicalCustomEmoji | null;
}

export interface CanonicalShareAddIntent extends CanonicalIntentBase {
  kind: "ShareAdd";
  object: CanonicalObjectRef;
}

export interface CanonicalShareRemoveIntent extends CanonicalIntentBase {
  kind: "ShareRemove";
  object: CanonicalObjectRef;
}

/**
 * A post pinned to, or unpinned from, the author's profile. On ActivityPub an Add or Remove on the actor's featured
 * collection (Mastodon's pins); on ATProto the profile's pinnedPost (one post: the newest public pin).
 */
export interface CanonicalPinAddIntent extends CanonicalIntentBase {
  kind: "PinAdd";
  object: CanonicalObjectRef;
}

export interface CanonicalPinRemoveIntent extends CanonicalIntentBase {
  kind: "PinRemove";
  object: CanonicalObjectRef;
}

export interface CanonicalFollowAddIntent extends CanonicalIntentBase {
  kind: "FollowAdd";
  subject?: CanonicalActorRef | null;
  targetObject?: CanonicalObjectRef | null;
  activityPubRecipientUri?: string | null;
  activityPubInboxUri?: string | null;
  activityPubFollowersUri?: string | null;
  recursionDepthUsed?: number | null;
}

export interface CanonicalFollowRemoveIntent extends CanonicalIntentBase {
  kind: "FollowRemove";
  subject?: CanonicalActorRef | null;
  targetObject?: CanonicalObjectRef | null;
  activityPubRecipientUri?: string | null;
  activityPubInboxUri?: string | null;
  activityPubFollowersUri?: string | null;
  recursionDepthUsed?: number | null;
}

export interface CanonicalProfileUpdateIntent extends CanonicalIntentBase {
  kind: "ProfileUpdate";
  content: CanonicalContent;
}

export interface CanonicalAccountStateIntent extends CanonicalIntentBase {
  kind: "AccountState";
  state: "active" | "suspended" | "deactivated";
}

export type CanonicalReportReasonType =
  | "spam"
  | "harassment"
  | "abuse"
  | "impersonation"
  | "copyright"
  | "illegal"
  | "safety"
  | "other";

export type CanonicalReportSubject =
  | {
      kind: "account";
      actor: CanonicalActorRef;
      authoritativeProtocol?: "local" | "ap" | "at";
    }
  | {
      kind: "object";
      object: CanonicalObjectRef;
      owner?: CanonicalActorRef | null;
      authoritativeProtocol?: "local" | "ap" | "at";
    };

// ---------------------------------------------------------------------------
// Direct message intent (Germ Network / AT Protocol chat.bsky.convo)
// ---------------------------------------------------------------------------

/**
 * A private direct message addressed to a single recipient.
 *
 * Produced by:
 *   - ActivityPub: `Create(Note)` with a single non-public `to` recipient
 *     (translated by `DirectMessageTranslator`).
 *   - AT Protocol: `chat.bsky.convo.sendMessage` operations.
 *
 * The `sender` and `recipient` fields carry the cross-protocol actor refs so
 * downstream handlers can route the message regardless of originating protocol.
 *
 * `messageId` is a stable external identifier for deduplication.  For AP
 * inbound messages this is the `id` of the AP object; for AT messages it is
 * the `chat_messages.id` UUID.
 */
export interface CanonicalDirectMessageIntent extends CanonicalIntentBase {
  kind: "DirectMessage";
  /** The actor sending the message. */
  sender: CanonicalActorRef;
  /** Primary recipient (for single DMs; first recipient for group DMs). */
  recipient: CanonicalActorRef;
  /**
   * All additional recipients beyond the primary one.
   * Non-empty for group DMs (2+ additional participants).
   * Empty for classic 1-to-1 DMs.
   */
  additionalRecipients: CanonicalActorRef[];
  /** Plain-text message body, sanitised at translation time. */
  text: string;
  /** Stable external message ID for deduplication. */
  messageId: string;
  /** ISO-8601 timestamp of the original message. */
  timestamp: string;
  /** Inline facets: mentions (scoped to participants), private hashtags, links. */
  facets: CanonicalFacet[];
  /** Media attachments (audio, image, video, GIF, document). */
  attachments: CanonicalAttachment[];
  /** Custom emoji appearing in the message body. */
  customEmojis: CanonicalCustomEmoji[];
  /** Pre-fetched OpenGraph link preview for the primary URL, if any. */
  linkPreview?: CanonicalLinkPreview | null;
  /** Message this is a direct reply to (thread support). */
  inReplyTo?: CanonicalObjectRef | null;
  /** Root of the reply thread (for thread grouping). */
  replyRoot?: CanonicalObjectRef | null;
  /** Message being quoted (quote-post within DM). */
  quoteOf?: CanonicalObjectRef | null;
}

export interface CanonicalReportCreateIntent extends CanonicalIntentBase {
  kind: "ReportCreate";
  reporterWebId?: string | null;
  subject: CanonicalReportSubject;
  reasonType: CanonicalReportReasonType;
  reason?: string | null;
  evidenceObjectRefs?: CanonicalObjectRef[];
  requestedForwarding?: {
    remote: boolean;
  } | null;
  clientContext?: {
    app?: string | null;
    surface?: string | null;
  } | null;
}

export type CanonicalIntent =
  | CanonicalPostCreateIntent
  | CanonicalPostEditIntent
  | CanonicalPostDeleteIntent
  | CanonicalPostInteractionPolicyUpdateIntent
  | CanonicalPollCreateIntent
  | CanonicalPollEditIntent
  | CanonicalPollDeleteIntent
  | CanonicalPollVoteAddIntent
  | CanonicalReactionAddIntent
  | CanonicalReactionRemoveIntent
  | CanonicalShareAddIntent
  | CanonicalShareRemoveIntent
  | CanonicalPinAddIntent
  | CanonicalPinRemoveIntent
  | CanonicalFollowAddIntent
  | CanonicalFollowRemoveIntent
  | CanonicalProfileUpdateIntent
  | CanonicalAccountStateIntent
  | CanonicalDirectMessageIntent
  | CanonicalReportCreateIntent;

export function isCanonicalPostCreateIntent(intent: CanonicalIntent): intent is CanonicalPostCreateIntent {
  return intent.kind === "PostCreate";
}

export function canonicalReactionIdentityKey(
  intent: Pick<CanonicalReactionAddIntent | CanonicalReactionRemoveIntent, "reactionType" | "reactionContent" | "reactionEmoji">,
): string {
  if (intent.reactionType === "like") {
    return "like";
  }

  const customEmoji = intent.reactionEmoji
    ? [
        intent.reactionEmoji.shortcode.toLowerCase(),
        intent.reactionEmoji.domain ?? "",
        intent.reactionEmoji.emojiId ?? "",
        intent.reactionEmoji.iconUrl ?? "",
      ].join("|")
    : "";

  return [
    "emoji",
    intent.reactionContent ?? "",
    customEmoji,
  ].join(":");
}

export function canonicalFollowTargetIdentityKey(
  intent: Pick<CanonicalFollowAddIntent | CanonicalFollowRemoveIntent, "subject" | "targetObject">,
): string {
  if (intent.targetObject) {
    return canonicalObjectIdentityKey(intent.targetObject);
  }

  if (intent.subject) {
    return canonicalActorIdentityKey(intent.subject);
  }

  return "unknown-follow-target";
}
