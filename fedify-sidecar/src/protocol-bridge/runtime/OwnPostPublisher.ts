/**
 * Publishes to the fediverse what our own accounts post, edit and delete in ATProto apps.
 *
 * Reads the account's own repository commits (`at.commit.v1`), one at a time and in order per account, and hands each
 * post to its Pod (POST /api/internal/atproto-bridge/receive). The Pod answers with the post's ActivityPub id, which
 * is kept (PostLinkStore) for later edits, deletes, replies and quotes, on either network.
 *
 * Posts by accounts hosted elsewhere never come this way, and nothing here is published to canonical.v1: the Pod
 * delivers to the people concerned on this server itself, as for any post.
 */
import { createHash } from "node:crypto";
import type { CanonicalIntent } from "../canonical/CanonicalIntent.js";
import type { AtCommitV1 } from "../../at-adapter/events/AtRepoEvents.js";
import { ProtocolBridgeAdapterError } from "../adapters/ProtocolBridgeAdapterError.js";
import { AtprotoToCanonicalTranslator } from "../atproto/AtprotoToCanonicalTranslator.js";
import type {
  ActivityPubProjectionCommand,
  ActivityPubPublishPort,
  ProjectionContext,
  ProjectionLedgerPort,
  TranslationContext,
} from "../ports/ProtocolBridgePorts.js";
import type { ProjectorRegistry } from "../registry/ProjectorRegistry.js";
import { TranslatorRegistry } from "../registry/TranslatorRegistry.js";
import { OwnPostToActivityPubProjector } from "../projectors/OwnPostToActivityPubProjector.js";
import { AtToApProjectionWorker } from "../workers/AtToApProjectionWorker.js";
import type { ActivityPubBridgeIngressEvent } from "../events/ActivityPubBridgeEvents.js";
import type { ActivityPubBridgeReceipt } from "./ActivityPubBridgeIngressClient.js";
import type { PostLinkStore } from "./PostLinkStore.js";
import type { AtRecordReader } from "../../at-adapter/repo/AtRecordReader.js";
import { replyPolicyOfThreadgate } from "../atproto/translators/BskyThreadgateTranslator.js";
import { quotePolicyOfPostgate } from "../atproto/translators/BskyPostgateTranslator.js";

const POST = "app.bsky.feed.post";
/** A post the Pod keeps failing on is given up after this long, so that it can't hold up everyone else's. */
const GIVE_UP_AFTER_MS = 15 * 60 * 1000;

interface FailureClock {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", seconds: number, condition: "NX"): Promise<unknown>;
}

interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface OwnPostPublisherDeps {
  pod: { deliver(event: ActivityPubBridgeIngressEvent): Promise<ActivityPubBridgeReceipt> };
  links: PostLinkStore;
  ledger: ProjectionLedgerPort;
  /** The general ActivityPub projectors. */
  projectors: ProjectorRegistry<ActivityPubProjectionCommand>;
  translationContext: TranslationContext;
  projectionContext: ProjectionContext;
  failures: FailureClock;
  /** Reads who may reply to a post and quote it, so that its fediverse version says the same. */
  gates?: Pick<AtRecordReader, "getRecord">;
  logger?: Logger;
  now?: () => number;
}

export class OwnPostPublisher {
  private readonly worker: AtToApProjectionWorker;

  constructor(private readonly deps: OwnPostPublisherDeps) {
    this.worker = new AtToApProjectionWorker(
      new OwnRecordTranslator(deps.gates),
      new OwnPostToActivityPubProjector(deps.projectors),
      { evaluate: async () => ({ allowed: true }) },
      deps.ledger,
      new PodPublishPort(deps),
      deps.projectionContext,
      // The consumer reads the commit again after a failure, keeping the account's order.
      { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, jitter: "full" },
    );
  }

  /** Whether this commit operation is a post, which this class publishes instead of the general AT-to-AP worker. */
  static handles(op: AtCommitV1["ops"][number]): boolean {
    return op.collection === POST;
  }

  async publish(commit: AtCommitV1, op: AtCommitV1["ops"][number]): Promise<void> {
    // Written here for a post of the Pod's: sending it back would go round for ever. Bridge metadata alone says so,
    // since those writes state their ActivityPub origin as "native".
    if (op.bridge) return;
    const committedAt = Date.parse(commit.emittedAt);
    await this.worker.process(
      {
        repoDid: commit.did,
        rev: commit.rev,
        uri: op.uri ?? `at://${commit.did}/${op.collection}/${op.rkey}`,
        cid: op.cid ?? undefined,
        rkey: op.rkey,
        collection: op.collection,
        canonicalRefId: op.canonicalRefId,
        operation: op.action,
        ...(op.record && typeof op.record === "object" ? { record: op.record } : {}),
      },
      // The commit's own time, so that reading it again gives the same activity.
      Number.isNaN(committedAt)
        ? this.deps.translationContext
        : { ...this.deps.translationContext, now: () => new Date(committedAt) },
    );
  }
}

/**
 * The general translation, with the commit's revision in the intent's id: an edit back to an earlier text is an edit
 * of its own, not a repeat of the first, and so is a like given again.
 */
export class OwnRecordTranslator extends TranslatorRegistry<unknown> {
  private readonly general = new AtprotoToCanonicalTranslator();

  constructor(private readonly gates?: Pick<AtRecordReader, "getRecord">) {
    super();
  }

  override async translate(event: unknown, ctx: TranslationContext) {
    const translated = await this.general.translate(event, ctx);
    const intent = translated ? await this.withLimits(translated, event as { repoDid?: unknown; rkey?: unknown }) : null;
    const rev = (event as { rev?: unknown }).rev;
    if (!intent || typeof rev !== "string") return intent;
    return {
      ...intent,
      canonicalIntentId: createHash("sha256").update(`${intent.canonicalIntentId}:${rev}`).digest("hex"),
    };
  }

  /**
   * The post with the limits its author put on it, kept in two records under the post's own key. One that can't be
   * read stops the post here, to be tried again: it must not go out open to everyone.
   */
  private async withLimits(intent: CanonicalIntent, event: { repoDid?: unknown; rkey?: unknown }): Promise<CanonicalIntent> {
    const { repoDid, rkey } = event;
    if (!this.gates || (intent.kind !== "PostCreate" && intent.kind !== "PostEdit")) return intent;
    if (typeof repoDid !== "string" || typeof rkey !== "string") return intent;
    const [threadgate, postgate] = await Promise.all([
      this.gates.getRecord(repoDid, "app.bsky.feed.threadgate", rkey),
      this.gates.getRecord(repoDid, "app.bsky.feed.postgate", rkey),
    ]);
    if (!threadgate && !postgate) return intent;
    return {
      ...intent,
      interactionPolicy: {
        canReply: replyPolicyOfThreadgate(threadgate?.value),
        canQuote: quotePolicyOfPostgate(postgate?.value),
      },
    };
  }
}

export class PodPublishPort implements ActivityPubPublishPort {
  constructor(private readonly deps: OwnPostPublisherDeps) {}

  async publish(commands: ActivityPubProjectionCommand[]): Promise<void> {
    for (const command of commands) {
      const { activity, metadata } = command;
      const actor = activity["actor"];
      if (!metadata || typeof actor !== "string") {
        throw new ProtocolBridgeAdapterError("OWN_POST_COMMAND_INVALID", "An action for the Pod needs an actor and metadata.");
      }
      const receipt = await this.deliver({
        version: 1,
        activityId: String(activity["id"]),
        actor,
        activity,
        bridge: metadata,
        receivedAt: new Date(this.now()).toISOString(),
      });
      const post = metadata.object;
      if (activity["type"] === "Create" && post?.atUri && receipt.objectId) {
        await this.deps.links.save({
          atUri: post.atUri,
          canonicalRefId: post.canonicalRefId,
          activityPubObjectId: receipt.objectId,
        }).catch((error: unknown) => {
          // Read again: the Pod answers a repeat with the same id, and posts nothing twice.
          throw new ProtocolBridgeAdapterError(
            "OWN_POST_LINK_NOT_SAVED",
            `Could not keep a published post's id: ${error instanceof Error ? error.message : String(error)}`,
            undefined,
            true,
          );
        });
      }
      this.deps.logger?.info("Own ATProto action handed to the Pod for the fediverse", {
        type: activity["type"],
        atUri: post?.atUri,
        activityPubObjectId: receipt.objectId ?? null,
        ...(receipt.skipped ? { skipped: receipt.skipped } : {}),
      });
    }
  }

  private async deliver(event: ActivityPubBridgeIngressEvent): Promise<ActivityPubBridgeReceipt> {
    try {
      return await this.deps.pod.deliver(event);
    } catch (error) {
      // 500: the Pod is up and this post fails there. Anything else transient (Pod down, busy) is waited out.
      if (!(error instanceof ProtocolBridgeAdapterError) || error.status !== 500) throw error;
      const key = `protocol-bridge:own-post-failing:${event.bridge.canonicalIntentId}`;
      await this.deps.failures.set(key, String(this.now()), "EX", 24 * 60 * 60, "NX");
      const since = Number(await this.deps.failures.get(key));
      if (!since || this.now() - since < GIVE_UP_AFTER_MS) throw error;
      throw new ProtocolBridgeAdapterError("OWN_POST_GIVEN_UP", `The Pod kept failing on this post: ${error.message}`, 422, false);
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
