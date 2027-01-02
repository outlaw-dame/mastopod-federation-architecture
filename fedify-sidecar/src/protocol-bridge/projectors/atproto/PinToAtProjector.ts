import type {
  CanonicalIntent,
  CanonicalPinAddIntent,
  CanonicalPinRemoveIntent,
} from "../../canonical/CanonicalIntent.js";
import { maxLossiness } from "../../canonical/CanonicalWarnings.js";
import type { AtProjectionCommand, ProjectionContext, ProjectionResult } from "../../ports/ProtocolBridgePorts.js";
import type { CanonicalProjector } from "../../registry/ProjectorRegistry.js";

/**
 * A pin on ActivityPub sets app.bsky.actor.profile.pinnedPost. Bluesky keeps one pin, so the newest public pin wins.
 * The command patches pinnedPost alone: the rest of the stored profile (name, bio, avatar...) is left as it is.
 */
export class PinAddToAtProjector implements CanonicalProjector<AtProjectionCommand> {
  public supports(intent: CanonicalIntent): boolean {
    return intent.kind === "PinAdd";
  }

  public async project(
    intent: CanonicalPinAddIntent,
    ctx: ProjectionContext,
  ): Promise<ProjectionResult<AtProjectionCommand>> {
    const actor = await ctx.resolveActorRef(intent.sourceAccountRef);
    if (!actor.did) {
      return { kind: "error", code: "AT_PIN_REPO_DID_MISSING", message: "Cannot project a pin to ATProto without a repository DID." };
    }
    const target = await ctx.resolveObjectRef(intent.object);
    if (!target.atUri || !target.cid) {
      return { kind: "unsupported", reason: "The pinned post has no ATProto record yet, so Bluesky has nothing to pin." };
    }
    if (!isOwnPostUri(target.atUri, actor.did)) {
      return { kind: "unsupported", reason: "Only the account's own posts can be its Bluesky pin." };
    }
    return pinCommand(intent, actor.did, actor.canonicalAccountId ?? null, {
      pinnedPost: { uri: target.atUri, cid: target.cid },
    });
  }
}

/** An unpin clears pinnedPost only while it still points at the unpinned post. */
export class PinRemoveToAtProjector implements CanonicalProjector<AtProjectionCommand> {
  public supports(intent: CanonicalIntent): boolean {
    return intent.kind === "PinRemove";
  }

  public async project(
    intent: CanonicalPinRemoveIntent,
    ctx: ProjectionContext,
  ): Promise<ProjectionResult<AtProjectionCommand>> {
    const actor = await ctx.resolveActorRef(intent.sourceAccountRef);
    if (!actor.did) {
      return { kind: "error", code: "AT_PIN_REPO_DID_MISSING", message: "Cannot project an unpin to ATProto without a repository DID." };
    }
    const target = await ctx.resolveObjectRef(intent.object);
    if (!target.atUri || !isOwnPostUri(target.atUri, actor.did)) {
      return { kind: "unsupported", reason: "The unpinned post has no ATProto record, so the Bluesky pin is not it." };
    }
    return pinCommand(intent, actor.did, actor.canonicalAccountId ?? null, {
      pinnedPost: null,
      _bridgeProfileUnpinIfUri: target.atUri,
    });
  }
}

function pinCommand(
  intent: CanonicalPinAddIntent | CanonicalPinRemoveIntent,
  did: string,
  canonicalAccountId: string | null,
  fields: Record<string, unknown>,
): ProjectionResult<AtProjectionCommand> {
  return {
    kind: "success",
    commands: [
      {
        kind: "updateRecord",
        collection: "app.bsky.actor.profile",
        repoDid: did,
        rkey: "self",
        canonicalRefIdHint: canonicalAccountId ?? intent.sourceAccountRef.canonicalAccountId ?? did,
        record: {
          $type: "app.bsky.actor.profile",
          ...fields,
          _bridgeProfilePatch: ["pinnedPost"],
        },
        metadata: {
          canonicalIntentId: intent.canonicalIntentId,
          sourceProtocol: intent.sourceProtocol,
          provenance: intent.provenance,
        },
      },
    ],
    lossiness: maxLossiness(intent.warnings),
    warnings: intent.warnings,
  };
}

function isOwnPostUri(atUri: string, did: string): boolean {
  return atUri.startsWith(`at://${did}/app.bsky.feed.post/`);
}
