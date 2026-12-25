/**
 * A post one of our accounts wrote, edited or deleted in an ATProto app, as an activity for the account's Pod.
 *
 * The Pod publishes it as the account's own post and picks its id, so what the general projector would do with a post
 * that has no ActivityPub id (use its bsky.app address) is wrong here, for the post and for what it replies to or
 * quotes. What can't be said on the fediverse is not sent:
 *  - a reply to a post that isn't there (its author is not on the fediverse, bridged or otherwise);
 *  - an edit or delete of a post that never went there.
 * A quote of a post that isn't there is sent as a link to it.
 */
import type { CanonicalIntent } from "../canonical/CanonicalIntent.js";
import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";
import type { ActivityPubProjectionCommand, ProjectionContext, ProjectionResult } from "../ports/ProtocolBridgePorts.js";
import { ProjectorRegistry } from "../registry/ProjectorRegistry.js";
import { withBridgedPostRefs } from "../runtime/BridgedTargetResolver.js";
import { httpId } from "../runtime/PostLinkStore.js";
import { escapeHtml } from "./activitypub/PostCreateToApProjector.js";
import { articleTeaserCanonicalRefId } from "./atproto/post-shared.js";

const TEASER_SUFFIX = articleTeaserCanonicalRefId("");

/** The ActivityPub id of a post, or null when it has none. */
export function activityPubIdOf(ref: CanonicalObjectRef | null | undefined): string | null {
  return ref ? httpId(ref.activityPubObjectId) ?? httpId(ref.canonicalObjectId) : null;
}

const pointingAt = (ref: CanonicalObjectRef, activityPubObjectId: string): CanonicalObjectRef => ({
  ...ref,
  activityPubObjectId,
  canonicalUrl: null,
});

export class OwnPostToActivityPubProjector extends ProjectorRegistry<ActivityPubProjectionCommand> {
  constructor(private readonly general: ProjectorRegistry<ActivityPubProjectionCommand>) {
    super();
  }

  override async project(
    intent: CanonicalIntent,
    ctx: ProjectionContext,
  ): Promise<ProjectionResult<ActivityPubProjectionCommand>> {
    if (intent.kind !== "PostCreate" && intent.kind !== "PostEdit" && intent.kind !== "PostDelete") {
      return { kind: "unsupported", reason: `${intent.kind} is not a post` };
    }
    const { canonicalObjectId, atUri } = intent.object;
    // The short post that announces an article on ATProto is not the article.
    if (canonicalObjectId.endsWith(TEASER_SUFFIX)) {
      return { kind: "unsupported", reason: "article teaser" };
    }
    const objectId = activityPubIdOf(intent.object);
    if (intent.kind === "PostCreate" && objectId) {
      return { kind: "unsupported", reason: "the post is on the fediverse already" };
    }
    if (intent.kind !== "PostCreate" && !objectId) {
      return { kind: "unsupported", reason: "the post is not on the fediverse" };
    }

    let next: CanonicalIntent = objectId ? { ...intent, object: pointingAt(intent.object, objectId) } : intent;
    let quoteLink: string | null = null;
    if (next.kind === "PostCreate" || next.kind === "PostEdit") {
      const refs = await withBridgedPostRefs(next, ctx);
      const parent = activityPubIdOf(refs.inReplyTo);
      if (next.kind === "PostCreate" && refs.inReplyTo && !parent) {
        return { kind: "unsupported", reason: "a reply to a post that is not on the fediverse" };
      }
      const root = activityPubIdOf(refs.replyRoot);
      const quote = activityPubIdOf(refs.quoteOf);
      if (refs.quoteOf && !quote) quoteLink = httpId(refs.quoteOf.canonicalUrl);
      next = {
        ...refs,
        inReplyTo: refs.inReplyTo && parent ? pointingAt(refs.inReplyTo, parent) : null,
        replyRoot: refs.replyRoot && root ? pointingAt(refs.replyRoot, root) : null,
        quoteOf: refs.quoteOf && quote ? pointingAt(refs.quoteOf, quote) : null,
      };
    }

    const result = await this.general.project(next, ctx);
    if (result.kind !== "success") return result;
    // Written to the Pod first: it may hold more media than its ATProto record can.
    const beganOnPod = httpId(canonicalObjectId) !== null;
    return {
      ...result,
      commands: result.commands.map((command) => ({
        ...command,
        activity: withObject(command.activity, (object) => {
          if (quoteLink) {
            const href = escapeHtml(quoteLink);
            object["content"] = `${object["content"] as string}<p>RE: <a href="${href}">${href}</a></p>`;
          }
          if (intent.kind === "PostEdit") {
            // The Pod keeps the stored media when none is stated.
            if (beganOnPod) delete object["attachment"];
            else object["attachment"] ??= [];
          }
        }),
        ...(command.metadata
          ? { metadata: { ...command.metadata, object: { canonicalRefId: canonicalObjectId, ...(atUri ? { atUri } : {}) } } }
          : {}),
      })),
    };
  }
}

function withObject(
  activity: Record<string, unknown>,
  change: (object: Record<string, unknown>) => void,
): Record<string, unknown> {
  const object = activity["object"];
  if (!object || typeof object !== "object") return activity;
  const copy = { ...(object as Record<string, unknown>) };
  change(copy);
  return { ...activity, object: copy };
}
