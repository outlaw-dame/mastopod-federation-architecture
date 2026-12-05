import { describe, expect, it, vi } from "vitest";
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
  posts = new Set<string>();
  async claimThread(rootUri: string) {
    if (this.threads.has(rootUri)) return false;
    this.threads.add(rootUri);
    return true;
  }
  async claimPost(postUri: string) {
    if (this.posts.has(postUri)) return false;
    this.posts.add(postUri);
    return true;
  }
  async releasePost(postUri: string) {
    this.posts.delete(postUri);
  }
}

function harness(opts: { index?: AtThreadIndex; records?: Record<string, AtRecordFetchResult>; local?: string[] } = {}) {
  const published: Array<{ post: AtThreadPost; route: string }> = [];
  const fetchRecord = vi.fn(async (did: string, collection: string, rkey: string): Promise<AtRecordFetchResult> => {
    const key = `at://${did}/${collection}/${rkey}`;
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
    expect(fetchRecord.mock.calls.map((call) => call[0])).toEqual([BOB, ALICE, CAROL]);
  });

  it("leaves out replies the first post's author hid, deleted posts and local accounts' posts", async () => {
    const hidden = uri(CAROL, "3jzfcijpj2z2c");
    const deleted = uri(DAN, "3jzfcijpj2z2e");
    const local = uri("did:plc:llllllllllllllllllllllll", "3jzfcijpj2z2f");
    const index: AtThreadIndex = {
      listThread: async () => ({ posts: [ROOT, hidden, deleted, local], counts: new Map(), hidden: new Set([hidden]) }),
    };
    const { backfill, published } = harness({
      index,
      records: { [deleted]: { status: "absent", rev: "3jzfcijpj2z3c" } },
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
    expect(fetchRecord.mock.calls.filter((call) => call[0] === ALICE)).toHaveLength(1);

    claims.threads.clear();
    await backfill.triggerFromReply({ did: DAN, rkey: "3jzfcijpj2z2f", record: reply() });
    expect(listThread).toHaveBeenCalledTimes(2);
    expect(fetchRecord.mock.calls.filter((call) => call[0] === ALICE)).toHaveLength(2);
    expect(fetchRecord.mock.calls.filter((call) => call[0] === BOB)).toHaveLength(1);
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
