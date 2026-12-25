/**
 * A like, repost, follow or profile change one of our accounts made in an ATProto app, or took back there, as an
 * activity for the account's Pod.
 *
 * It says who did what to what, and the Pod does the rest as for any action of its own: the id, the audience, the
 * delivery. An Undo names no id either: the Pod knows which like, repost or follow of the target it has, wherever that
 * was made.
 *
 * Sent only where the target is on the fediverse: a post that is there, itself or as a bridge's copy
 * (BridgedTargetResolver), and an account of ours. A follow of someone on Bluesky is not turned into a follow of their
 * bridged copy, which would bring each of their posts twice.
 */
import type { CanonicalIntent } from "../canonical/CanonicalIntent.js";
import type { ActivityPubProjectionCommand, ProjectionContext, ProjectionResult } from "../ports/ProtocolBridgePorts.js";
import { ProjectorRegistry } from "../registry/ProjectorRegistry.js";
import { httpId } from "../runtime/PostLinkStore.js";
import { activityPubIdOf } from "./OwnPostToActivityPubProjector.js";

const AS_CONTEXT = "https://www.w3.org/ns/activitystreams";

export class OwnActionToActivityPubProjector extends ProjectorRegistry<ActivityPubProjectionCommand> {
  constructor(private readonly general: ProjectorRegistry<ActivityPubProjectionCommand>) {
    super();
  }

  override async project(
    intent: CanonicalIntent,
    ctx: ProjectionContext,
  ): Promise<ProjectionResult<ActivityPubProjectionCommand>> {
    if (intent.kind === "ProfileUpdate") return this.general.project(intent, ctx);
    const action = await actionOf(intent, ctx);
    if (!action) return { kind: "unsupported", reason: `${intent.kind} is not an action the Pod takes` };
    if (!action.object) return { kind: "unsupported", reason: "the target is not on the fediverse" };
    const actor = httpId((await ctx.resolveActorRef(intent.sourceAccountRef)).activityPubActorUri);
    if (!actor) return { kind: "unsupported", reason: "the account is not one of ours" };

    const done = { type: action.type, actor, object: action.object };
    const id = `${actor}#${intent.canonicalIntentId}`;
    return {
      kind: "success",
      commands: [{
        kind: "publishActivity",
        targetTopic: "ap.atproto-ingress.v1",
        activity: action.undo
          ? { "@context": AS_CONTEXT, id, type: "Undo", actor, object: done }
          : { "@context": AS_CONTEXT, id, ...done },
        metadata: {
          canonicalIntentId: intent.canonicalIntentId,
          sourceProtocol: intent.sourceProtocol,
          provenance: intent.provenance,
        },
      }],
      lossiness: "none",
      warnings: intent.warnings,
    };
  }
}

async function actionOf(
  intent: CanonicalIntent,
  ctx: ProjectionContext,
): Promise<{ type: "Like" | "Announce" | "Follow"; undo: boolean; object: string | null } | null> {
  switch (intent.kind) {
    case "ReactionAdd":
    case "ReactionRemove":
      if (intent.reactionType !== "like") return null;
      return { type: "Like", undo: intent.kind === "ReactionRemove", object: activityPubIdOf(await ctx.resolveObjectRef(intent.object)) };
    case "ShareAdd":
    case "ShareRemove":
      return { type: "Announce", undo: intent.kind === "ShareRemove", object: activityPubIdOf(await ctx.resolveObjectRef(intent.object)) };
    case "FollowAdd":
    case "FollowRemove": {
      if (!intent.subject) return null;
      const subject = await ctx.resolveActorRef(intent.subject);
      return { type: "Follow", undo: intent.kind === "FollowRemove", object: httpId(subject.activityPubActorUri) };
    }
    default:
      return null;
  }
}
