/**
 * What the live conversation backfill proof expects to see on Stream2, and
 * the check of what it saw. Pure, so it is unit tested; the runner
 * (ApConversationBackfillProof.ts) seeds the thread and collects events.
 *
 * The thread seeded on real servers:
 *
 *   root          mastodon/mpeer
 *   ├─ first      mastodon/mpeer2
 *   │  └─ remote  akkoma/interop          (another server: read from Akkoma)
 *   │     └─ answer     mastodon/mpeer
 *   │        └─ delivered  mastodon/interop   (the only post delivered to us)
 *   ├─ blocked    mastodon/mblocked       (blocked by the sidecar's subject rule)
 *   │  └─ underBlocked  mastodon/mpeer2   (must still come in)
 *   └─ sibling    mastodon/mpeer          (only reachable from the thread, liked once)
 */

export interface ConversationThreadManifest {
  marker: string;
  root: string;
  first: string;
  blocked: string;
  underBlocked: string;
  sibling: string;
  remote: string;
  answer: string;
  delivered: string;
}

/** One Stream2 event, as the sidecar publishes it. */
export interface Stream2Event {
  activity?: { id?: unknown; type?: unknown; actor?: unknown; object?: unknown };
  actorUri?: unknown;
  path?: unknown;
  meta?: {
    originFetch?: {
      objectId?: unknown;
      authorUri?: unknown;
      via?: unknown;
      route?: unknown;
      threadKey?: unknown;
      counts?: Record<string, unknown>;
    };
  };
}

export interface BackfilledPostEvidence {
  role: keyof ConversationThreadManifest;
  objectId: string;
  authorUri: string;
  route: string;
  threadKey: string | null;
  inReplyTo: string | null;
  counts: Record<string, unknown> | null;
}

export interface ConversationBackfillVerdict {
  ok: boolean;
  failures: string[];
  backfilled: BackfilledPostEvidence[];
  delivered: { seen: boolean; backfilledToo: boolean };
  blockedPublished: boolean;
  metrics: Record<string, number>;
}

/** Posts that only the backfill can bring in, and the parent each must name. */
export const BACKFILL_EXPECTATIONS: ReadonlyArray<{
  role: keyof ConversationThreadManifest;
  parent: keyof ConversationThreadManifest | null;
  host: "mastodon" | "akkoma";
}> = [
  { role: "root", parent: null, host: "mastodon" },
  { role: "first", parent: "root", host: "mastodon" },
  { role: "remote", parent: "first", host: "akkoma" },
  { role: "answer", parent: "remote", host: "mastodon" },
  { role: "underBlocked", parent: "blocked", host: "mastodon" },
  { role: "sibling", parent: "root", host: "mastodon" },
];

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function idOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return str((value as Record<string, unknown>)["id"]);
  return null;
}

function hostOf(uri: string): string | null {
  try {
    return new URL(uri).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** The object id an event carries (a Create's object, or the object itself). */
export function eventObjectId(event: Stream2Event): string | null {
  return idOf(event.activity?.object) ?? null;
}

/** Sums Prometheus samples of one metric by a label filter (text exposition format). */
export function sumMetric(text: string, name: string, labels: Record<string, string> = {}): number {
  let total = 0;
  for (const line of text.split("\n")) {
    if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) continue;
    const match = /^([^{\s]+)(\{([^}]*)\})?\s+([0-9.eE+-]+)/.exec(line);
    if (!match || match[1] !== name) continue;
    const labelText = match[3] ?? "";
    const parsed: Record<string, string> = {};
    for (const pair of labelText.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) {
      parsed[pair[1]!] = pair[2]!;
    }
    if (Object.entries(labels).every(([key, value]) => parsed[key] === value)) {
      const value = Number(match[4]);
      if (Number.isFinite(value)) total += value;
    }
  }
  return total;
}

export function evaluateConversationBackfill(
  manifest: ConversationThreadManifest,
  events: Stream2Event[],
  metricsText: string,
): ConversationBackfillVerdict {
  const failures: string[] = [];
  const backfilled: BackfilledPostEvidence[] = [];

  const byObject = new Map<string, Stream2Event[]>();
  for (const event of events) {
    const objectId = eventObjectId(event);
    if (!objectId) continue;
    const list = byObject.get(objectId) ?? [];
    list.push(event);
    byObject.set(objectId, list);
  }
  const viaBackfill = (objectId: string): Stream2Event | undefined =>
    (byObject.get(objectId) ?? []).find((event) => event.meta?.originFetch?.via === "conversation-backfill");

  for (const expectation of BACKFILL_EXPECTATIONS) {
    const objectId = manifest[expectation.role];
    const event = viaBackfill(objectId);
    if (!event) {
      failures.push(`${expectation.role} (${objectId}) was not brought in by the backfill`);
      continue;
    }
    const origin = event.meta!.originFetch!;
    const object = (event.activity?.object ?? {}) as Record<string, unknown>;
    const authorUri = str(origin.authorUri) ?? "";
    const inReplyTo = idOf(object["inReplyTo"]);
    const evidence: BackfilledPostEvidence = {
      role: expectation.role,
      objectId,
      authorUri,
      route: str(origin.route) ?? "",
      threadKey: str(origin.threadKey),
      inReplyTo,
      counts: origin.counts && typeof origin.counts === "object" ? origin.counts : null,
    };
    backfilled.push(evidence);

    if (str(origin.objectId) !== objectId) failures.push(`${expectation.role}: originFetch.objectId does not match the post`);
    if (hostOf(authorUri) !== expectation.host || hostOf(objectId) !== expectation.host) {
      failures.push(`${expectation.role}: expected a post and author on ${expectation.host}, got ${objectId} by ${authorUri}`);
    }
    if (str(event.actorUri) !== authorUri) failures.push(`${expectation.role}: the event's actor is not the post's author`);
    const expectedParent = expectation.parent ? manifest[expectation.parent] : null;
    if (inReplyTo !== expectedParent) {
      failures.push(`${expectation.role}: inReplyTo ${inReplyTo ?? "none"}, expected ${expectedParent ?? "none"}`);
    }
    if (evidence.threadKey !== null && evidence.threadKey !== manifest.root) {
      failures.push(`${expectation.role}: thread named ${evidence.threadKey}, expected the first post ${manifest.root}`);
    }
  }

  // Counts come from the origin: the sibling was liked once on Mastodon.
  const sibling = backfilled.find((post) => post.role === "sibling");
  const siblingLikes = Number(sibling?.counts?.["likeCount"] ?? Number.NaN);
  if (sibling && !(siblingLikes >= 1)) {
    failures.push(`sibling: expected the like count its own server states (at least 1), got ${JSON.stringify(sibling.counts)}`);
  }

  const deliveredEvents = byObject.get(manifest.delivered) ?? [];
  const delivered = {
    seen: deliveredEvents.some((event) => !event.meta?.originFetch),
    backfilledToo: deliveredEvents.some((event) => event.meta?.originFetch?.via === "conversation-backfill"),
  };
  if (!delivered.seen) failures.push(`the delivered reply (${manifest.delivered}) never reached Stream2`);

  const blockedPublished = (byObject.get(manifest.blocked) ?? []).length > 0;
  if (blockedPublished) failures.push(`the blocked account's post (${manifest.blocked}) was published`);

  const metrics = {
    published: sumMetric(metricsText, "fedify_ap_conversation_backfill_posts_total", { outcome: "published" }),
    screened: sumMetric(metricsText, "fedify_ap_conversation_backfill_posts_total", { outcome: "screened" }),
    fetchFailed: sumMetric(metricsText, "fedify_ap_conversation_backfill_posts_total", { outcome: "fetch-failed" }),
    rejected: sumMetric(metricsText, "fedify_ap_conversation_backfill_posts_total", { outcome: "rejected" }),
    passesDone: sumMetric(metricsText, "fedify_ap_conversation_backfill_passes_total", { outcome: "done" }),
    contextRoute: sumMetric(metricsText, "fedify_ap_conversation_backfill_routes_total", { route: "context" }),
    repliesRoute: sumMetric(metricsText, "fedify_ap_conversation_backfill_routes_total", { route: "replies" }),
  };
  if (metrics.screened < 1) failures.push("the backfill screened no post, so the blocked account's post was never read and refused");
  if (metrics.passesDone < 1) failures.push("no backfill pass finished");

  return { ok: failures.length === 0, failures, backfilled, delivered, blockedPublished, metrics };
}
