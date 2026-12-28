import { describe, expect, it, vi } from "vitest";
import { sanitizeJsonObject } from "../../utils/safe-json.js";
import {
  AppViewThreadIndex,
  AtThreadBackfill,
  ConstellationThreadIndex,
  parseAtUri,
  replyRefsOf,
  type AtRecordFetchResult,
  type AtThreadBackfillClaims,
  type AtThreadIndex,
  type AtThreadPost,
} from "../ingress/AtThreadBackfill.js";

const ALICE = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const BOB = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const CAROL = "did:plc:cccccccccccccccccccccccc";
const DAN = "did:plc:dddddddddddddddddddddddd";
const uri = (did: string, rkey: string) => `at://${did}/app.bsky.feed.post/${rkey}`;
const ROOT = uri(ALICE, "3jzfcijpj2z2a");
const PARENT = uri(BOB, "3jzfcijpj2z2b");

function reply(parent = PARENT, root = ROOT) {
  return {
    $type: "app.bsky.feed.post",
    text: "a reply",
    createdAt: "2026-12-05T12:00:00Z",
    reply: { parent: { uri: parent, cid: "bafyparent" }, root: { uri: root, cid: "bafyroot" } },
  };
}

class MemoryClaims implements AtThreadBackfillClaims {
  threads = new Set<string>();
  retries: string[] = [];
  async retryThreadIn(rootUri: string) {
    this.retries.push(rootUri);
  }
  posts = new Map<string, string | null>();
  async claimThread(rootUri: string) {
    if (this.threads.has(rootUri)) return false;
    this.threads.add(rootUri);
    return true;
  }
  async claimPost(postUri: string) {
    if (this.posts.has(postUri)) return { claimed: false, remembered: this.posts.get(postUri) ?? null };
    this.posts.set(postUri, null);
    return { claimed: true, remembered: null };
  }
  async rememberPost(postUri: string, value: string) {
    this.posts.set(postUri, value);
  }
  async releasePost(postUri: string) {
    this.posts.delete(postUri);
  }
  async rememberedPost(postUri: string) {
    return this.posts.get(postUri) ?? null;
  }
}

const postCalls = (fetchRecord: ReturnType<typeof vi.fn>) =>
  fetchRecord.mock.calls.filter((call) => call[1] === "app.bsky.feed.post");

function harness(opts: { index?: AtThreadIndex; records?: Record<string, AtRecordFetchResult>; local?: string[] } = {}) {
  const published: Array<{ post: AtThreadPost; route: string }> = [];
  const fetchRecord = vi.fn(async (did: string, collection: string, rkey: string): Promise<AtRecordFetchResult> => {
    const key = `at://${did}/${collection}/${rkey}`;
    if (collection === "app.bsky.feed.threadgate") return opts.records?.[key] ?? { status: "absent", rev: "3jzfcijpj2z3c" };
    return opts.records?.[key] ?? { status: "found", rev: "3jzfcijpj2z3c", cid: `bafy-${rkey}`, record: { text: key } };
  });
  const claims = new MemoryClaims();
  const backfill = new AtThreadBackfill({
    fetchRecord,
    ...(opts.index ? { index: opts.index } : {}),
    claims,
    publish: async (post, route) => {
      published.push({ post, route });
    },
    isLocalDid: async (did) => (opts.local ?? []).includes(did),
    limits: { fetchConcurrency: 1 },
  });
  return { backfill, published, fetchRecord, claims };
}

describe("AtThreadBackfill helpers", () => {
  it("parses at-uris and reply refs", () => {
    expect(parseAtUri(ROOT)).toEqual({ did: ALICE, collection: "app.bsky.feed.post", rkey: "3jzfcijpj2z2a" });
    expect(parseAtUri("at://did:plc:short/app.bsky.feed.post/x")).toBeNull();
    expect(parseAtUri("https://bsky.app/profile/x")).toBeNull();
    expect(replyRefsOf(reply())).toEqual({ parent: PARENT, root: ROOT });
    expect(replyRefsOf({ text: "no reply" })).toBeNull();
    expect(replyRefsOf({ reply: { parent: { uri: "nope" }, root: { uri: ROOT } } })).toBeNull();
  });
});

describe("AtThreadBackfill", () => {
  it("reads one popular post by itself, once, and never a local account's", async () => {
    const { backfill, published, fetchRecord } = harness({ local: [BOB] });
    expect(await backfill.readPost(ROOT)).toBe(true);
    expect(published.map((entry) => [entry.post.uri, entry.route])).toEqual([[ROOT, "popular"]]);
    expect(await backfill.readPost(ROOT)).toBe(false);
    expect(await backfill.readPost(PARENT)).toBe(false);
    expect([await backfill.passedOn(ROOT), await backfill.passedOn(PARENT)]).toEqual([true, false]);
    expect(await backfill.readPost("https://a.example/1")).toBe(false);
    expect(postCalls(fetchRecord)).toHaveLength(1);
  });

  it("brings in the parent, the first post and the rest of the thread from their authors' repos", async () => {
    const other = uri(CAROL, "3jzfcijpj2z2c");
    const index: AtThreadIndex = {
      listThread: vi.fn(async () => ({
        posts: [ROOT, PARENT, other],
        counts: new Map([[ROOT, { likeCount: 12, replyCount: 3 }], [other, { likeCount: 1 }]]),
        hidden: new Set<string>(),
      })),
    };
    const { backfill, published, fetchRecord } = harness({ index });

    expect(await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2d", record: reply() })).toBe(3);

    expect(published.map((p) => `${p.route}:${p.post.uri}`)).toEqual([`parent:${PARENT}`, `root:${ROOT}`, `thread:${other}`]);
    expect(published.find((p) => p.post.uri === ROOT)?.post.counts).toEqual({ likeCount: 12, replyCount: 3 });
    // Every post read from its own author's repo.
    expect(postCalls(fetchRecord).map((call) => call[0])).toEqual([BOB, ALICE, CAROL]);
  });

  it("leaves out replies the first post's author hid, deleted posts and local accounts' posts", async () => {
    const hidden = uri(CAROL, "3jzfcijpj2z2c");
    const deleted = uri(DAN, "3jzfcijpj2z2e");
    const local = uri("did:plc:llllllllllllllllllllllll", "3jzfcijpj2z2f");
    // The index (Constellation, say) knows nothing about hidden replies: the
    // first post's author's threadgate, read from their repo, does.
    const index: AtThreadIndex = {
      listThread: async () => ({ posts: [ROOT, hidden, deleted, local], counts: new Map(), hidden: new Set<string>() }),
    };
    const { backfill, published } = harness({
      index,
      records: {
        [deleted]: { status: "absent", rev: "3jzfcijpj2z3c" },
        [`at://${ALICE}/app.bsky.feed.threadgate/3jzfcijpj2z2a`]: { status: "found", rev: "r", cid: "bafygate", record: { hiddenReplies: [hidden] } },
      },
      local: ["did:plc:llllllllllllllllllllllll"],
    });

    await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2d", record: reply() });

    expect(published.map((p) => p.post.uri)).toEqual([PARENT, ROOT]);
  });

  it("keeps going when one author's PDS is blocked or unreachable", async () => {
    const reachable = uri(CAROL, "3jzfcijpj2z2c");
    const index: AtThreadIndex = { listThread: async () => ({ posts: [ROOT, reachable], counts: new Map(), hidden: new Set() }) };
    const { backfill, published, claims } = harness({
      index,
      records: { [PARENT]: { status: "failed", reason: "PDS host blocked" } },
    });

    await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2d", record: reply() });

    expect(published.map((p) => p.post.uri)).toEqual([ROOT, reachable]);
    // A failed read gives its claim back so a later pass may retry.
    expect(claims.posts.has(PARENT)).toBe(false);
  });

  it("lists a thread once per cooldown, but always reads the first post again for counts", async () => {
    const listThread = vi.fn(async () => ({ posts: [ROOT], counts: new Map([[ROOT, { likeCount: 5 }]]), hidden: new Set<string>() }));
    const { backfill, fetchRecord, claims } = harness({ index: { listThread } });

    await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2d", record: reply() });
    await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2e", record: reply() });
    expect(listThread).toHaveBeenCalledTimes(1);
    expect(postCalls(fetchRecord).filter((call) => call[0] === ALICE)).toHaveLength(1);

    claims.threads.clear();
    await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2f", record: reply() });
    expect(listThread).toHaveBeenCalledTimes(2);
    expect(postCalls(fetchRecord).filter((call) => call[0] === ALICE)).toHaveLength(2);
    expect(postCalls(fetchRecord).filter((call) => call[0] === BOB)).toHaveLength(1);
  });

  it("publishes the first post again only when its record or counts moved", async () => {
    let likes = 5;
    const listThread = vi.fn(async () => ({ posts: [ROOT], counts: new Map([[ROOT, { likeCount: likes }]]), hidden: new Set<string>() }));
    const { backfill, published, claims } = harness({ index: { listThread } });
    await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2d", record: reply() });
    claims.threads.clear();
    await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2e", record: reply() });
    expect(published.filter((p) => p.post.uri === ROOT)).toHaveLength(1);
    likes = 6;
    claims.threads.clear();
    await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2f", record: reply() });
    expect(published.filter((p) => p.post.uri === ROOT).map((p) => p.post.counts)).toEqual([{ likeCount: 5 }, { likeCount: 6 }]);
  });

  it("a failed re-read of the first post does not drop the claim another pass holds", async () => {
    const listThread = vi.fn(async () => ({ posts: [ROOT], counts: new Map(), hidden: new Set<string>() }));
    const { backfill, claims } = harness({ index: { listThread }, records: { [ROOT]: { status: "failed", reason: "timeout" } } });
    claims.posts.set(ROOT, "held-by-another-pass");
    await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2d", record: reply() });
    expect(claims.posts.get(ROOT)).toBe("held-by-another-pass");
  });

  it("keeps going when publishing one post fails", async () => {
    const other = uri(CAROL, "3jzfcijpj2z2c");
    const index: AtThreadIndex = { listThread: async () => ({ posts: [ROOT, other], counts: new Map(), hidden: new Set() }) };
    const published: string[] = [];
    const backfill = new AtThreadBackfill({
      fetchRecord: async (did, collection, rkey) =>
        collection === "app.bsky.feed.post" ? { status: "found", rev: "r", cid: `bafy-${rkey}`, record: {} } : { status: "absent", rev: "r" },
      index,
      claims: new MemoryClaims(),
      publish: async (post) => {
        if (post.uri === PARENT) throw new Error("broker down");
        published.push(post.uri);
      },
    });
    await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2d", record: reply() });
    expect(published).toEqual([ROOT, other]);
  });

  it("a later look at a first post brings in its thread's replies", async () => {
    const root = "at://did:plc:rootaaaaaaaaaaaaaaaaaaaa/app.bsky.feed.post/1";
    const reply = "at://did:plc:replyaaaaaaaaaaaaaaaaaaa/app.bsky.feed.post/2";
    const index: AtThreadIndex = { listThread: vi.fn(async () => ({ posts: [root, reply], counts: new Map(), hidden: new Set<string>() })) };
    const { backfill, published } = harness({ index });
    await backfill.open(root);
    expect(index.listThread).toHaveBeenCalledWith(root, expect.any(Number));
    expect(published.map((p) => [p.post.uri, p.route])).toEqual([[root, "root"], [reply, "thread"]]);
  });

  it("an opened reply brings the posts above it, itself and the answers under it, which a long thread's list leaves out", async () => {
    const [opened, answer] = [uri(CAROL, "3jzfcijpj2z2c"), uri(DAN, "3jzfcijpj2z2d")];
    const listThread = vi.fn(async (of: string) => ({ posts: of === ROOT ? [ROOT, PARENT] : [opened, answer], counts: new Map([[opened, { likeCount: 4 }]]), hidden: new Set<string>() }));
    const { backfill, published, fetchRecord } = harness({ index: { listThread }, records: { [opened]: { status: "found", rev: "3jzfcijpj2z3c", cid: "bafyo", record: reply() } } });
    expect(await backfill.open(opened)).toBe(4);
    expect(listThread.mock.calls.map(([of]) => of)).toEqual([ROOT, opened]);
    expect(published.map((entry) => entry.post.uri)).toEqual([PARENT, ROOT, opened, answer]);
    expect(published[2]!.post.counts).toEqual({ likeCount: 4 });
    // The opened post is read once.
    expect(postCalls(fetchRecord)).toHaveLength(4);
    expect(await backfill.open("at://did:plc:x/app.bsky.feed.like/1")).toBe(0);
  });

  it("keeps a hidden reply out also when its thread was just listed, and the first post's counts when only a branch is", async () => {
    const [hidden, other] = [uri(CAROL, "3jzfcijpj2z2c"), uri(DAN, "3jzfcijpj2z2d")];
    const answer = { status: "found", rev: "3jzfcijpj2z3c", cid: "bafyo", record: reply(ROOT) } as const;
    const gate = { status: "found", rev: "3jzfcijpj2z3c", cid: "bafyg", record: { hiddenReplies: [hidden] } } as const;
    const listThread = vi.fn(async (of: string) => ({ posts: [of], counts: new Map(of === ROOT ? [[ROOT, { likeCount: 50 }]] : []), hidden: new Set<string>() }));
    const { backfill, published } = harness({ index: { listThread }, records: { [hidden]: answer, [other]: answer, [`at://${ALICE}/app.bsky.feed.threadgate/3jzfcijpj2z2a`]: gate } });
    await backfill.open(hidden);
    await backfill.open(hidden);
    await backfill.open(other);
    expect(published.map(({ post }) => [post.uri, post.counts])).toEqual([[ROOT, { likeCount: 50 }], [other, undefined]]);
  });

  it("asks the index for the thread of a reply whose server doesn't answer, and waits when it can't say", async () => {
    const opened = uri(CAROL, "3jzfcijpj2z2c");
    const listThread = vi.fn(async (of: string) => ({ posts: [of], counts: new Map(), hidden: new Set<string>() }));
    const records = { [opened]: { status: "failed", reason: "timeout" } as const };
    const known = harness({ index: { listThread, refsOf: async () => ({ parent: PARENT, root: ROOT }) }, records });
    await known.backfill.open(opened);
    expect(known.published.map(({ post }) => post.uri)).toEqual([PARENT, ROOT]);
    const unknown = harness({ index: { listThread }, records });
    expect(await unknown.backfill.open(opened)).toBeNull();
    expect(unknown.claims.threads.size).toBe(0);
  });

  it("lists a thread again soon when the index didn't answer, and says when every pass is taken", async () => {
    const { backfill, claims } = harness({ index: { listThread: async () => { throw new Error("down"); } } });
    await backfill.open(ROOT);
    expect(claims.retries).toEqual([ROOT]);
    const onBusy = vi.fn();
    const full = new AtThreadBackfill({ fetchRecord: vi.fn(), claims, publish: async () => {}, onBusy, limits: { maxConcurrentPasses: 0 } });
    expect(await full.triggerFromReply({ did: CAROL, rkey: "3jzfcijpj2z2c", record: reply() })).toBeNull();
    expect(onBusy).toHaveBeenCalledWith(uri(CAROL, "3jzfcijpj2z2c"));
    expect(await full.open(ROOT)).toBeNull();
  });

  it("reads a quoted post from its author's repo, one step", async () => {
    const quoted = "at://did:plc:quotedaaaaaaaaaaaaaaaaaa/app.bsky.feed.post/3";
    const { backfill, published } = harness();
    expect(await backfill.fetchQuoted({ embed: { $type: "app.bsky.embed.record", record: { uri: quoted, cid: "x" } } })).toBe(true);
    expect(published.map((p) => p.route)).toEqual(["quote"]);
    expect(await backfill.fetchQuoted({ text: "no quote" })).toBe(false);
  });

  it("does nothing for a post that is not a reply", async () => {
    const { backfill, fetchRecord } = harness();
    expect(await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2d", record: { text: "top level" } })).toBeNull();
    expect(fetchRecord).not.toHaveBeenCalled();
  });
});

describe("thread indexes", () => {
  it("flattens an AppView thread, with counts and hidden replies", async () => {
    const child = uri(CAROL, "3jzfcijpj2z2c");
    const requestJson = vi.fn(async (url: string) => {
      expect(url).toContain("/xrpc/app.bsky.feed.getPostThread?uri=");
      return {
        thread: {
          $type: "app.bsky.feed.defs#threadViewPost",
          post: { uri: ROOT, likeCount: 4, repostCount: 1, replyCount: 2, quoteCount: 0 },
          replies: [
            { $type: "app.bsky.feed.defs#threadViewPost", post: { uri: PARENT, likeCount: 0 }, replies: [
              { $type: "app.bsky.feed.defs#threadViewPost", post: { uri: child } },
            ] },
            { $type: "app.bsky.feed.defs#blockedPost", uri: uri(DAN, "3jzfcijpj2z2e"), blocked: true },
            { $type: "app.bsky.feed.defs#notFoundPost", uri: uri(DAN, "3jzfcijpj2z2f"), notFound: true },
          ],
        },
        threadgate: { record: { hiddenReplies: [child] } },
      };
    });
    const listing = await new AppViewThreadIndex({ requestJson } as any, "https://appview.example").listThread(ROOT, 100);
    expect(listing?.posts).toEqual([ROOT, PARENT, child]);
    expect(listing?.counts.get(ROOT)).toEqual({ likeCount: 4, repostCount: 1, replyCount: 2, quoteCount: 0 });
    expect(listing?.hidden.has(child)).toBe(true);
  });

  it("reads a long chain of answers, within the JSON limits it asks for", async () => {
    let thread: Record<string, unknown> | undefined;
    for (let i = 60; i > 0; i--) thread = { $type: "app.bsky.feed.defs#threadViewPost", post: { uri: uri(BOB, `p${i}`), record: { embed: { external: { thumb: { ref: {} } } } } }, replies: thread ? [thread] : [] };
    const response = async () => new Response(JSON.stringify({ thread }), { headers: { "content-type": "application/json" } });
    const http = { requestJson: async (_url: string, options: { maxDepth?: number; maxNodes?: number }) => sanitizeJsonObject(await (await response()).json(), options) };
    expect((await new AppViewThreadIndex(http as any, "https://appview.example").listThread(ROOT, 100))?.posts).toHaveLength(60);
  });

  it("walks a branch down through Constellation, from parent to answer", async () => {
    const under: Record<string, string> = { [PARENT]: "a", [uri(CAROL, "a")]: "b" };
    const requestJson = vi.fn(async (url: string) => {
      const { searchParams } = new URL(url);
      expect(searchParams.get("path")).toBe(".reply.parent.uri");
      const rkey = under[searchParams.get("target")!];
      return { linking_records: rkey ? [{ did: CAROL, collection: "app.bsky.feed.post", rkey }] : [] };
    });
    const listing = await new ConstellationThreadIndex({ requestJson } as any, "https://constellation.example").listBranch(PARENT, 100);
    expect(listing?.posts).toEqual([PARENT, uri(CAROL, "a"), uri(CAROL, "b")]);
  });

  it("pages through Constellation backlinks to the first post", async () => {
    const pages = [
      { linking_records: [{ did: BOB, collection: "app.bsky.feed.post", rkey: "3jzfcijpj2z2b" }], cursor: "next" },
      { linking_records: [{ did: CAROL, collection: "app.bsky.feed.post", rkey: "3jzfcijpj2z2c" }, { did: "bad", collection: "x", rkey: "y" }] },
    ];
    const requestJson = vi.fn(async (url: string) => {
      expect(url).toContain("path=.reply.root.uri");
      return pages.shift()!;
    });
    const listing = await new ConstellationThreadIndex({ requestJson } as any, "https://constellation.example").listThread(ROOT, 100);
    expect(listing?.posts).toEqual([ROOT, PARENT, uri(CAROL, "3jzfcijpj2z2c")]);
    expect(requestJson).toHaveBeenCalledTimes(2);
  });
});
