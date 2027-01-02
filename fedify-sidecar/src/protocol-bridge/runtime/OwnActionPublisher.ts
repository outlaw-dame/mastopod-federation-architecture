/**
 * Hands the Pod what our own accounts like, repost and follow in ATProto apps, what they take back, and how they change
 * their profile there. The Pod does the same on the fediverse. The counterpart of OwnPostPublisher, for everything but
 * posts, on the same commits and with the same rules for trying again.
 */
import type { AtCommitV1 } from "../../at-adapter/events/AtRepoEvents.js";
import type { ActivityPubProjectionCommand, ActivityPubPublishPort } from "../ports/ProtocolBridgePorts.js";
import { OwnActionToActivityPubProjector } from "../projectors/OwnActionToActivityPubProjector.js";
import { AtToApProjectionWorker } from "../workers/AtToApProjectionWorker.js";
import type { OwnActionStore, OwnProfile } from "./OwnActionStore.js";
import { OwnRecordTranslator, PodPublishPort, type OwnPostPublisherDeps } from "./OwnPostPublisher.js";

type Op = AtCommitV1["ops"][number];

const PROFILE = "app.bsky.actor.profile";
const FOLLOW = "app.bsky.graph.follow";
const SUBJECT_COLLECTIONS = new Set(["app.bsky.feed.like", "app.bsky.feed.repost", FOLLOW]);

export class OwnActionPublisher {
  constructor(private readonly deps: OwnPostPublisherDeps & { actions: OwnActionStore }) {}

  static handles(op: Op): boolean {
    return SUBJECT_COLLECTIONS.has(op.collection) || (op.collection === PROFILE && op.rkey === "self");
  }

  async publish(commit: AtCommitV1, op: Op): Promise<void> {
    if (op.collection === PROFILE) return this.publishProfile(commit, op);
    const subject = subjectOf(op);
    // Bridge metadata alone says that a record was written for an action on the Pod (OwnPostPublisher).
    if (!op.bridge) await this.process(commit, op, new PodPublishPort(this.deps));
    if (!subject) return;
    if (op.action === "delete") await this.deps.actions.removed(commit.did, op.collection, subject, op.rkey);
    else await this.deps.actions.written(commit.did, op.collection, subject, op.rkey);
  }

  /** The pictures of a profile that went out before they were here: they are sent once more. */
  async publishPictures(commit: AtCommitV1, op: Op): Promise<void> {
    const { avatar, banner } = profileOf(op.record ?? {});
    const pictures: ProfileField[] = [...(avatar ? ["icon" as const] : []), ...(banner ? ["image" as const] : [])];
    if (pictures.length > 0) await this.process(commit, op, new ProfileChangePort(new PodPublishPort(this.deps), pictures));
  }

  private async publishProfile(commit: AtCommitV1, op: Op): Promise<void> {
    // Without a profile record the account's fediverse profile stays as it is.
    if (op.action === "delete" || !op.record) return;
    const next = profileOf(op.record);
    if (!op.bridge) {
      const changes = changedFields(await this.deps.actions.profile(commit.did), next);
      if (changes.length > 0) {
        await this.process(commit, op, new ProfileChangePort(new PodPublishPort(this.deps), changes));
      }
    }
    await this.deps.actions.saveProfile(commit.did, next);
  }

  private async process(commit: AtCommitV1, op: Op, port: ActivityPubPublishPort): Promise<void> {
    const committedAt = Date.parse(commit.emittedAt);
    const worker = new AtToApProjectionWorker(
      new OwnRecordTranslator(),
      new OwnActionToActivityPubProjector(this.deps.projectors),
      { evaluate: async () => ({ allowed: true }) },
      this.deps.ledger,
      port,
      this.deps.projectionContext,
      { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, jitter: "full" },
    );
    await worker.process(
      {
        repoDid: commit.did,
        rev: commit.rev,
        uri: op.uri ?? `at://${commit.did}/${op.collection}/${op.rkey}`,
        cid: op.cid ?? undefined,
        rkey: op.rkey,
        collection: op.collection,
        canonicalRefId: op.canonicalRefId,
        subjectDid: op.subjectDid ?? undefined,
        subjectUri: op.subjectUri ?? undefined,
        subjectCid: op.subjectCid ?? undefined,
        operation: op.action,
        ...(op.record && typeof op.record === "object" ? { record: op.record } : {}),
      },
      Number.isNaN(committedAt)
        ? this.deps.translationContext
        : { ...this.deps.translationContext, now: () => new Date(committedAt) },
    );
  }
}

type ProfileField = "name" | "summary" | "icon" | "image";

/** Sends the fields that changed, with null for one that is gone, and leaves the rest of the Pod's profile alone. */
class ProfileChangePort implements ActivityPubPublishPort {
  constructor(private readonly port: ActivityPubPublishPort, private readonly changes: ProfileField[]) {}

  async publish(commands: ActivityPubProjectionCommand[]): Promise<void> {
    await this.port.publish(commands.map((command) => {
      const { "@context": context, id, type, actor, object } = command.activity;
      const profile = object as Record<string, unknown>;
      const changed = Object.fromEntries(this.changes.map((field) => [field, profile[field] ?? null]));
      return { ...command, activity: { "@context": context, id, type, actor, object: { id: actor, type: "Person", ...changed } } };
    }));
  }
}

function changedFields(before: OwnProfile | null, after: OwnProfile): ProfileField[] {
  // Never seen: what the profile has is sent, and nothing is taken for removed.
  const changed = (key: keyof OwnProfile) => (before ? before[key] !== after[key] : !!after[key]);
  return [
    // A Pod's account keeps its name when the app's is emptied.
    ...(changed("displayName") && after.displayName ? ["name" as const] : []),
    ...(changed("description") ? ["summary" as const] : []),
    ...(changed("avatar") ? ["icon" as const] : []),
    ...(changed("banner") ? ["image" as const] : []),
  ];
}

function profileOf(record: Record<string, unknown>): OwnProfile {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const blob = (value: unknown) => {
    const ref = (value as { ref?: unknown } | null | undefined)?.ref;
    const link = (ref as { $link?: unknown } | null | undefined)?.$link ?? ref;
    return link ? String(link) : null;
  };
  return {
    displayName: text(record["displayName"]),
    description: text(record["description"]),
    avatar: blob(record["avatar"]),
    banner: blob(record["banner"]),
  };
}

/** What a like, repost or follow is about: from the record, or for a deleted one from what was kept about it. */
function subjectOf(op: Op): string | null {
  const subject = op.record?.["subject"];
  if (op.collection === FOLLOW) return typeof subject === "string" ? subject : op.subjectDid ?? null;
  const uri = (subject as { uri?: unknown } | null | undefined)?.uri;
  return typeof uri === "string" ? uri : op.subjectUri ?? null;
}
