import { describe, expect, it } from "vitest";
import {
  BACKFILL_EXPECTATIONS,
  evaluateConversationBackfill,
  sumMetric,
  type ConversationThreadManifest,
  type Stream2Event,
} from "./conversationBackfillEvidence.js";

const m = (path: string) => `https://mastodon/users/${path}`;
const manifest: ConversationThreadManifest = {
  marker: "run-1",
  root: m("mpeer/statuses/1"),
  first: m("mpeer2/statuses/2"),
  blocked: m("mblocked/statuses/3"),
  underBlocked: m("mpeer2/statuses/4"),
  sibling: m("mpeer/statuses/5"),
  remote: "https://akkoma/objects/x",
  answer: m("mpeer/statuses/6"),
  delivered: m("interop/statuses/7"),
};
const authorOf = (id: string) => (id.startsWith("https://akkoma/") ? "https://akkoma/users/interop" : id.replace(/\/statuses\/\d+$/, ""));

function backfilled(role: keyof ConversationThreadManifest, parent: string | null): Stream2Event {
  const id = manifest[role];
  return {
    actorUri: authorOf(id),
    path: "conversation-backfill",
    activity: { type: "Create", object: { id, type: "Note", ...(parent ? { inReplyTo: parent } : {}) } },
    meta: {
      originFetch: {
        objectId: id,
        authorUri: authorOf(id),
        via: "conversation-backfill",
        route: "ancestor",
        threadKey: manifest.root,
        counts: role === "sibling" ? { likeCount: 1, repostCount: 0 } : { likeCount: 0 },
      },
    },
  };
}

function goodEvents(): Stream2Event[] {
  const events = BACKFILL_EXPECTATIONS.map((e) => backfilled(e.role, e.parent ? manifest[e.parent] : null));
  events.push({ actorUri: authorOf(manifest.delivered), activity: { type: "Create", object: { id: manifest.delivered, inReplyTo: manifest.answer } } });
  return events;
}

const metrics = [
  "# HELP fedify_ap_conversation_backfill_posts_total x",
  'fedify_ap_conversation_backfill_posts_total{outcome="published",route="ancestor"} 4',
  'fedify_ap_conversation_backfill_posts_total{outcome="published",route="replies"} 2',
  'fedify_ap_conversation_backfill_posts_total{outcome="screened",route="replies"} 1',
  'fedify_ap_conversation_backfill_passes_total{outcome="done"} 1',
  'fedify_ap_conversation_backfill_routes_total{route="replies"} 1',
].join("\n");

describe("live conversation backfill evidence", () => {
  it("passes when every post came in from its own server and the blocked one did not", () => {
    const verdict = evaluateConversationBackfill(manifest, goodEvents(), metrics);
    expect(verdict.failures).toEqual([]);
    expect(verdict.ok).toBe(true);
    expect(verdict.quality).toMatchObject({ grade: "A", performanceGrade: "U", expectedMembers: 7, observedMembers: 7,
      truePositives: 7, falsePositives: 0, falseNegatives: 0, precision: 1, recall: 1, duplicateCreateEvents: 0,
      siblingLikes: { expected: 1, observed: 1, absoluteError: 0 } });
    expect(verdict.metrics).toMatchObject({ published: 6, screened: 1, passesDone: 1, repliesRoute: 1 });
    expect(verdict.backfilled.find((p) => p.role === "remote")?.authorUri).toBe("https://akkoma/users/interop");
  });

  it("fails when the blocked account's post is published, or a reply under it is missing", () => {
    const events = goodEvents().filter((e) => (e.activity?.object as { id: string }).id !== manifest.underBlocked);
    events.push(backfilled("blocked", manifest.root));
    const verdict = evaluateConversationBackfill(manifest, events, metrics);
    expect(verdict.ok).toBe(false);
    expect(verdict.blockedPublished).toBe(true);
    expect(verdict.failures.join("\n")).toContain("underBlocked");
  });

  it("fails when a post claims another server's author, or the delivered reply never arrived", () => {
    const events = goodEvents().filter((e) => (e.activity?.object as { id: string }).id !== manifest.delivered);
    const remote = events.find((e) => (e.activity?.object as { id: string }).id === manifest.remote)!;
    remote.meta!.originFetch!.authorUri = "https://mastodon/users/mpeer";
    remote.actorUri = "https://mastodon/users/mpeer";
    const verdict = evaluateConversationBackfill(manifest, events, metrics);
    expect(verdict.failures.some((f) => f.startsWith("remote:"))).toBe(true);
    expect(verdict.failures.some((f) => f.includes("delivered reply"))).toBe(true);
  });

  it("fails when the origin's like count did not come through", () => {
    const events = goodEvents();
    const sibling = events.find((e) => (e.activity?.object as { id: string }).id === manifest.sibling)!;
    sibling.meta!.originFetch!.counts = { likeCount: 0 };
    const verdict = evaluateConversationBackfill(manifest, events, metrics);
    expect(verdict.failures.some((f) => f.startsWith("sibling: expected the like count"))).toBe(true);
  });

  it("grades overcount as a failure, rather than accepting any positive value", () => {
    const events = goodEvents();
    const sibling = events.find(e => (e.activity?.object as { id: string }).id === manifest.sibling)!;
    sibling.meta!.originFetch!.counts = { likeCount: 2 };
    const verdict = evaluateConversationBackfill(manifest, events, metrics);
    expect(verdict.ok).toBe(false);
    expect(verdict.quality).toMatchObject({ grade: "F", siblingLikes: { expected: 1, observed: 2, absoluteError: 1 } });
  });

  it("measures missing, unexpected and duplicate members without counting unrelated conversation events", () => {
    const events = goodEvents().filter(e => (e.activity?.object as { id: string }).id !== manifest.underBlocked);
    const extraneous = "https://mastodon/users/other/statuses/999";
    events.push({ activity: { type: "Create", object: { id: extraneous, inReplyTo: manifest.root } } });
    // Arrives ahead of its unexpected parent; reachability must still find it.
    const descendant = "https://mastodon/users/other/statuses/1000";
    events.unshift({ activity: { type: "Create", object: { id: descendant, inReplyTo: extraneous } } });
    events.push(events[1]!);
    events.push({ activity: { type: "Create", object: { id: "https://mastodon/users/other/statuses/1001" } } });
    const verdict = evaluateConversationBackfill(manifest, events, metrics);
    expect(verdict.ok).toBe(false);
    expect(verdict.quality).toMatchObject({ grade: "F", expectedMembers: 7, observedMembers: 8, truePositives: 6,
      falsePositives: 2, falseNegatives: 1, precision: 6 / 8, recall: 6 / 7, duplicateCreateEvents: 1,
      missingObjectIds: [manifest.underBlocked], unexpectedObjectIds: [descendant, extraneous].sort() });
  });

  it("fails when nothing was screened (the blocked post was never read)", () => {
    const verdict = evaluateConversationBackfill(manifest, goodEvents(), metrics.replace(/.*screened.*\n/, ""));
    expect(verdict.ok).toBe(false);
    expect(verdict.metrics["screened"]).toBe(0);
  });

  it("sums labelled Prometheus samples", () => {
    expect(sumMetric(metrics, "fedify_ap_conversation_backfill_posts_total", { outcome: "published" })).toBe(6);
    expect(sumMetric(metrics, "fedify_ap_conversation_backfill_posts_total")).toBe(7);
    expect(sumMetric(metrics, "fedify_ap_conversation_backfill_routes_total", { route: "context" })).toBe(0);
  });
});
