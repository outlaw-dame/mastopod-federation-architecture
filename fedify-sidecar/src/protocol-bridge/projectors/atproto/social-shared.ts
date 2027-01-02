import { createHash } from "node:crypto";
import { canonicalActorIdentityKey } from "../../canonical/CanonicalActorRef.js";
import { canonicalObjectIdentityKey } from "../../canonical/CanonicalObjectRef.js";
import {
  canonicalReactionIdentityKey,
} from "../../canonical/CanonicalIntent.js";
import type {
  CanonicalFollowAddIntent,
  CanonicalFollowRemoveIntent,
  CanonicalReactionAddIntent,
  CanonicalReactionRemoveIntent,
  CanonicalShareAddIntent,
  CanonicalShareRemoveIntent,
} from "../../canonical/CanonicalIntent.js";
import type { ProjectionCommandMetadata } from "../../ports/ProtocolBridgePorts.js";

type SocialIntent =
  | CanonicalReactionAddIntent
  | CanonicalReactionRemoveIntent
  | CanonicalShareAddIntent
  | CanonicalShareRemoveIntent
  | CanonicalFollowAddIntent
  | CanonicalFollowRemoveIntent;

export function buildSocialMetadata(intent: SocialIntent): ProjectionCommandMetadata {
  return {
    canonicalIntentId: intent.canonicalIntentId,
    sourceProtocol: intent.sourceProtocol,
    provenance: intent.provenance,
  };
}

export function deriveSocialObjectRefId(
  action: "like" | "repost",
  actor: SocialIntent["sourceAccountRef"],
  object: CanonicalReactionAddIntent["object"] | CanonicalShareAddIntent["object"],
): string {
  return createHash("sha256")
    .update(`${action}:${repoIdentityKey(actor)}:${canonicalObjectIdentityKey(object)}`)
    .digest("hex");
}

export function deriveSocialActorRefId(
  action: "follow",
  actor: SocialIntent["sourceAccountRef"],
  subject: NonNullable<CanonicalFollowAddIntent["subject"]>,
): string {
  return createHash("sha256")
    .update(`${action}:${repoIdentityKey(actor)}:${repoIdentityKey(subject)}`)
    .digest("hex");
}

/**
 * The key an account is known by on ATProto. A DID stays the same when the
 * account moves to another Pod provider, so a like or follow keeps its record
 * key across the move and can still be found to undo it.
 */
function repoIdentityKey(ref: SocialIntent["sourceAccountRef"]): string {
  return ref.did ?? canonicalActorIdentityKey(ref);
}

const TID_ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";

/**
 * Record key for a like, repost or follow made from the other network.
 *
 * Those collections use `key: tid` in their lexicons, so the key has to read
 * as a TID: 13 characters of base32-sortable, with the top bit clear. It is
 * derived from the record's identity rather than the clock, so undoing the
 * like or follow later finds the same record.
 */
export function deriveSocialRkey(canonicalRefId: string): string {
  const digest = createHash("sha256").update(canonicalRefId).digest();
  // 64 bits, top bit clear, as in a TID.
  let value = digest.readBigUInt64BE(0) & 0x7fffffffffffffffn;
  let out = "";
  for (let i = 0; i < 13; i += 1) {
    out = TID_ALPHABET[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

export const TID_PATTERN = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;

export function deriveEmojiReactionRefId(
  actor: SocialIntent["sourceAccountRef"],
  object: CanonicalReactionAddIntent["object"],
  reaction: Pick<CanonicalReactionAddIntent | CanonicalReactionRemoveIntent, "reactionType" | "reactionContent" | "reactionEmoji">,
): string {
  return createHash("sha256")
    .update(
      `emojiReaction:${canonicalActorIdentityKey(actor)}:${canonicalObjectIdentityKey(object)}:${canonicalReactionIdentityKey(reaction)}`,
    )
    .digest("hex");
}
