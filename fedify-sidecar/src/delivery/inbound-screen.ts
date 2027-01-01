/**
 * Whether this server takes an ActivityPub activity from another server: the one check for every way in.
 *
 * The inbound worker runs it on what arrives at the sidecar's own inboxes, and POST /internal/mrf/screen runs it for
 * the Pod provider on what a server delivers straight to a Pod (routes in inbound-screen-route.ts), so a server block,
 * a moderation rule or a listed word holds whichever address a server knows.
 *
 * In this order, the first refusal wins:
 *   1. server blocks: the sender's server, and the server of the post it brings or passes on
 *   2. posts this server's moderators took down
 *   3. subject rules (moderation blocks and suspensions of an account or a domain)
 *   4. listed words, then the spam rules of the MRF (reputation, fingerprint, keywords, link domains)
 */
import type { MRFAdminStore } from "../admin/mrf/store.js";
import { evaluateActivityPubSubjectPolicy } from "../mrf/ActivityPubSubjectPolicy.js";
import type { SpamDecision, SpamEvaluator } from "../mrf/SpamEvaluator.js";
import { activityTypes, shortNames } from "../utils/activityTypes.js";
import { audienceIncludesPublic } from "../utils/searchConsent.js";

type Json = Record<string, unknown>;
type SubjectDecision = NonNullable<Awaited<ReturnType<typeof evaluateActivityPubSubjectPolicy>>>;

export interface InboundScreenDeps {
  isDomainBlocked(host: string): Promise<boolean>;
  isRemovedObject?: ((objectId: string) => Promise<boolean>) | undefined;
  resolveWebIdForActorUri?: ((actorUri: string) => Promise<string | null>) | undefined;
  getMrfAdminStore?: (() => MRFAdminStore | null) | undefined;
  spamEvaluator?: Pick<SpamEvaluator, "evaluateAp"> | undefined;
  /** The sender's profile, which some spam rules read; null when it can't be read. */
  fetchActorDocument(actorUri: string): Promise<Json | null>;
}

export type InboundRefusal =
  | { by: "server-block"; host: string; of: "sender" | "post" }
  | { by: "malformed"; objects: number }
  | { by: "moderator-removed"; objectId: string }
  | { by: "subject-policy"; decision: SubjectDecision }
  | { by: "spam"; decision: SpamDecision };

export function activityVisibility(activity: Json): "public" | "unlisted" | "followers" | "direct" {
  if (audienceIncludesPublic(activity["to"])) return "public";
  if (audienceIncludesPublic(activity["cc"])) return "unlisted";
  const to = Array.isArray(activity["to"]) ? activity["to"] : [activity["to"]];
  return to.some((recipient) => typeof recipient === "string" && recipient.endsWith("/followers")) ? "followers" : "direct";
}

function idOf(value: unknown): string | null {
  const id = value && typeof value === "object" && !Array.isArray(value) ? (value as Json)["id"] ?? (value as Json)["@id"] : value;
  return typeof id === "string" ? id : null;
}

function hostOf(uri: string): string | null {
  try {
    return new URL(uri).hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

const BRINGS_A_POST = new Set(["Create", "Update", "Announce", "Add"]);
/** One activity brings one post; a few servers group several. */
const MAX_OBJECTS = 20;

/** Who a post is from: its own address and its authors. For an activity that is passed on, also its sender and its post. */
function sourcesOf(object: unknown, level = 0): Array<{ uri: string; host: string }> {
  const found = new Map<string, string>();
  const body = object && typeof object === "object" && !Array.isArray(object) ? shortNames(object as Json) : {};
  for (const from of [object, ...[body["attributedTo"], body["actor"]].flatMap((stated) => Array.isArray(stated) ? stated.slice(0, MAX_OBJECTS) : [stated])]) {
    const uri = idOf(from);
    const host = uri && hostOf(uri);
    if (uri && host) found.set(uri, host);
  }
  const within = level < 2 && body["object"] ? sourcesOf(body["object"], level + 1) : [];
  return [...[...found].map(([uri, host]) => ({ uri, host })), ...within];
}

const stops = (action: string) => action === "filter" || action === "reject";

/** The refusal, or null when the activity may come in. */
export async function screenInboundActivity(
  deps: InboundScreenDeps,
  input: { activity: Json; actorUri: string; requestId: string },
): Promise<InboundRefusal | null> {
  const { actorUri, requestId } = input;
  const activity = shortNames(input.activity);
  const types = activityTypes(activity);
  const brings = types.some((type) => BRINGS_A_POST.has(type));
  const activityId = typeof activity["id"] === "string" ? activity["id"] : requestId;
  const senderHost = hostOf(actorUri);

  if (senderHost && await deps.isDomainBlocked(senderHost)) return { by: "server-block", host: senderHost, of: "sender" };
  const objects = Array.isArray(activity["object"]) ? activity["object"] : [activity["object"]];
  if (brings && objects.length > MAX_OBJECTS) return { by: "malformed", objects: objects.length };
  const posts = new Map((brings ? objects.flatMap((object) => sourcesOf(object)) : []).map(({ uri, host }) => [uri, host]));
  for (const host of new Set(posts.values())) {
    if (await deps.isDomainBlocked(host)) return { by: "server-block", host, of: "post" };
  }

  if (deps.isRemovedObject && brings) {
    for (const objectId of new Set(objects.flatMap((object) => [idOf(object), idOf((object as Json | null)?.["object"])]))) {
      if (objectId && await deps.isRemovedObject(objectId).catch(() => false)) return { by: "moderator-removed", objectId };
    }
  }

  const visibility = activityVisibility(activity);
  const actorWebId = await deps.resolveWebIdForActorUri?.(actorUri).catch(() => null);
  const store = deps.getMrfAdminStore?.() ?? null;
  const subjects = [
    { actorUri, actorWebId: actorWebId ?? undefined, originHost: senderHost ?? undefined },
    // What someone writes themselves is theirs; what they pass on may be by anyone, on their own server too.
    ...[...posts].filter(([uri, host]) => uri !== actorUri && (host !== senderHost || types.includes("Announce")))
      .map(([uri, host]) => ({ actorUri: uri, actorWebId: uri, originHost: host })),
  ];
  for (const subject of subjects) {
    const decision = await evaluateActivityPubSubjectPolicy(store, { activityId, ...subject, visibility }, { requestId });
    if (decision && stops(decision.appliedAction)) return { by: "subject-policy", decision };
  }

  if (deps.spamEvaluator) {
    const spam = await deps.spamEvaluator.evaluateAp({
      activityId, actorUri, activity, visibility, requestId,
      actorDocument: await deps.fetchActorDocument(actorUri).catch(() => null),
      originHost: senderHost ?? undefined,
    });
    if (spam && stops(spam.appliedAction)) return { by: "spam", decision: spam };
  }
  return null;
}

/** A refusal as it is counted (the metric's stage) and logged. */
export function describeRefusal(refusal: InboundRefusal): { stage: string; message: string; details: Json } {
  switch (refusal.by) {
    case "server-block":
      return {
        stage: refusal.of === "post" ? "boost_domain_blocked" : "domain_blocked",
        message: refusal.of === "post" ? "Activity with a post from a blocked domain discarded" : "Activity from blocked domain discarded",
        details: { blockedHost: refusal.host },
      };
    case "malformed":
      return { stage: "malformed", message: "Activity with too many objects discarded", details: { objects: refusal.objects } };
    case "moderator-removed":
      return { stage: "moderator_removed", message: "Activity on a post taken down by moderators discarded", details: {} };
    case "subject-policy": {
      const { appliedAction, matchedOn, matchedValue, traceId } = refusal.decision;
      return {
        stage: appliedAction === "reject" ? "subject_policy_reject" : "subject_policy_filter",
        message: "Inbound activity discarded by ActivityPub subject policy",
        details: { action: appliedAction, matchedOn, matchedValue, traceId },
      };
    }
    case "spam": {
      const { appliedAction, moduleId, traceId } = refusal.decision;
      return {
        stage: appliedAction === "reject" ? "spam_reject" : "spam_filter",
        message: "Inbound activity discarded by spam evaluator",
        details: { moduleId, action: appliedAction, traceId },
      };
    }
  }
}
