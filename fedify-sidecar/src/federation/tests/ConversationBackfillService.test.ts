import { describe, expect, it, vi } from "vitest";
import {
  ConversationBackfillService,
  verifyOriginPost,
  type ConversationBackfillClaims,
  type ConversationBackfillEvent,
  type ConversationBackfillSink,
  type KnownPost,
  type ObjectClaim,
  type VerifiedOriginPost,
} from "../conversation-backfill/ConversationBackfillService.js";
import type { PublicContextFrontier } from "../conversation-backfill/PublicContextFrontier.js";
import type { RemoteFetchRequest, RemoteFetchResult } from "../../remote-fetch/RemoteFetchService.js";

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

function post(id: string, author: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, type: "Note", attributedTo: author, to: [PUBLIC], content: `<p>${id}</p>`, ...extra };
}

class MemoryClaims implements ConversationBackfillClaims {
  threads = new Set<string>();
  threadLeases = new Map<string, string>();
  retries: string[] = [];
  frontiers = new Map<string, PublicContextFrontier>();
  posts = new Map<string, KnownPost | null>();
  async claimThread(key: string): Promise<string | null> {
    if (this.threads.has(key) || this.threadLeases.has(key)) return null;
    this.threads.add(key);
    const token = String(++this.serial);
    this.threadLeases.set(key, token);
    return token;
  }
  async renewThread(key: string, token: string): Promise<boolean> {
    return this.threadLeases.get(key) === token;
  }
  async finishThread(key: string, token: string, retrySeconds?: number): Promise<boolean> {
    if (this.threadLeases.get(key) !== token) return false;
    if (retrySeconds) this.retries.push(key);
    this.threadLeases.delete(key);
    return true;
  }
  async readPublicContextFrontier(key: string, token: string) {
    const owned = this.threadLeases.get(key) === token;
    return { owned, frontier: owned ? this.frontiers.get(key) ?? null : null };
  }
  async writePublicContextFrontier(key: string, token: string, frontier: PublicContextFrontier | null): Promise<boolean> {
    if (this.threadLeases.get(key) !== token) return false;
    if (frontier) this.frontiers.set(key, structuredClone(frontier));
    else this.frontiers.delete(key);
    return true;
  }
  leases = new Map<string, string>();
  serial = 0;
  async claimObject(id: string, force = false): Promise<ObjectClaim> {
    const known = this.posts.get(id) ?? null;
    if (this.leases.has(id)) return { claimed: false, known, pending: true };
    if (this.posts.has(id) && !force) return { claimed: false, known, pending: false };
    const token = String(++this.serial);
    this.leases.set(id, token);
    return { claimed: true, token, previous: known };
  }
  async renewObject(id: string, token: string): Promise<boolean> {
    return this.leases.get(id) === token;
  }
  async rememberObject(id: string, token: string, known: KnownPost): Promise<boolean> {
    if (this.leases.get(id) !== token) return false;
    this.posts.set(id, known);
    this.leases.delete(id);
    return true;
  }
  async releaseObject(id: string, token: string): Promise<boolean> {
    if (this.leases.get(id) !== token) return false;
    this.leases.delete(id);
    return true;
  }
  async knownObject(id: string): Promise<KnownPost | null> {
    return this.posts.get(id) ?? null;
  }
}

type Served = Record<string, unknown> | { status: number; finalUrl?: string; reason?: RemoteFetchResult extends infer R ? any : never };

function harness(served: Record<string, Served>, options: { screen?: (p: VerifiedOriginPost) => string | null; limits?: any; finalUrls?: Record<string, string> } = {}) {
  const requests: string[] = [];
  const events: ConversationBackfillEvent[] = [];
  const published: Array<{ id: string; route: string; counts: unknown }> = [];
  const claims = new MemoryClaims();
  const fetch = async ({ url }: RemoteFetchRequest): Promise<RemoteFetchResult> => {
    requests.push(url);
    const doc = served[url];
    if (!doc) return { ok: false, status: 404, reason: "remote-status" };
    if ("status" in doc && typeof doc.status === "number" && !("id" in doc)) {
      return { ok: false, status: doc.status, reason: (doc.reason as any) ?? "remote-status", ...(doc.status === 410 ? {finalUrl: typeof doc.finalUrl === "string" ? doc.finalUrl : url} : {}) };
    }
    return { ok: true, status: 200, contentType: "application/activity+json", body: structuredClone(doc), finalUrl: options.finalUrls?.[url] ?? url, cached: false };
  };
  const service = new ConversationBackfillService({
    fetch,
    claims,
    isLocalUrl: (url) => new URL(url).hostname === "local.example",
    limits: { fetchConcurrency: 1, ...options.limits },
    onEvent: (event) => events.push(event),
  });
  const sink: ConversationBackfillSink = {
    screen: async (p) => options.screen?.(p) ?? null,
    publish: async (p, route) => {
      published.push({ id: p.objectId, route, counts: p.counts });
    },
  };
  return { service, sink, requests, published, claims, events };
}

describe("verifyOriginPost", () => {
  it("accepts a public post served by its origin", () => {
    const result = verifyOriginPost("https://a.example/1", post("https://a.example/1", "https://a.example/u/alice"));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.post.visibility).toBe("public");
  });

  it("accepts unlisted (as:Public only in cc)", () => {
    const result = verifyOriginPost("https://a.example/1", post("https://a.example/1", "https://a.example/u/a", { to: [], cc: [PUBLIC] }));
    expect(result.ok && result.post.visibility).toBe("unlisted");
  });

  it("refuses id mismatch, cross-origin authors, private posts and non-posts", () => {
    expect(verifyOriginPost("https://a.example/1", post("https://a.example/2", "https://a.example/u/a"))).toEqual({ ok: false, reason: "id-mismatch" });
    expect(verifyOriginPost("https://a.example/1", post("https://a.example/1", "https://b.example/u/b"))).toEqual({ ok: false, reason: "cross-origin-author" });
    expect(verifyOriginPost("https://a.example/1", post("https://a.example/1", "https://a.example/u/a", { to: ["https://a.example/u/a/followers"] }))).toEqual({ ok: false, reason: "not-public" });
    expect(verifyOriginPost("https://a.example/1", { id: "https://a.example/1", type: "Person" })).toEqual({ ok: false, reason: "unsupported-type" });
    expect(verifyOriginPost("http://a.example/1", post("http://a.example/1", "http://a.example/u/a"))).toEqual({ ok: false, reason: "id-mismatch" });
  });
});

describe("ConversationBackfillService", () => {
  const ROOT = "https://root.example/notes/1";
  const MID = "https://mid.example/notes/2";
  const CONTEXT = "https://root.example/contexts/1";


  it("continues a public origin page chain without skipping page members", async () => {
    const members = Array.from({length: 5}, (_, i) => ROOT + "/member/" + i);
    const pages = [1,2,3].map(i => CONTEXT + "/" + i);
    const served: Record<string, Served> = {
      [ROOT]: post(ROOT, "https://root.example/u/root", {context: CONTEXT}),
      [CONTEXT]: {id: CONTEXT,type:"OrderedCollection",first:pages[0]},
      [pages[0]!]: {id:pages[0],type:"OrderedCollectionPage",partOf:CONTEXT,orderedItems:[ROOT,members[0]],next:pages[1]},
      [pages[1]!]: {id:pages[1],type:"OrderedCollectionPage",partOf:CONTEXT,orderedItems:members.slice(1,3),next:pages[2]},
      [pages[2]!]: {id:pages[2],type:"OrderedCollectionPage",partOf:CONTEXT,orderedItems:members.slice(3)},
    };
    members.forEach(id => { served[id] = post(id,"https://root.example/u/m",{inReplyTo:ROOT,context:CONTEXT}); });
    const h = harness(served,{limits:{maxPagesPerCollection:1,maxItems:3}});
    const run = () => h.service.trigger({postId:ROOT,includeNewThreads:true},h.sink);
    const first = await run();
    expect(first).toMatchObject({truncated:true,continuationPending:true});
    expect(h.claims.frontiers.get(ROOT)?.nextPage).toBe(pages[1]);
    h.claims.threads.clear();
    const offset=h.requests.length;
    const second = await run();
    expect(second).toMatchObject({truncated:true,continuationPending:true});
    expect(h.requests.slice(offset)).toContain(pages[1]);
    expect(h.claims.frontiers.get(ROOT)?.nextPage).toBe(pages[2]);
    h.claims.threads.clear();
    const third=await run();
    expect(third).toMatchObject({truncated:false,incomplete:false});
    expect(h.claims.frontiers.size).toBe(0);
    expect(h.published.map(x=>x.id).sort()).toEqual([ROOT,...members].sort());
  });

  it("does not advance a public frontier after a transient member failure, or trust an altered anchor", async () => {
    const first=CONTEXT+"/1", second=CONTEXT+"/2", third=CONTEXT+"/3";
    const a=ROOT+"/a", b=ROOT+"/b", c=ROOT+"/c", replacement=CONTEXT+"/replacement";
    const actor="https://root.example/u/root";
    const served:Record<string,Served>={
      [ROOT]:post(ROOT,actor,{context:CONTEXT}),
      [CONTEXT]:{id:CONTEXT,type:"OrderedCollection",first},
      [first]:{id:first,type:"OrderedCollectionPage",orderedItems:[a],next:second},
      [second]:{id:second,type:"OrderedCollectionPage",orderedItems:[b],next:third},
      [third]:{id:third,type:"OrderedCollectionPage",orderedItems:[c]},
      [replacement]:{id:replacement,type:"OrderedCollectionPage",orderedItems:[c]},
      [a]:post(a,actor,{inReplyTo:ROOT}), [b]:{status:503}, [c]:post(c,actor,{inReplyTo:ROOT}),
    };
    const h=harness(served,{limits:{maxPagesPerCollection:1}});
    const run=()=>h.service.trigger({postId:ROOT,includeNewThreads:true},h.sink);
    await run();
    expect(h.claims.frontiers.get(ROOT)?.nextPage).toBe(second);
    h.claims.threads.clear();
    expect(await run()).toMatchObject({incomplete:true,continuationPending:true});
    expect(h.claims.frontiers.get(ROOT)?.nextPage).toBe(second);
    expect(h.published.map(x=>x.id)).not.toContain(b);
    served[first]={id:first,type:"OrderedCollectionPage",orderedItems:[a],next:replacement};
    served[b]=post(b,actor,{inReplyTo:ROOT});
    h.claims.threads.clear();
    const offset=h.requests.length;
    await run();
    expect(h.requests.slice(offset)).not.toContain(second);
    expect(h.claims.frontiers.get(ROOT)?.nextPage).toBe(replacement);
    h.claims.threads.clear();
    expect(await run()).toMatchObject({truncated:false,incomplete:false});
    expect(h.published.map(x=>x.id)).toEqual([ROOT,a,c]);
  });


  it("retains a partial first-page checkpoint when the page reaches the item cap", async () => {
    const page=CONTEXT+"/1", actor="https://root.example/u/root";
    const ids=[ROOT+"/a",ROOT+"/b",ROOT+"/c"];
    const served:Record<string,Served>={
      [ROOT]:post(ROOT,actor,{context:CONTEXT}),
      [CONTEXT]:{id:CONTEXT,type:"OrderedCollection",first:page},
      [page]:{id:page,type:"OrderedCollectionPage",orderedItems:ids},
    };
    ids.forEach(id=>{served[id]=post(id,actor,{inReplyTo:ROOT});});
    const h=harness(served,{limits:{maxItems:3}});
    const run=()=>h.service.trigger({postId:ROOT,includeNewThreads:true},h.sink);
    expect(await run()).toMatchObject({truncated:true,continuationPending:true});
    expect(h.claims.frontiers.get(ROOT)).toMatchObject({pendingFirst:true,anchorPage:page,nextPage:page,visited:[]});
    expect(h.published.map(x=>x.id)).toEqual([ROOT,ids[0],ids[1]]);
    h.claims.threads.clear();
    expect(await run()).toMatchObject({truncated:false,incomplete:false});
    expect(h.claims.frontiers.size).toBe(0);
    expect(h.published.map(x=>x.id)).toEqual([ROOT,...ids]);
  });

  it("discards a missing anchor but retains a temporarily unavailable one", async () => {
    const [first,second,third]=[1,2,3].map(i=>CONTEXT+"/"+i);
    const actor="https://root.example/u/root", a=ROOT+"/a", b=ROOT+"/b", c=ROOT+"/c";
    const served:Record<string,Served>={
      [ROOT]:post(ROOT,actor,{context:CONTEXT}),
      [CONTEXT]:{id:CONTEXT,type:"OrderedCollection",first},
      [first!]:{id:first,type:"OrderedCollectionPage",orderedItems:[a],next:second},
      [second!]:{id:second,type:"OrderedCollectionPage",orderedItems:[b],next:third},
      [third!]:{id:third,type:"OrderedCollectionPage",orderedItems:[c]},
      [a]:post(a,actor),[b]:post(b,actor),[c]:post(c,actor),
    };
    const h=harness(served,{limits:{maxPagesPerCollection:1}});
    const run=()=>h.service.trigger({postId:ROOT,includeNewThreads:true},h.sink);
    await run(); h.claims.threads.clear(); await run();
    expect(h.claims.frontiers.get(ROOT)?.nextPage).toBe(third);
    const contextDoc=served[CONTEXT]!;
    served[CONTEXT]={status:503}; h.claims.threads.clear();
    const contextOffset=h.requests.length;
    expect(await run()).toMatchObject({incomplete:true,continuationPending:true});
    expect(h.claims.frontiers.get(ROOT)?.nextPage).toBe(third);
    expect(h.requests.slice(contextOffset)).not.toContain(third);
    served[CONTEXT]=contextDoc;
    served[second!]={status:503}; h.claims.threads.clear();
    expect(await run()).toMatchObject({incomplete:true,continuationPending:true});
    expect(h.claims.frontiers.get(ROOT)?.nextPage).toBe(third);
    served[second!]={status:404}; h.claims.threads.clear();
    const offset=h.requests.length;
    await run();
    expect(h.requests.slice(offset)).not.toContain(third);
    expect(h.claims.frontiers.get(ROOT)?.nextPage).toBe(second);
    h.claims.threads.clear();
    expect(await run()).toMatchObject({truncated:true,incomplete:true});
    expect(h.claims.frontiers.size).toBe(0);
    expect(h.published.map(x=>x.id)).not.toContain(c);
  });

  it("does not persist a public cursor for an unlisted root", async () => {
    const page=CONTEXT+"/1", next=CONTEXT+"/2", actor="https://root.example/u/root";
    const h=harness({[ROOT]:post(ROOT,actor,{to:[],cc:[PUBLIC],context:CONTEXT}),
      [CONTEXT]:{id:CONTEXT,type:"OrderedCollection",first:page},
      [page]:{id:page,type:"OrderedCollectionPage",orderedItems:[ROOT],next},
      [next]:{id:next,type:"OrderedCollectionPage",orderedItems:[ROOT+"/reply"]}},
      {limits:{maxPagesPerCollection:1}});
    const result=await h.service.trigger({postId:ROOT,includeNewThreads:true},h.sink);
    expect(result?.continuationPending).not.toBe(true);
    expect(h.claims.frontiers.size).toBe(0);
  });


  it("clears a cursor when the fresh root no longer advertises its old context", async () => {
    const page=CONTEXT+"/1", next=CONTEXT+"/2", actor="https://root.example/u/root", a=ROOT+"/a";
    const served:Record<string,Served>={
      [ROOT]:post(ROOT,actor,{context:CONTEXT}),
      [CONTEXT]:{id:CONTEXT,type:"OrderedCollection",first:page},
      [page]:{id:page,type:"OrderedCollectionPage",orderedItems:[a],next},
      [a]:post(a,actor,{inReplyTo:ROOT}),
    };
    const h=harness(served,{limits:{maxPagesPerCollection:1}});
    const run=()=>h.service.trigger({postId:ROOT,includeNewThreads:true},h.sink);
    expect(await run()).toMatchObject({continuationPending:true});
    expect(h.claims.frontiers.get(ROOT)?.nextPage).toBe(next);
    served[ROOT]=post(ROOT,actor,{});
    h.claims.threads.clear(); const offset=h.requests.length;
    expect(await run()).toMatchObject({truncated:false,incomplete:false});
    expect(h.requests.slice(offset)).not.toContain(CONTEXT);
    expect(h.requests.slice(offset)).not.toContain(next);
    expect(h.claims.frontiers.size).toBe(0);
  });


  it("preserves legacy discovery for missing first-page identity without persisting a cursor or refetching it", async () => {
    const actor="https://root.example/u/root",page=CONTEXT+"/1",child=ROOT+"/child";
    const h=harness({[ROOT]:post(ROOT,actor,{context:CONTEXT}),
      [CONTEXT]:{id:CONTEXT,type:"OrderedCollection",first:page},
      [page]:{type:"OrderedCollectionPage",orderedItems:[child]},
      [child]:post(child,actor,{inReplyTo:ROOT})});
    const result=await h.service.trigger({postId:ROOT,includeNewThreads:true},h.sink);
    expect(result).toMatchObject({truncated:false,incomplete:false});
    expect(h.published.map(x=>x.id)).toEqual([ROOT,child]);
    expect(h.requests.filter(x=>x===page)).toHaveLength(1);
    expect(h.claims.frontiers.size).toBe(0);
  });

  it("legacy-falls back for a first page over 500 entries and retains the original item budget", async () => {
    const actor="https://root.example/u/root",page=CONTEXT+"/1";
    const ids=Array.from({length:501},(_,i)=>ROOT+"/child/"+i);
    const served:Record<string,Served>={[ROOT]:post(ROOT,actor,{context:CONTEXT}),
      [CONTEXT]:{id:CONTEXT,type:"OrderedCollection",first:page},
      [page]:{id:page,type:"OrderedCollectionPage",orderedItems:ids}};
    for (const id of ids.slice(0,5)) served[id]=post(id,actor,{inReplyTo:ROOT});
    const h=harness(served,{limits:{maxItems:5}});
    const result=await h.service.trigger({postId:ROOT,includeNewThreads:true},h.sink);
    expect(result?.truncated).toBe(true);
    expect(h.published.map(x=>x.id)).toEqual([ROOT,...ids.slice(0,4)]);
    expect(h.requests.filter(x=>x===page)).toHaveLength(1);
    expect(h.claims.frontiers.size).toBe(0);
  });

  it("reads one popular post by itself, without its thread, and once", async () => {
    const { service, sink, published, requests } = harness({ [MID]: post(MID, "https://mid.example/u/mid", { inReplyTo: ROOT, context: CONTEXT }) });
    expect(await service.readPost(MID, sink)).toBe(true);
    expect(published).toMatchObject([{ id: MID, route: "popular" }]);
    expect(await service.readPost(MID, sink)).toBe(false);
    expect(await service.readPost("https://gone.example/1", sink)).toBe(false);
    expect(await service.readPost("https://local.example/1", sink)).toBe(false);
    expect(requests).toEqual([MID, "https://gone.example/1"]);
    expect(await Promise.all([MID, "https://gone.example/1", "https://new.example/1"].map((id) => service.passedOn(id)))).toEqual([true, false, false]);
  });

  it("does not count a refused post as passed on", async () => {
    const { service, sink } = harness({ [MID]: post(MID, "https://mid.example/u/mid", {}) }, { screen: () => "subject-policy" });
    expect(await service.readPost(MID, sink)).toBe(false);
    expect(await service.passedOn(MID)).toBe(false);
  });

  it("walks the ancestors, then reads the context collection, each post from its own server", async () => {
    const delivered = post("https://leaf.example/notes/3", "https://leaf.example/u/leaf", { inReplyTo: MID });
    const { service, sink, published, requests } = harness({
      [MID]: post(MID, "https://mid.example/u/mid", { inReplyTo: ROOT }),
      [ROOT]: post(ROOT, "https://root.example/u/root", {
        context: CONTEXT,
        likes: { type: "Collection", totalItems: 9 },
      }),
      [CONTEXT]: {
        id: CONTEXT,
        type: "OrderedCollection",
        orderedItems: [
          ROOT,
          MID,
          // The context server inlines someone else's post: only its id is used.
          { id: "https://other.example/notes/4", type: "Note", content: "forged by the listing server" },
        ],
      },
      "https://other.example/notes/4": post("https://other.example/notes/4", "https://other.example/u/o", { inReplyTo: ROOT }),
    });

    const result = await service.trigger({ deliveredPost: delivered }, sink);

    expect(result?.routes).toEqual(["context"]);
    expect(published.map((p) => `${p.route}:${p.id}`)).toEqual([
      `ancestor:${MID}`,
      `ancestor:${ROOT}`,
      "context:https://other.example/notes/4",
    ]);
    // The root's own server states its counts.
    expect(published.find((p) => p.id === ROOT)?.counts).toEqual({ likeCount: 9 });
    expect(requests).toContain("https://other.example/notes/4");
    // The delivered post is not fetched again.
    expect(requests).not.toContain(delivered["id"]);
  });

  it("does not publish a screened post but still follows its replies", async () => {
    const BLOCKED = "https://root.example/notes/blocked";
    const ANSWER = "https://c.example/notes/answer";
    const { service, sink, published } = harness(
      {
        [ROOT]: post(ROOT, "https://root.example/u/root", {
          replies: { id: `${ROOT}/replies`, type: "Collection", first: { type: "CollectionPage", items: [BLOCKED] } },
        }),
        [BLOCKED]: post(BLOCKED, "https://root.example/u/troll", { inReplyTo: ROOT, replies: `${BLOCKED}/replies` }),
        [`${BLOCKED}/replies`]: { id: `${BLOCKED}/replies`, type: "Collection", items: [ANSWER] },
        [ANSWER]: post(ANSWER, "https://c.example/u/c", { inReplyTo: BLOCKED }),
      },
      { screen: (p) => (p.authorUri === "https://root.example/u/troll" ? "subject-policy" : null) },
    );

    const result = await service.trigger({ postId: ROOT, includeNewThreads: true }, sink);

    expect(result?.routes).toEqual(["replies"]);
    expect(result?.screened).toBe(1);
    expect(published.map((p) => p.id)).toEqual([ROOT, ANSWER]);
  });

  it("skips a blocked server and keeps the rest of the context", async () => {
    const { service, sink, published, requests } = harness({
      [ROOT]: post(ROOT, "https://root.example/u/root", { context: CONTEXT }),
      [CONTEXT]: { id: CONTEXT, type: "OrderedCollection", orderedItems: ["https://blocked.example/notes/1", "https://ok.example/notes/2"] },
      "https://blocked.example/notes/1": { status: 403, reason: "domain-blocked" },
      "https://ok.example/notes/2": post("https://ok.example/notes/2", "https://ok.example/u/ok", { inReplyTo: ROOT }),
    });

    await service.trigger({ postId: ROOT, includeNewThreads: true }, sink);

    expect(published.map((p) => p.id)).toEqual([ROOT, "https://ok.example/notes/2"]);
    expect(requests).toContain("https://ok.example/notes/2");
  });

  it("falls back to replies when the context can't be read, and follows next pages", async () => {
    const { service, sink, published } = harness({
      [ROOT]: post(ROOT, "https://root.example/u/root", { context: CONTEXT, replies: `${ROOT}/replies` }),
      [`${ROOT}/replies`]: { id: `${ROOT}/replies`, type: "OrderedCollection", first: `${ROOT}/replies?page=1` },
      [`${ROOT}/replies?page=1`]: { type: "OrderedCollectionPage", orderedItems: ["https://x.example/1"], next: `${ROOT}/replies?page=2` },
      [`${ROOT}/replies?page=2`]: { type: "OrderedCollectionPage", orderedItems: ["https://y.example/2"] },
      "https://x.example/1": post("https://x.example/1", "https://x.example/u/x", { inReplyTo: ROOT }),
      "https://y.example/2": post("https://y.example/2", "https://y.example/u/y", { inReplyTo: ROOT }),
    });

    const result = await service.trigger({ postId: ROOT, includeNewThreads: true }, sink);

    expect(result?.routes).toEqual(["replies"]);
    expect(published.map((p) => p.id)).toEqual([ROOT, "https://x.example/1", "https://y.example/2"]);
  });

  it("reads the posts an activity history carries (FEP-171b Add of a Create)", async () => {
    const HISTORY = "https://root.example/contexts/1/history";
    const { service, sink, published } = harness({
      [ROOT]: post(ROOT, "https://root.example/u/root", { context: CONTEXT, contextHistory: HISTORY }),
      [CONTEXT]: { id: CONTEXT, type: "Group" },
      [HISTORY]: {
        id: HISTORY,
        type: "OrderedCollection",
        orderedItems: [
          { type: "Add", object: { type: "Create", object: { id: "https://z.example/3", type: "Note" } } },
          { type: "Add", object: { type: "Like", object: ROOT } },
          "https://w.example/activities/9",
        ],
      },
      "https://w.example/activities/9": { id: "https://w.example/activities/9", type: "Create", object: "https://w.example/4" },
      "https://z.example/3": post("https://z.example/3", "https://z.example/u/z", { inReplyTo: ROOT }),
      "https://w.example/4": post("https://w.example/4", "https://w.example/u/w", { inReplyTo: ROOT }),
    });

    const result = await service.trigger({ postId: ROOT, includeNewThreads: true }, sink);

    expect(result?.routes).toEqual(["history"]);
    expect(published.map((p) => p.id).sort()).toEqual([ROOT, "https://w.example/4", "https://z.example/3"].sort());
  });

  it("crawls a thread once per cooldown and does not fetch known posts again", async () => {
    const served = {
      [ROOT]: post(ROOT, "https://root.example/u/root", { context: CONTEXT }),
      [CONTEXT]: { id: CONTEXT, type: "OrderedCollection", orderedItems: ["https://x.example/1"] },
      "https://x.example/1": post("https://x.example/1", "https://x.example/u/x", { inReplyTo: ROOT }),
    };
    const { service, sink, requests, claims } = harness(served);

    await service.trigger({ postId: ROOT, includeNewThreads: true }, sink);
    const first = requests.length;
    expect(await service.trigger({ postId: ROOT, includeNewThreads: true }, sink)).toMatchObject({ published: 0, skippedCooldown: true, cooldownRetrySeconds: 900 });
    // Second trigger: the root is known (no request) and the thread is in cooldown.
    expect(requests.length).toBe(first);

    // After the cooldown the thread is read again, but known posts are not refetched.
    claims.threads.clear();
    await service.trigger({ postId: ROOT, includeNewThreads: true }, sink);
    const third = requests.slice(first);
    expect(third).toContain(CONTEXT);
    expect(third).not.toContain("https://x.example/1");
  });

  it("walks past an ancestor fetched recently without a request", async () => {
    const { service, sink, requests } = harness({
      [MID]: post(MID, "https://mid.example/u/mid", { inReplyTo: ROOT }),
      [ROOT]: post(ROOT, "https://root.example/u/root"),
    });
    await service.trigger({ deliveredPost: post("https://leaf.example/1", "https://leaf.example/u/l", { inReplyTo: MID }) }, sink);
    const before = requests.filter((url) => url === MID).length;
    await service.trigger({ deliveredPost: post("https://leaf.example/2", "https://leaf.example/u/l", { inReplyTo: MID }) }, sink);
    expect(requests.filter((url) => url === MID).length).toBe(before);
  });

  it("stops at a local ancestor and never fetches local URLs", async () => {
    const LOCAL = "https://local.example/notes/1";
    const { service, sink, requests } = harness({});
    await service.trigger({ deliveredPost: post("https://leaf.example/1", "https://leaf.example/u/l", { inReplyTo: LOCAL }) }, sink);
    expect(requests).toEqual([]);
  });

  it("stops at the request budget and reports truncation", async () => {
    const items = Array.from({ length: 20 }, (_, i) => `https://x.example/${i}`);
    const served: Record<string, Served> = {
      [ROOT]: post(ROOT, "https://root.example/u/root", { context: CONTEXT }),
      [CONTEXT]: { id: CONTEXT, type: "OrderedCollection", orderedItems: items },
    };
    for (const id of items) served[id] = post(id, "https://x.example/u/x", { inReplyTo: ROOT });
    const { service, sink, requests, events } = harness(served, { limits: { maxRequests: 5 } });

    const result = await service.trigger({ postId: ROOT, includeNewThreads: true }, sink);

    expect(requests.length).toBe(5);
    expect(result?.truncated).toBe(true);
    expect(events.filter((event) => event.kind === "pass")).toEqual([{ kind: "pass", outcome: "truncated" }]);
  });

  it("stops on an inReplyTo loop", async () => {
    const A = "https://a.example/1";
    const B = "https://b.example/2";
    const { service, sink, requests } = harness({
      [A]: post(A, "https://a.example/u/a", { inReplyTo: B }),
      [B]: post(B, "https://b.example/u/b", { inReplyTo: A }),
    });
    await service.trigger({ postId: A, includeNewThreads: true }, sink);
    expect(requests.filter((url) => url === A).length).toBe(1);
  });

  it("does not crawl when a new first post arrives (nothing to backfill yet)", async () => {
    const { service, sink, requests } = harness({});
    expect(await service.trigger({ deliveredPost: post(ROOT, "https://root.example/u/root", { context: CONTEXT }) }, sink)).toBeNull();
    expect(requests).toEqual([]);
  });

  it("does not publish the first post again when it hasn't changed, and does when its counts move", async () => {
    const served: Record<string, Served> = {
      [ROOT]: post(ROOT, "https://root.example/u/root", { context: CONTEXT, likes: { totalItems: 1 } }),
      [CONTEXT]: { id: CONTEXT, type: "OrderedCollection", orderedItems: [] },
    };
    const { service, sink, published, claims } = harness(served);
    await service.trigger({ postId: ROOT, includeNewThreads: true }, sink);
    expect(published.filter((p) => p.id === ROOT)).toHaveLength(1);

    claims.threads.clear();
    await service.trigger({ deliveredPost: post("https://leaf.example/1", "https://leaf.example/u/l", { inReplyTo: ROOT }) }, sink);
    expect(published.filter((p) => p.id === ROOT)).toHaveLength(1);

    claims.threads.clear();
    served[ROOT] = post(ROOT, "https://root.example/u/root", { context: CONTEXT, likes: { totalItems: 2 } });
    await service.trigger({ deliveredPost: post("https://leaf.example/2", "https://leaf.example/u/l", { inReplyTo: ROOT }) }, sink);
    expect(published.filter((p) => p.id === ROOT).map((p) => p.counts)).toEqual([{ likeCount: 1 }, { likeCount: 2 }]);
  });

  it("gives a post back when publishing it fails, so a later pass retries it", async () => {
    const { service, claims } = harness({
      [ROOT]: post(ROOT, "https://root.example/u/root", { context: CONTEXT }),
      [CONTEXT]: { id: CONTEXT, type: "OrderedCollection", orderedItems: ["https://x.example/1"] },
      "https://x.example/1": post("https://x.example/1", "https://x.example/u/x", { inReplyTo: ROOT }),
    });
    const failing: ConversationBackfillSink = {
      screen: async () => null,
      publish: async (p) => {
        if (p.objectId === "https://x.example/1") throw new Error("broker down");
      },
    };
    await service.trigger({ postId: ROOT, includeNewThreads: true }, failing);
    expect(claims.posts.has("https://x.example/1")).toBe(false);
    expect(claims.posts.has(ROOT)).toBe(true);
  });

  it("limits how many passes posts from one server can start", async () => {
    const { service, sink } = harness({}, { limits: { maxPassesPerSourceHostPerMinute: 2 } });
    const results = [];
    for (let i = 0; i < 3; i++) {
      results.push(await service.trigger({ deliveredPost: post(`https://busy.example/${i}`, "https://busy.example/u/b", { inReplyTo: `https://other.example/${i}` }) }, sink));
    }
    expect(results[2]).toBeNull();
    // Another server is not held back.
    expect(await service.trigger({ deliveredPost: post("https://calm.example/1", "https://calm.example/u/c", { inReplyTo: "https://other.example/x" }) }, sink)).not.toBeNull();
  });

  it("reads the replies when the context lists only the first post", async () => {
    const REPLY = "https://other.example/notes/9";
    const { service, sink, published } = harness({
      [ROOT]: post(ROOT, "https://root.example/u/root", { context: CONTEXT, replies: `${ROOT}/replies` }),
      [CONTEXT]: { id: CONTEXT, type: "OrderedCollection", orderedItems: [ROOT] },
      [`${ROOT}/replies`]: { id: `${ROOT}/replies`, type: "Collection", items: [REPLY] },
      [REPLY]: post(REPLY, "https://other.example/u/o", { inReplyTo: ROOT }),
    });
    expect((await service.trigger({ postId: ROOT, includeNewThreads: true }, sink))?.routes).toEqual(["context", "replies"]);
    expect(published.map((p) => p.id)).toEqual([ROOT, REPLY]);
  });

  it("does not promote a pending or negative ancestor into a verified root", async () => {
    const delivered = post(MID, "https://mid.example/u/mid", { inReplyTo: ROOT });
    const active = harness({});
    active.claims.leases.set(ROOT, "another-worker");
    const pending = await active.service.trigger({ deliveredPost: delivered }, active.sink);
    expect(pending).toMatchObject({ threadKey: MID, incomplete: true });
    expect(active.requests).not.toContain(ROOT);
    expect(active.claims.leases.get(ROOT)).toBe("another-worker");
    const negative = harness({ [ROOT]: { status: 404 } });
    expect(await negative.service.readPost(ROOT, negative.sink)).toBe(false);
    expect(negative.claims.posts.get(ROOT)).toEqual({ negative: true });
    const missing = await negative.service.trigger({ deliveredPost: delivered }, negative.sink);
    expect(missing?.threadKey).toBe(MID);
    expect(negative.requests.filter(uri => uri === ROOT)).toHaveLength(1);
  });

  it("fences a stale fetched post before publication, without changing a successor claim", async () => {
    const fixture: ReturnType<typeof harness> = harness({ [ROOT]: post(ROOT, "https://root.example/u/root") }, {
      screen: () => { fixture.claims.leases.set(ROOT, "successor"); return null; },
    });
    expect(await fixture.service.trigger({ postId: ROOT, includeNewThreads: true }, fixture.sink)).toBeNull();
    expect(fixture.published).toEqual([]);
    expect(fixture.claims.leases.get(ROOT)).toBe("successor");
    expect(fixture.claims.posts.has(ROOT)).toBe(false);
    expect(fixture.events.filter(event => event.kind === "pass")).toEqual([{ kind: "pass", outcome: "incomplete" }]);
  });

  it("stops admitting members when the active thread lease has been lost", async () => {
    vi.useFakeTimers();
    const claims = new MemoryClaims();
    let answer!: (value: RemoteFetchResult) => void;
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    const requests: string[] = [];
    const published: string[] = [];
    const child = "https://x.example/1";
    const service = new ConversationBackfillService({
      claims, isLocalUrl: () => false,
      fetch: async ({ url }) => {
        requests.push(url);
        began();
        return new Promise<RemoteFetchResult>(resolve => { answer = resolve; });
      },
    });
    const sink: ConversationBackfillSink = { screen: async () => null, publish: async p => { published.push(p.objectId); } };
    const running = service.trigger({ deliveredPost: post(ROOT, "https://root.example/u/root", { context: CONTEXT }), includeNewThreads: true }, sink);
    try {
      await started;
      claims.threadLeases.set(ROOT, "successor");
      await vi.advanceTimersByTimeAsync(40_000);
      answer({ ok: true, status: 200, body: { id: CONTEXT, type: "OrderedCollection", items: [child] }, finalUrl: CONTEXT,
        contentType: "application/activity+json", cached: false });
      const result = await running;
      expect(result?.incomplete).toBe(true);
      expect(result?.truncated).toBe(false);
      expect(requests).toEqual([CONTEXT]);
      expect(published).toEqual([]);
      expect(claims.threadLeases.get(ROOT)).toBe("successor");
      expect(claims.retries).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads each branch under a first post of ours by itself, from its highest post down", async () => {
    const OURS = "https://local.example/notes/1";
    const branch = (host: string) => ({ top: `https://${host}/1`, answer: `https://${host}/2` });
    const [a, b] = [branch("a.example"), branch("b.example")];
    const served = Object.fromEntries([a, b].flatMap(({ top, answer }) => [
      [top, post(top, `${new URL(top).origin}/u`, { inReplyTo: OURS, replies: { id: `${top}/replies`, type: "Collection", items: [answer] } })],
      [answer, post(answer, `${new URL(top).origin}/v`, { inReplyTo: top })],
    ]));
    const { service, sink, published } = harness(served);
    // An answer deep in the branch still brings what its top post's server knows.
    const low = post("https://c.example/3", "https://c.example/u", { inReplyTo: a.top });
    expect((await service.trigger({ deliveredPost: low }, sink))?.threadKey).toBe(OURS);
    await service.trigger({ postId: b.top, includeNewThreads: true }, sink);
    expect(published.map((p) => p.id)).toEqual([a.top, a.answer, b.top, b.answer]);
    expect(service.isLocal(OURS)).toBe(true);
  });

  it.each([["ours", "https://local.example/notes/1"], ["on another server", ROOT]])(
    "reads the answers under every post on the way up, when the first post is %s",
    async (_where, first) => {
      const [middle, deep, sibling, under] = ["https://a.example/1", "https://b.example/2", "https://a.example/3", "https://b.example/4"] as const;
      const replies = (id: string, items: string[]) => ({ replies: { id: `${id}/replies`, type: "Collection", items } });
      const { service, sink, published } = harness({
        [ROOT]: post(ROOT, "https://root.example/u", replies(ROOT, [middle])),
        [middle]: post(middle, "https://a.example/u", { inReplyTo: first, ...replies(middle, [deep, sibling]) }),
        [sibling]: post(sibling, "https://a.example/v", { inReplyTo: middle }),
        [under]: post(under, "https://b.example/v", { inReplyTo: deep }),
      });
      await service.trigger({ deliveredPost: post(deep, "https://b.example/u", { inReplyTo: middle, ...replies(deep, [under]) }) }, sink);
      const ids = published.map((p) => p.id);
      expect(ids).toContain(sibling);
      expect(ids).toContain(under);
      expect(new Set(ids).size).toBe(ids.length);
    },
  );

  it("lets a thread be read again soon when a server it needed didn't answer", async () => {
    const root = post(ROOT, "https://root.example/u/root", { replies: `${ROOT}/replies` });
    const down = harness({ [ROOT]: root, [`${ROOT}/replies`]: { status: 503 } });
    const result = await down.service.trigger({ postId: ROOT, includeNewThreads: true }, down.sink);
    expect(result?.incomplete).toBe(true);
    expect(down.events.filter((event) => event.kind === "pass")).toEqual([{ kind: "pass", outcome: "incomplete" }]);
    expect(down.claims.retries).toEqual([ROOT]);
    const missing = harness({ [ROOT]: root });
    await missing.service.trigger({ postId: ROOT, includeNewThreads: true }, missing.sink);
    expect(missing.claims.retries).toEqual([]);
    expect(missing.events.filter((event) => event.kind === "pass")).toEqual([{ kind: "pass", outcome: "done" }]);
  });

  it("reports transient member failures without changing the thread cooldown", async () => {
    const child = "https://x.example/1";
    const fixture = harness({
      [ROOT]: post(ROOT, "https://root.example/u/root", { context: CONTEXT }),
      [CONTEXT]: { id: CONTEXT, type: "OrderedCollection", orderedItems: [child] },
      [child]: { status: 503 },
    });
    const result = await fixture.service.trigger({ postId: ROOT, includeNewThreads: true }, fixture.sink);
    expect(result?.incomplete).toBe(true);
    expect(result?.truncated).toBe(false);
    expect(fixture.events.filter((event) => event.kind === "pass")).toEqual([{ kind: "pass", outcome: "incomplete" }]);
    expect(fixture.claims.retries).toEqual([]);
    expect(fixture.claims.posts.has(child)).toBe(false);
  });

  it("reports an ancestor budget cutoff, rather than a finished pass", async () => {
    const fixture = harness({
      [MID]: post(MID, "https://mid.example/u/mid", { inReplyTo: ROOT }),
      [ROOT]: post(ROOT, "https://root.example/u/root", { inReplyTo: "https://earlier.example/1" }),
    }, { limits: { maxAncestors: 1 } });
    const result = await fixture.service.trigger({ postId: MID, includeNewThreads: true }, fixture.sink);
    expect(result?.truncated).toBe(true);
    expect(fixture.events.filter((event) => event.kind === "pass")).toEqual([{ kind: "pass", outcome: "truncated" }]);
  });

  it("marks an unfinished collection page chain as truncated", async () => {
    const page = CONTEXT + "/1";
    const next = CONTEXT + "/2";
    const child = "https://x.example/1";
    const fixture = harness({
      [ROOT]: post(ROOT, "https://root.example/u/root", { context: CONTEXT }),
      [CONTEXT]: { id: CONTEXT, type: "OrderedCollection", first: page },
      [page]: { id: page, type: "OrderedCollectionPage", orderedItems: [child, child], next },
      [next]: { id: next, type: "OrderedCollectionPage", orderedItems: [MID] },
      [child]: post(child, "https://x.example/u/x", { inReplyTo: ROOT }),
    }, { limits: { maxPagesPerCollection: 1 } });
    const result = await fixture.service.trigger({ postId: ROOT, includeNewThreads: true }, fixture.sink);
    expect(result?.truncated).toBe(true);
    expect(fixture.events.filter((event) => event.kind === "pass")).toEqual([{ kind: "pass", outcome: "truncated" }]);
    expect(fixture.requests).toEqual([ROOT, CONTEXT, page, child]);
  });

  it("reports a failed member publication while preserving successful siblings", async () => {
    const failed = "https://x.example/1";
    const sibling = "https://x.example/2";
    const fixture = harness({
      [ROOT]: post(ROOT, "https://root.example/u/root", { context: CONTEXT }),
      [CONTEXT]: { id: CONTEXT, type: "OrderedCollection", orderedItems: [failed, sibling] },
      [failed]: post(failed, "https://x.example/u/x", { inReplyTo: ROOT }),
      [sibling]: post(sibling, "https://x.example/u/x", { inReplyTo: ROOT }),
    });
    const result = await fixture.service.trigger({ postId: ROOT, includeNewThreads: true }, {
      ...fixture.sink,
      publish: async (p, route, key) => {
        if (p.objectId === failed) throw new Error("temporary sink failure");
        await fixture.sink.publish(p, route, key);
      },
    });
    expect(result?.incomplete).toBe(true);
    expect(fixture.events.filter((event) => event.kind === "pass")).toEqual([{ kind: "pass", outcome: "incomplete" }]);
    expect(fixture.published.map((p) => p.id)).toEqual([ROOT, sibling]);
    expect(fixture.claims.posts.has(failed)).toBe(false);
    expect(fixture.claims.retries).toEqual([]);
  });

  it("reports a transient seed fetch as incomplete, not no-thread", async () => {
    const fixture = harness({ [ROOT]: { status: 503 } });
    let deferred = 0;
    expect(await fixture.service.trigger({ postId: ROOT, includeNewThreads: true, onBusy: () => { deferred++; } }, fixture.sink)).toBeNull();
    expect(deferred).toBe(1);
    expect(fixture.events.filter((event) => event.kind === "pass")).toEqual([{ kind: "pass", outcome: "incomplete" }]);
  });

  it("says which posts their own servers call deleted, and not those it merely can't find", async () => {
    const [gone, tomb, lost] = ["https://a.example/1", "https://a.example/2", "https://a.example/3"];
    const { service, sink } = harness({ [gone!]: { status: 410 }, [tomb!]: { id: tomb, type: "Tombstone" } });
    const told: string[] = [];
    for (const id of [gone, tomb, lost]) await service.readPost(id!, { ...sink, gone: async (uri) => { told.push(uri); } });
    expect(told).toEqual([gone, tomb]);
  });

  it("requires a same-origin withdrawal and retries when a removal sink rejects", async () => {
    const id="https://root.example/notes/gone", foreign="https://foreign.example/gone";
    const served: Record<string, Served> = {[id]: {status:410,finalUrl:foreign}};
    const h=harness(served);
    const told:string[]=[];
    const sink = {...h.sink,gone:async (uri:string)=>{told.push(uri); if(told.length===1)throw Error("receipt unavailable");}};
    expect(await h.service.readPost(id,sink)).toBe(false);
    expect(told).toEqual([]);
    expect(h.claims.posts.has(id)).toBe(false);
    served[id]={status:410,finalUrl:id};
    expect(await h.service.readPost(id,sink)).toBe(false);
    expect(told).toEqual([id]);
    expect(h.claims.posts.has(id)).toBe(false);
    expect(await h.service.readPost(id,sink)).toBe(false);
    expect(told).toEqual([id,id]);
    expect(h.claims.posts.get(id)).toEqual({negative:true});
  });

  it("refuses a Tombstone or successful post served by a foreign final origin", async () => {
    const gone=ROOT+"/deleted", live=ROOT+"/live", foreign="https://foreign.example/response";
    const h=harness({[gone]:{id:gone,type:"Tombstone"},[live]:post(live,"https://root.example/u/root")},
      {finalUrls:{[gone]:foreign,[live]:foreign}});
    const told:string[]=[];
    const sink={...h.sink,gone:async(id:string)=>{told.push(id);}};
    expect(await h.service.readPost(gone,sink)).toBe(false);
    expect(await h.service.readPost(live,sink)).toBe(false);
    expect(told).toEqual([]);
    expect(h.published).toEqual([]);
    expect(h.claims.posts.size).toBe(0);
  });

  it("tells who asked when no pass could start", async () => {
    const { service, sink } = harness({}, { limits: { maxConcurrentPasses: 0 } });
    let busy = 0;
    await service.trigger({ postId: ROOT, onBusy: () => { busy++; } }, sink);
    expect(busy).toBe(1);
  });

  it("skips extra passes beyond the concurrency limit", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const service = new ConversationBackfillService({
      fetch: async () => { await gate; return { ok: false, status: 404, reason: "remote-status" }; },
      claims: new MemoryClaims(),
      isLocalUrl: () => false,
      limits: { maxConcurrentPasses: 1 },
    });
    const sink: ConversationBackfillSink = { screen: async () => null, publish: async () => undefined };
    const first = service.trigger({ postId: "https://a.example/1" }, sink);
    expect(await service.trigger({ postId: "https://b.example/2" }, sink)).toBeNull();
    release();
    await first;
  });
});
