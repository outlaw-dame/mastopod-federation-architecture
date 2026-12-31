/**
 * Repeatable controlled workload for the actual ConversationBackfillService.
 * The fetch adapter is an in-memory corpus: request counts and coverage are
 * meaningful algorithmic measurements, not real origin latency, DB or CPU
 * capacity qualification. Resumption failure stays visible as its own grade.
 */
import {
  ConversationBackfillService,
  DEFAULT_CONVERSATION_BACKFILL_LIMITS,
  type ConversationBackfillClaims,
  type ConversationBackfillSink,
  type KnownPost,
  type ObjectClaim,
} from "../../federation/conversation-backfill/ConversationBackfillService.js";
import type { PublicContextFrontier } from "../../federation/conversation-backfill/PublicContextFrontier.js";
import { ConversationRecheck, apBackfillRecheckOutcome, recheckCooldown, type ConversationRecheckRedis } from "../../federation/conversation-backfill/ConversationRecheck.js";
import type { RemoteFetchRequest, RemoteFetchResult } from "../../remote-fetch/RemoteFetchService.js";

const ORIGIN = "https://fixture.example";
const ROOT = ORIGIN + "/0";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
type Route = "context" | "replies";
const post = (id: string, pointers: Record<string, unknown>) => ({
  id, type: "Note", attributedTo: ORIGIN + "/u", to: [PUBLIC], content: "fixture", ...pointers,
});

function workload(members: number, route: Route, paged = false) {
  const docs = new Map<string, Record<string, unknown>>();
  const ids = Array.from({ length: members }, (_, i) => ORIGIN + "/" + i);
  const threadClaims = new Set<string>();
  const threadLeases = new Map<string, string>();
  const objectLeases = new Map<string, string>();
  const frontiers = new Map<string, PublicContextFrontier>();
  let serial = 0;
  const known = new Map<string, KnownPost | null>();
  const published = new Set<string>();
  const publicationCounts = new Map<string, number>();
  const requests: string[] = [];
  const context = ROOT + "/context";
  const replies = ROOT + "/replies";
  docs.set(ROOT, post(ROOT, route === "context" ? { context, replies } : { replies }));
  if (route === "context") {
    if (!paged) docs.set(context, { id: context, type: "OrderedCollection", orderedItems: ids });
    else {
      docs.set(context, { id: context, type: "OrderedCollection", first: context + "/1" });
      for (let page = 0; page < Math.ceil(members / 10); page++) {
        const id = context + "/" + (page + 1);
        docs.set(id, { id, type: "OrderedCollectionPage", orderedItems: ids.slice(page * 10, page * 10 + 10),
          ...(page + 1 < Math.ceil(members / 10) ? { next: context + "/" + (page + 2) } : {}) });
      }
    }
  } else docs.set(replies, { id: replies, type: "Collection", items: ids.slice(1) });
  for (const id of ids.slice(1)) {
    docs.set(id, post(id, { inReplyTo: ROOT, replies: id + "/replies", ...(route === "context" ? { context } : {}) }));
    docs.set(id + "/replies", { id: id + "/replies", type: "Collection", items: [] });
  }
  const claims: ConversationBackfillClaims = {
    async claimThread(id) {
      if (threadClaims.has(id) || threadLeases.has(id)) return null;
      threadClaims.add(id);
      const token = String(++serial);
      threadLeases.set(id, token);
      return token;
    },
    async renewThread(id, token) { return threadLeases.get(id) === token; },
    async finishThread(id, token) {
      if (threadLeases.get(id) !== token) return false;
      threadLeases.delete(id);
      return true;
    },
    async readPublicContextFrontier(id, token) {
      const owned = threadLeases.get(id) === token;
      return { owned, frontier: owned ? frontiers.get(id) ?? null : null };
    },
    async writePublicContextFrontier(id, token, frontier) {
      if (threadLeases.get(id) !== token) return false;
      if (frontier) frontiers.set(id, structuredClone(frontier)); else frontiers.delete(id);
      return true;
    },
    async claimObject(id, force = false): Promise<ObjectClaim> {
      const previous = known.get(id) ?? null;
      if (objectLeases.has(id)) return { claimed: false, known: previous, pending: true };
      if (known.has(id) && !force) return { claimed: false, known: previous, pending: false };
      const token = String(++serial);
      objectLeases.set(id, token);
      return { claimed: true, token, previous };
    },
    async renewObject(id, token) { return objectLeases.get(id) === token; },
    async rememberObject(id, token, pointers) {
      if (objectLeases.get(id) !== token) return false;
      known.set(id, pointers);
      objectLeases.delete(id);
      return true;
    },
    async releaseObject(id, token) {
      if (objectLeases.get(id) !== token) return false;
      objectLeases.delete(id);
      return true;
    },
    async knownObject(id) { return known.get(id) ?? null; },
  };
  const newService = () => new ConversationBackfillService({
    claims, isLocalUrl: () => false,
    fetch: async ({ url }: RemoteFetchRequest): Promise<RemoteFetchResult> => {
      requests.push(url);
      const body = docs.get(url);
      return body
        ? { ok: true, status: 200, body: structuredClone(body), contentType: "application/activity+json", cached: false, finalUrl: url }
        : { ok: false, status: 404, reason: "remote-status" };
    },
  });
  const sink: ConversationBackfillSink = {
    screen: async () => null,
    publish: async p => { published.add(p.objectId); publicationCounts.set(p.objectId, (publicationCounts.get(p.objectId) ?? 0) + 1); },
  };
  return {
    requests, published, threadClaims, publicationCounts, frontiers, ids,
    // A replacement service instance for every pass models a process restart
    // over the same retained fixture claims, not live Valkey durability.
    run: () => newService().trigger({ postId: ROOT, includeNewThreads: true }, sink),
  };
}

export async function measureConversationBudget() {
  const limits = DEFAULT_CONVERSATION_BACKFILL_LIMITS;
  const scenarios = [];
  for (const members of [10, 100, 500, 1000]) {
    for (const route of ["context", "replies"] as const) {
      const samples = [];
      for (let i = 0; i < 5; i++) {
        const fixture = workload(members, route);
        const started = performance.now();
        const result = await fixture.run();
        if (!result) throw new Error("controlled backfill did not run");
        if (result.requests !== fixture.requests.length || result.requests > limits.maxRequests) {
          throw new Error("controlled backfill request accounting or budget mismatch");
        }
        if (fixture.published.size > limits.maxItems) throw new Error("controlled backfill item budget exceeded");
        samples.push({
          fixtureWallMs: performance.now() - started,
          requests: fixture.requests.length, uniqueMembers: fixture.published.size,
          recall: fixture.published.size / members, truncated: result.truncated,
        });
      }
      const sorted = [...samples].sort((a, b) => a.fixtureWallMs - b.fixtureWallMs);
      scenarios.push({ members, route, repeats: samples.length, samples, median: sorted[2]! });
    }
  }
  const paged = workload(1000, "context", true);
  const passes = [];
  for (let pass = 1; pass <= 3; pass++) {
    // Model the 15-minute thread cooldown elapsing but the 6-hour object
    // cache remaining warm. This is not wall-clock or live replica recovery.
    paged.threadClaims.clear();
    const before = paged.requests.length;
    const result = await paged.run();
    if (!result) throw new Error("paged workload did not run");
    const requested = paged.requests.slice(before);
    if (result.requests !== requested.length || result.requests > limits.maxRequests) throw new Error("paged budget mismatch");
    passes.push({
      pass, requests: result.requests, uniqueMembers: paged.published.size,
      recall: paged.published.size / 1000, truncated: result.truncated,
      page51Requested: requested.includes(ROOT + "/context/51"),
      duplicatePublications: [...paged.publicationCounts.values()].reduce((sum,n) => sum + Math.max(0,n-1),0),
      continuationPending: result.continuationPending === true,
      incomplete: result.incomplete,
    });
  }
  const expected = new Set(paged.ids);
  const falsePositives = [...paged.published].filter(id => !expected.has(id)).length;
  const falseNegatives = paged.ids.filter(id => !paged.published.has(id)).length;
  const duplicates = [...paged.publicationCounts.values()].reduce((sum,n)=>sum+Math.max(0,n-1),0);
  const qualified = falsePositives === 0 && falseNegatives === 0 && duplicates === 0 && passes.at(-1)?.truncated === false
    && passes.at(-1)?.incomplete === false && paged.frontiers.size === 0;
  return {
    scope: "in-memory-origin-fixture-actual-service",
    performanceGrade: "U" as const,
    limits,
    scenarios,
    paged: {
      expectedMembers: 1000, pageCount: 100, pageSize: 10, passes,
      falsePositives, falseNegatives, duplicatePublications: duplicates, retainedFrontiers: paged.frontiers.size,
      // Separate from the real-peer, persistence, and scale gates.
      resumptionGrade: qualified ? "A" as const : "F" as const,
    },
  };
}


/**
 * Drive the actual recheck scheduler with the actual 1,000-member service
 * fixture, respecting its configured cooldown rather than clearing the
 * simulated thread claim at arbitrary retry times. Integration CI supplies
 * a real Valkey queue; unit tests use the existing deterministic adapter.
 */
export async function measureScheduledConversationBudget(redis: ConversationRecheckRedis) {
  const limits=DEFAULT_CONVERSATION_BACKFILL_LIMITS;
  const fixture=workload(1000,"context",true);
  let now=1_000_000, premature=0, invocations=0;
  let nextAllowed=now+limits.threadCooldownSeconds*1000;
  const first=await fixture.run();
  if(!first?.continuationPending)throw new Error("fixture did not retain a continuation");
  const counts=[fixture.published.size];
  const recheck=new ConversationRecheck(redis,{now:()=>now});
  recheck.register("ap",async id=>{
    invocations++;
    if(id!==ROOT)throw new Error("continuation scheduled wrong root");
    if(now<nextAllowed){premature++;return recheckCooldown(limits.threadCooldownSeconds);}
    fixture.threadClaims.clear();
    const result=await fixture.run();
    if(!result)throw new Error("fixture did not run");
    counts.push(fixture.published.size);
    nextAllowed=now+(result.cooldownRetrySeconds??limits.threadCooldownSeconds)*1000;
    return apBackfillRecheckOutcome(result,limits.threadCooldownSeconds);
  });
  const scheduled=await recheck.scheduleSoon("ap",ROOT,first.cooldownRetrySeconds);
  const polls:number[]=[];
  for(const delay of [120_000,780_000,600_000,300_000]){
    now+=delay;polls.push(await recheck.pollOnce());
  }
  const duplicates=[...fixture.publicationCounts.values()].reduce((n,count)=>n+Math.max(0,count-1),0);
  return {scheduled,counts,polls,premature,invocations,duplicates,retainedFrontiers:fixture.frontiers.size,
    grade:scheduled && counts.length===3 && counts.at(-1)===1000 && !premature && duplicates===0 && fixture.frontiers.size===0 ? "A":"F"};
}
