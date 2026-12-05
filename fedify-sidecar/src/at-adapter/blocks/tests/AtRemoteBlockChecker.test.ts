import { describe, expect, it, vi } from "vitest";
import { BoundedTtlCache, HostRateLimiter } from "../AtBoundedCache.js";
import { AtListMembershipResolver } from "../AtListMembershipResolver.js";
import { AtRemoteBlockChecker } from "../AtRemoteBlockChecker.js";
import { AtRemoteRepoError, HttpAtRemoteRepoReader } from "../AtRemoteRepoReader.js";
import { FakeRemoteRepos, MODLIST } from "./fakeRemoteRepos.js";

const ALICE = "did:plc:alice"; // ours
const BOB = "did:plc:bob"; // ours
const MALLORY = "did:plc:mallory"; // remote
const LISTER = "did:plc:lister"; // remote, owns a moderation list

function harness(options: { now?: () => number; enabled?: () => boolean; waitMs?: number; maxPages?: number } = {}) {
  const repos = new FakeRemoteRepos();
  const logger = { warn: vi.fn() };
  const lists = new AtListMembershipResolver({ reader: repos, logger, ...(options.now ? { now: options.now } : {}) });
  const checker = new AtRemoteBlockChecker({
    reader: repos,
    lists,
    logger,
    ...(options.now ? { now: options.now } : {}),
    ...(options.enabled ? { enabled: options.enabled } : {}),
    ...(options.waitMs !== undefined ? { waitMs: options.waitMs } : {}),
    ...(options.maxPages ? { maxPages: options.maxPages } : {}),
  });
  return { repos, checker, lists, logger };
}

describe("AtRemoteBlockChecker (blocks read from the remote account's own repo)", () => {
  it("finds a block record naming our account", async () => {
    const { repos, checker } = harness();
    repos.put(MALLORY, "app.bsky.graph.block", "b1", { subject: ALICE, createdAt: "x" });
    repos.put(MALLORY, "app.bsky.graph.block", "b2", { subject: "did:plc:someone", createdAt: "x" });
    repos.put(MALLORY, "app.bsky.graph.block", "b3", { subject: "did:plc:other", createdAt: "x" });
    expect(await checker.blocks(MALLORY, ALICE)).toBe(true);
    expect(await checker.blocks(MALLORY, BOB)).toBe(false);
  });

  it("finds our account on a moderation list the remote account subscribes to (not the list owner)", async () => {
    const { repos, checker } = harness();
    const list = repos.addList(LISTER, "mod", MODLIST);
    repos.addListItem(LISTER, "i1", list, ALICE);
    repos.addListItem(LISTER, "i2", list, LISTER);
    repos.put(MALLORY, "app.bsky.graph.listblock", "lb1", { subject: list, createdAt: "x" });
    expect(await checker.blocks(MALLORY, ALICE)).toBe(true);
    expect(await checker.blocks(MALLORY, BOB)).toBe(false);
    expect(await checker.blocks(MALLORY, LISTER)).toBe(false);
  });

  it("caches per remote DID: a second check reads nothing", async () => {
    const { repos, checker } = harness();
    repos.put(MALLORY, "app.bsky.graph.block", "b1", { subject: ALICE, createdAt: "x" });
    await checker.blocks(MALLORY, ALICE);
    const reads = repos.listRecords.mock.calls.length;
    expect(await checker.blocks(MALLORY, BOB)).toBe(false);
    expect(repos.listRecords.mock.calls.length).toBe(reads);
  });

  it("concurrent checks share one read (single flight)", async () => {
    const { repos, checker } = harness();
    await Promise.all([checker.blocks(MALLORY, ALICE), checker.blocks(MALLORY, BOB), checker.blocks(MALLORY, ALICE)]);
    expect(repos.listRecords.mock.calls.filter(([, collection]) => collection === "app.bsky.graph.block")).toHaveLength(1);
  });

  it("fails open: an unreadable repo answers unknown, cached only briefly (negative cache)", async () => {
    let now = 10_000_000;
    const { repos, checker, logger } = harness({ now: () => now });
    repos.failing.add(MALLORY);
    expect(await checker.blocks(MALLORY, ALICE)).toBeNull();
    const reads = repos.listRecords.mock.calls.length; // one try per collection
    expect(reads).toBe(2);
    expect(await checker.blocks(MALLORY, ALICE)).toBeNull();
    expect(repos.listRecords).toHaveBeenCalledTimes(reads);
    expect(logger.warn).toHaveBeenCalledWith(
      "[at-blocks] could not read the blocks of a remote account; treating as unknown",
      expect.objectContaining({ did: MALLORY }),
    );
    // Never "not blocked" for long: after the failure TTL the repo is read again.
    now += 61_000;
    repos.failing.delete(MALLORY);
    repos.put(MALLORY, "app.bsky.graph.block", "b1", { subject: ALICE, createdAt: "x" });
    expect(await checker.blocks(MALLORY, ALICE)).toBe(true);
  });

  it("a partial read: a record found blocks, nothing found is unknown", async () => {
    const { repos, checker } = harness({ maxPages: 1 });
    repos.put(MALLORY, "app.bsky.graph.block", "b1", { subject: ALICE, createdAt: "x" });
    repos.put(MALLORY, "app.bsky.graph.block", "b2", { subject: "did:plc:x", createdAt: "x" });
    repos.put(MALLORY, "app.bsky.graph.block", "b3", { subject: BOB, createdAt: "x" }); // page 2, unread
    expect(await checker.blocks(MALLORY, ALICE)).toBe(true);
    expect(await checker.blocks(MALLORY, BOB)).toBeNull();
  });

  it("a direct block already read stays a block when the listblock read fails (kept as partial, short TTL)", async () => {
    let now = 10_000_000;
    const { repos, checker, logger } = harness({ now: () => now });
    repos.put(MALLORY, "app.bsky.graph.block", "b1", { subject: ALICE, createdAt: "x" });
    repos.failCollectionAtPage.set(`${MALLORY} app.bsky.graph.listblock`, 0); // e.g. the host's budget ran out
    expect(await checker.blocks(MALLORY, ALICE)).toBe(true);
    // Anything not found is unknown: the unread block lists might name it.
    expect(await checker.blocks(MALLORY, BOB)).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "[at-blocks] remote blocks read only in part",
      expect.objectContaining({ did: MALLORY, failures: [expect.objectContaining({ collection: "app.bsky.graph.listblock", pages: 0 })] }),
    );

    // Cached as partial: read again after the partial TTL (2 min), not the full one.
    const reads = repos.listRecords.mock.calls.length;
    now += 30_000;
    expect(await checker.blocks(MALLORY, ALICE)).toBe(true);
    expect(repos.listRecords.mock.calls.length).toBe(reads);
    now += 3 * 60_000;
    repos.failCollectionAtPage.clear();
    expect(await checker.blocks(MALLORY, BOB)).toBe(false);
    expect(repos.listRecords.mock.calls.length).toBeGreaterThan(reads);
  });

  it("a block-list subscription already read stays when the block read fails", async () => {
    const { repos, checker } = harness();
    const list = repos.addList(LISTER, "mod", MODLIST);
    repos.addListItem(LISTER, "i1", list, ALICE);
    repos.put(MALLORY, "app.bsky.graph.listblock", "lb1", { subject: list, createdAt: "x" });
    repos.failCollectionAtPage.set(`${MALLORY} app.bsky.graph.block`, 0);
    expect(await checker.blocks(MALLORY, ALICE)).toBe(true);
    expect(await checker.blocks(MALLORY, BOB)).toBeNull();
  });

  it("a failure on page 2 keeps the blocks of page 1 (each stage)", async () => {
    const { repos, checker } = harness();
    repos.put(MALLORY, "app.bsky.graph.block", "b1", { subject: ALICE, createdAt: "x" });
    repos.put(MALLORY, "app.bsky.graph.block", "b2", { subject: "did:plc:x", createdAt: "x" });
    repos.put(MALLORY, "app.bsky.graph.block", "b3", { subject: BOB, createdAt: "x" }); // page 2, fails
    repos.failCollectionAtPage.set(`${MALLORY} app.bsky.graph.block`, 1);
    expect(await checker.blocks(MALLORY, ALICE)).toBe(true);
    expect(await checker.blocks(MALLORY, BOB)).toBeNull();

    // Listblock pages: the list on page 1 is checked, the unread page 2 leaves the rest unknown.
    const list = repos.addList(LISTER, "mod", MODLIST);
    repos.addListItem(LISTER, "i1", list, "did:plc:carol");
    repos.put("did:plc:eve", "app.bsky.graph.listblock", "lb1", { subject: list, createdAt: "x" });
    repos.put("did:plc:eve", "app.bsky.graph.listblock", "lb2", { subject: `at://${LISTER}/app.bsky.graph.list/x`, createdAt: "x" });
    repos.put("did:plc:eve", "app.bsky.graph.listblock", "lb3", { subject: `at://${LISTER}/app.bsky.graph.list/y`, createdAt: "x" });
    repos.failCollectionAtPage.set("did:plc:eve app.bsky.graph.listblock", 1);
    expect(await checker.blocks("did:plc:eve", "did:plc:carol")).toBe(true);
    expect(await checker.blocks("did:plc:eve", BOB)).toBeNull();

    // List membership: a list whose items fail after page 1 keeps the members found there.
    const big = repos.addList(LISTER, "big", MODLIST);
    repos.addListItem(LISTER, "j1", big, "did:plc:dave");
    repos.addListItem(LISTER, "j2", big, "did:plc:x");
    repos.addListItem(LISTER, "j3", big, BOB); // j2 and j3 are on page 2 of the lister's listitem records, which fails
    repos.put("did:plc:fay", "app.bsky.graph.listblock", "lb1", { subject: big, createdAt: "x" });
    repos.failCollectionAtPage.set(`${LISTER} app.bsky.graph.listitem`, 1);
    expect(await checker.blocks("did:plc:fay", "did:plc:dave")).toBe(true);
    expect(await checker.blocks("did:plc:fay", BOB)).toBeNull();
  });

  /** Holds the next listRecords of `collection` (it reads the repo first, answers on release, or fails). */
  function holdRead(repos: FakeRemoteRepos, collection: string, outcome: "answer" | "fail" = "answer") {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      started = resolve;
    });
    const original = repos.listRecords.getMockImplementation()!;
    let held = false;
    repos.listRecords.mockImplementation(async (did, wanted, options) => {
      if (held || wanted !== collection) return original(did, wanted, options);
      held = true;
      const page = await original(did, wanted, options);
      started();
      await gate;
      if (outcome === "fail") throw new AtRemoteRepoError("unavailable", "gone mid-read");
      return page;
    });
    return { reached, release };
  }

  it("a block deleted while the repo is being read is not cached as active (the commit is kept and replayed)", async () => {
    const { repos, checker } = harness();
    repos.put(MALLORY, "app.bsky.graph.block", "b1", { subject: ALICE, createdAt: "x" });
    const held = holdRead(repos, "app.bsky.graph.listblock"); // the block records are read already
    const checking = checker.blocks(MALLORY, ALICE);
    await held.reached;
    checker.applyCommit({ repoDid: MALLORY, operation: "delete", collection: "app.bsky.graph.block", rkey: "b1" });
    held.release();
    expect(await checking).toBe(false);
    expect(await checker.blocks(MALLORY, ALICE)).toBe(false);
    expect((checker as any).readJournals.size).toBe(0);
  });

  it("a block or block list created while the repo is being read counts", async () => {
    const { repos, checker } = harness();
    const list = repos.addList(LISTER, "mod", MODLIST);
    repos.addListItem(LISTER, "i1", list, BOB);
    const held = holdRead(repos, "app.bsky.graph.block");
    const checking = checker.blocks(MALLORY, ALICE);
    await held.reached;
    checker.applyCommit({ repoDid: MALLORY, operation: "create", collection: "app.bsky.graph.block", rkey: "b9", record: { subject: ALICE } });
    checker.applyCommit({ repoDid: MALLORY, operation: "create", collection: "app.bsky.graph.listblock", rkey: "lb9", record: { subject: list } });
    held.release();
    expect(await checking).toBe(true);
    expect(await checker.blocks(MALLORY, BOB)).toBe(true);
  });

  it("a re-read after expiry keeps a delete that arrived during it (not applied to the entry it replaces)", async () => {
    let now = 10_000_000;
    const { repos, checker } = harness({ now: () => now });
    repos.put(MALLORY, "app.bsky.graph.block", "b1", { subject: ALICE, createdAt: "x" });
    expect(await checker.blocks(MALLORY, ALICE)).toBe(true);
    now += 11 * 60_000; // past the 10-minute TTL
    const held = holdRead(repos, "app.bsky.graph.listblock");
    const checking = checker.blocks(MALLORY, ALICE);
    await held.reached;
    checker.applyCommit({ repoDid: MALLORY, operation: "delete", collection: "app.bsky.graph.block", rkey: "b1" });
    held.release();
    expect(await checking).toBe(false);
  });

  it("notReadBefore: a cached read older than it is read again; a read it cannot get answers unknown", async () => {
    let now = 10_000_000;
    const { repos, checker } = harness({ now: () => now });
    expect(await checker.blocks(MALLORY, ALICE)).toBe(false); // cached, read at 10_000_000
    now += 1_000;
    repos.put(MALLORY, "app.bsky.graph.block", "b1", { subject: ALICE, createdAt: "x" }); // a commit seen elsewhere
    expect(await checker.blocks(MALLORY, ALICE)).toBe(false); // the cache, as before
    expect(await checker.blocks(MALLORY, ALICE, { notReadBefore: now })).toBe(true); // read again
    // Joining a read that started before notReadBefore gives no answer.
    const held = holdRead(repos, "app.bsky.graph.block");
    checker.invalidate(MALLORY);
    const earlier = checker.blocks(MALLORY, BOB);
    await held.reached;
    const later = checker.blocks(MALLORY, ALICE, { notReadBefore: now + 1 });
    held.release();
    expect(await earlier).toBe(false);
    expect(await later).toBeNull();
  });

  it("a read that throws leaves no journal running (commits are not kept for it afterwards)", async () => {
    const { repos, checker } = harness();
    // A reader answering a page it should not (no records array): the read throws past readCollection's catch.
    repos.listRecords.mockResolvedValueOnce({ records: null as never, cursor: null });
    await expect(checker.blocks(MALLORY, ALICE)).rejects.toThrow();
    expect((checker as any).readJournals.size).toBe(0);
    checker.applyCommit({ repoDid: MALLORY, operation: "create", collection: "app.bsky.graph.block", rkey: "b9", record: { subject: ALICE } });
    expect((checker as any).readJournals.size).toBe(0);
  });

  it("a commit seen while nothing could be read still counts (partial, not a failure)", async () => {
    const { repos, checker } = harness();
    repos.failCollectionAtPage.set(`${MALLORY} app.bsky.graph.listblock`, 0);
    const held = holdRead(repos, "app.bsky.graph.block", "fail");
    const checking = checker.blocks(MALLORY, ALICE);
    await held.reached;
    checker.applyCommit({ repoDid: MALLORY, operation: "create", collection: "app.bsky.graph.block", rkey: "b9", record: { subject: ALICE } });
    held.release();
    expect(await checking).toBe(true);
    expect(await checker.blocks(MALLORY, BOB)).toBeNull(); // the rest is unknown
  });

  it("an unknown list membership makes the answer unknown, not 'not blocked'", async () => {
    const { repos, checker } = harness();
    const list = repos.addList(LISTER, "mod", MODLIST);
    repos.put(MALLORY, "app.bsky.graph.listblock", "lb1", { subject: list, createdAt: "x" });
    repos.failing.add(LISTER);
    expect(await checker.blocks(MALLORY, ALICE)).toBeNull();
  });

  it("verified firehose commits keep the cached copy in step", async () => {
    const { repos, checker } = harness();
    await checker.blocks(MALLORY, ALICE);
    checker.applyCommit({ repoDid: MALLORY, operation: "create", collection: "app.bsky.graph.block", rkey: "b9", record: { subject: ALICE } });
    expect(await checker.blocks(MALLORY, ALICE)).toBe(true);
    checker.applyCommit({ repoDid: MALLORY, operation: "delete", collection: "app.bsky.graph.block", rkey: "b9" });
    expect(await checker.blocks(MALLORY, ALICE)).toBe(false);
    expect(repos.listRecords.mock.calls.filter(([, collection]) => collection === "app.bsky.graph.block")).toHaveLength(1);
  });

  it("does not make a caller wait past its deadline; the read goes on and fills the cache", async () => {
    const { repos, checker } = harness({ waitMs: 5 });
    repos.put(MALLORY, "app.bsky.graph.block", "b1", { subject: ALICE, createdAt: "x" });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = repos.listRecords.getMockImplementation()!;
    repos.listRecords.mockImplementation(async (...args) => {
      await gate;
      return original(...args);
    });
    expect(await checker.blocks(MALLORY, ALICE)).toBeNull();
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await checker.blocks(MALLORY, ALICE)).toBe(true);
  });

  it("AT_BLOCK_REMOTE_CHECK=false: no remote reads at all", async () => {
    const { repos, checker } = harness({ enabled: () => false });
    expect(await checker.blocks(MALLORY, ALICE)).toBeNull();
    expect(repos.listRecords).not.toHaveBeenCalled();
  });
});

describe("HttpAtRemoteRepoReader (hardened reads of another PDS)", () => {
  const pds = "https://pds.example.com";

  function reader(options: { fetchJson?: any; endpoint?: string | null; rateLimiter?: HostRateLimiter; maxInFlight?: number } = {}) {
    const fetchJson = options.fetchJson ?? vi.fn(async () => ({ status: 200, body: { records: [] } }));
    return {
      fetchJson,
      reader: new HttpAtRemoteRepoReader({
        resolvePdsEndpoint: vi.fn(async () => (options.endpoint === undefined ? pds : options.endpoint)),
        fetchJson,
        ...(options.rateLimiter ? { rateLimiter: options.rateLimiter } : {}),
        ...(options.maxInFlight ? { maxInFlight: options.maxInFlight } : {}),
      }),
    };
  }

  it("asks the PDS named by the DID document, over https, and keeps only records of that repo and collection", async () => {
    const fetchJson = vi.fn(async () => ({
      status: 200,
      body: {
        records: [
          { uri: `at://${MALLORY}/app.bsky.graph.block/b1`, cid: "c1", value: { subject: ALICE } },
          { uri: `at://did:plc:else/app.bsky.graph.block/b2`, cid: "c2", value: { subject: BOB } },
          { uri: `at://${MALLORY}/app.bsky.feed.post/p1`, cid: "c3", value: { text: "x" } },
          { uri: `at://${MALLORY}/app.bsky.graph.block/b3`, value: "not an object" },
        ],
        cursor: "next",
      },
    }));
    const { reader: r } = reader({ fetchJson });
    const page = await r.listRecords(MALLORY, "app.bsky.graph.block", { limit: 500 });
    expect(page).toEqual({
      records: [{ uri: `at://${MALLORY}/app.bsky.graph.block/b1`, rkey: "b1", cid: "c1", value: { subject: ALICE } }],
      cursor: "next",
    });
    const url = (fetchJson.mock.calls[0] as any)[0] as URL;
    expect(url.origin).toBe(pds);
    expect(url.pathname).toBe("/xrpc/com.atproto.repo.listRecords");
    expect(url.searchParams.get("limit")).toBe("100");
  });

  it("refuses a PDS that is not https, or a DID document without a PDS", async () => {
    await expect(reader({ endpoint: "http://pds.example.com" }).reader.listRecords(MALLORY, "app.bsky.graph.block"))
      .rejects.toMatchObject({ code: "unresolvable" });
    await expect(reader({ endpoint: null }).reader.listRecords(MALLORY, "app.bsky.graph.block"))
      .rejects.toMatchObject({ code: "unresolvable" });
  });

  it("stops on a cursor that does not move, and reads a missing record as null", async () => {
    const fetchJson = vi.fn(async (url: URL) =>
      url.pathname.endsWith("getRecord")
        ? { status: 400, body: { error: "RecordNotFound" } }
        : { status: 200, body: { records: [], cursor: "same" } },
    );
    const { reader: r } = reader({ fetchJson });
    expect((await r.listRecords(MALLORY, "app.bsky.graph.block", { cursor: "same" })).cursor).toBeNull();
    expect(await r.getRecord(MALLORY, "app.bsky.graph.list", "mod")).toBeNull();
  });

  it("rate-limits per PDS host and caps requests in flight", async () => {
    const limiter = new HostRateLimiter({ capacity: 2, refillPerSecond: 0.0001 });
    const { reader: r } = reader({ rateLimiter: limiter });
    await r.listRecords(MALLORY, "app.bsky.graph.block");
    await r.listRecords(MALLORY, "app.bsky.graph.block");
    await expect(r.listRecords(MALLORY, "app.bsky.graph.block")).rejects.toMatchObject({ code: "rate_limited" });

    let release: () => void = () => undefined;
    const slow = vi.fn(() => new Promise<any>((resolve) => {
      release = () => resolve({ status: 200, body: { records: [] } });
    }));
    const capped = reader({ fetchJson: slow, maxInFlight: 1 }).reader;
    const first = capped.listRecords(MALLORY, "app.bsky.graph.block");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(capped.listRecords(MALLORY, "app.bsky.graph.block")).rejects.toBeInstanceOf(AtRemoteRepoError);
    release();
    await first;
  });

  it("an error status is a failure, never an empty answer", async () => {
    const { reader: r } = reader({ fetchJson: vi.fn(async () => ({ status: 502, body: null })) });
    await expect(r.listRecords(MALLORY, "app.bsky.graph.block")).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("BoundedTtlCache", () => {
  it("reports every entry that leaves it: evicted, expired, replaced or deleted", () => {
    let now = 1_000;
    const removed: Array<[string, number]> = [];
    const cache = new BoundedTtlCache<string, number>({
      maxEntries: 2,
      maxWeight: 100,
      weigh: (value) => value,
      now: () => now,
      onRemove: (key, value) => removed.push([key, value]),
    });
    cache.set("a", 1, 10_000);
    cache.set("b", 2, 10_000);
    cache.set("c", 3, 10_000); // over maxEntries: "a" (least recently used) goes
    expect(removed).toEqual([["a", 1]]);
    cache.set("b", 4, 10_000); // replaced
    expect(removed).toEqual([["a", 1], ["b", 2]]);
    cache.set("big", 200, 10_000); // never kept: bigger than the whole budget
    expect(cache.peek("big")).toBeUndefined();
    now += 20_000;
    expect(cache.get("c")).toBeUndefined(); // expired
    cache.delete("b");
    expect(removed).toEqual([["a", 1], ["b", 2], ["c", 3], ["b", 4]]);
    expect(cache.size).toBe(0);
  });
});
