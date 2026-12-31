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
  /** Grading refers to this one disposable conversation, not a scale or privacy certification. */
  quality: {
    grade: "A" | "F";
    scope: "disposable-public-fixture-correctness";
    performanceGrade: "U";
    expectedMembers: number;
    observedMembers: number;
    observedCreateEvents: number;
    truePositives: number;
    falsePositives: number;
    falseNegatives: number;
    precision: number | null;
    recall: number;
    duplicateCreateEvents: number;
    unexpectedObjectIds: string[];
    missingObjectIds: string[];
    siblingLikes: { expected: number; observed: number | null; absoluteError: number | null };
  };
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

/** Identify the fixture's Create events, including unexpected descendants, rather than prefiltering by expected IDs. */
function scopedCreates(manifest: ConversationThreadManifest, events: Stream2Event[]): Stream2Event[] {
  const scope = new Set<string>(Object.values(manifest).filter(value => value.startsWith("https://")));
  const children = new Map<string, Set<string>>();
  const creates = events.filter(event => event.activity?.type === "Create" && eventObjectId(event) !== null);
  for (const event of creates) {
    const id = eventObjectId(event)!;
    const object = event.activity?.object;
    const parent = object && typeof object === "object" ? idOf((object as Record<string, unknown>)["inReplyTo"]) : null;
    if (event.meta?.originFetch?.threadKey === manifest.root) scope.add(id);
    if (parent) {
      const direct = children.get(parent) ?? new Set<string>();
      direct.add(id);
      children.set(parent, direct);
    }
  }
  const queue = [...scope];
  for (let i = 0; i < queue.length; i++) {
    for (const child of children.get(queue[i]!) ?? []) {
      if (scope.has(child)) continue;
      scope.add(child);
      queue.push(child);
    }
  }
  return creates.filter(event => scope.has(eventObjectId(event)!));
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
  const scoped = scopedCreates(manifest, events);
  for (const event of scoped) {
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

  // The fixture creates exactly one favorite; overcount and undercount both fail.
  const sibling = backfilled.find((post) => post.role === "sibling");
  const rawLikes = sibling?.counts?.["likeCount"];
  const siblingLikes = typeof rawLikes === "number" && Number.isSafeInteger(rawLikes) && rawLikes >= 0 ? rawLikes : null;
  if (sibling && siblingLikes !== 1) {
    failures.push(`sibling: expected the like count its own server states (exactly 1), got ${JSON.stringify(sibling.counts)}`);
  }

  const deliveredEvents = byObject.get(manifest.delivered) ?? [];
  const delivered = {
    seen: deliveredEvents.some((event) => !event.meta?.originFetch),
    backfilledToo: deliveredEvents.some((event) => event.meta?.originFetch?.via === "conversation-backfill"),
  };
  if (!delivered.seen) failures.push(`the delivered reply (${manifest.delivered}) never reached Stream2`);

  const blockedPublished = (byObject.get(manifest.blocked) ?? []).length > 0;
  if (blockedPublished) failures.push(`the blocked account's post (${manifest.blocked}) was published`);

  // Ground truth: six discovered posts and the one explicitly delivered reply.
  // The blocked post is not an expected member; unrelated events are excluded
  // only by relationship, not by a whitelist of expected outcomes.
  const expected = new Set([...BACKFILL_EXPECTATIONS.map(expectation => manifest[expectation.role]), manifest.delivered]);
  const observed = new Set(byObject.keys());
  const missingObjectIds = [...expected].filter(id => !observed.has(id)).sort();
  const unexpectedObjectIds = [...observed].filter(id => !expected.has(id)).sort();
  const truePositives = expected.size - missingObjectIds.length;
  const duplicateCreateEvents = scoped.length - observed.size;
  if (unexpectedObjectIds.length) failures.push(`unexpected conversation Create objects: ${unexpectedObjectIds.join(", ")}`);
  if (duplicateCreateEvents) failures.push(`duplicate conversation Create events: ${duplicateCreateEvents}`);
  const quality: ConversationBackfillVerdict["quality"] = {
    grade: "F", scope: "disposable-public-fixture-correctness", performanceGrade: "U",
    expectedMembers: expected.size, observedMembers: observed.size, observedCreateEvents: scoped.length,
    truePositives, falsePositives: unexpectedObjectIds.length, falseNegatives: missingObjectIds.length,
    precision: observed.size ? truePositives / observed.size : null, recall: truePositives / expected.size,
    duplicateCreateEvents, unexpectedObjectIds, missingObjectIds,
    siblingLikes: { expected: 1, observed: siblingLikes, absoluteError: siblingLikes === null ? null : Math.abs(siblingLikes - 1) },
  };

  // These are process-wide metrics, not the fixture's member totals.
  const metrics = {
    published: sumMetric(metricsText, "fedify_ap_conversation_backfill_posts_total", { outcome: "published" }),
    screened: sumMetric(metricsText, "fedify_ap_conversation_backfill_posts_total", { outcome: "screened" }),
    fetchFailed: sumMetric(metricsText, "fedify_ap_conversation_backfill_posts_total", { outcome: "fetch-failed" }),
    rejected: sumMetric(metricsText, "fedify_ap_conversation_backfill_posts_total", { outcome: "rejected" }),
    passesDone: sumMetric(metricsText, "fedify_ap_conversation_backfill_passes_total", { outcome: "done" }),
    passesTruncated: sumMetric(metricsText, "fedify_ap_conversation_backfill_passes_total", { outcome: "truncated" }),
    passesIncomplete: sumMetric(metricsText, "fedify_ap_conversation_backfill_passes_total", { outcome: "incomplete" }),
    historyRoute: sumMetric(metricsText, "fedify_ap_conversation_backfill_routes_total", { route: "history" }),
    contextRoute: sumMetric(metricsText, "fedify_ap_conversation_backfill_routes_total", { route: "context" }),
    repliesRoute: sumMetric(metricsText, "fedify_ap_conversation_backfill_routes_total", { route: "replies" }),
  };
  if (metrics.screened < 1) failures.push("the backfill screened no post, so the blocked account's post was never read and refused");
  if (metrics.passesDone < 1) failures.push("no backfill pass finished");

  quality.grade = failures.length === 0 ? "A" : "F";
  return { ok: failures.length === 0, failures, backfilled, delivered, blockedPublished, quality, metrics };
}
