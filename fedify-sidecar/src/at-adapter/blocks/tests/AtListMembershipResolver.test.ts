import { describe, expect, it, vi } from "vitest";
import { AtListMembershipResolver } from "../AtListMembershipResolver.js";
import { AtRemoteRepoError } from "../AtRemoteRepoReader.js";
import { CURATELIST, FakeRemoteRepos, MODLIST } from "./fakeRemoteRepos.js";

const OWNER = "did:plc:listowner";
const ALICE = "did:plc:alice";
const BOB = "did:plc:bob";
const CAROL = "did:plc:carol";

function harness(options: { maxPages?: number; now?: () => number; maxEntries?: number; sleep?: (ms: number) => Promise<void>; waitMs?: number } = {}) {
  const repos = new FakeRemoteRepos();
  const onChange = vi.fn();
  const logger = { warn: vi.fn() };
  const resolver = new AtListMembershipResolver({
    reader: repos,
    onChange,
    logger,
    ...(options.maxPages ? { maxPages: options.maxPages } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.maxEntries ? { maxEntries: options.maxEntries } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.waitMs ? { waitMs: options.waitMs } : {}),
  });
  return { repos, resolver, onChange, logger };
}

describe("AtListMembershipResolver", () => {
  it("reads a moderation list and its members from the owner's repo, paging listitem records", async () => {
    const { repos, resolver } = harness();
    const list = repos.addList(OWNER, "mod", MODLIST, "Spammers");
    const other = repos.addList(OWNER, "other", MODLIST);
    repos.addListItem(OWNER, "i1", list, ALICE);
    repos.addListItem(OWNER, "i2", other, CAROL); // another list of the same owner
    repos.addListItem(OWNER, "i3", list, BOB);
    repos.addListItem(OWNER, "i4", list, "not-a-did");

    const membership = await resolver.resolve(list);
    expect(membership).toMatchObject({ uri: list, ownerDid: OWNER, isModlist: true, name: "Spammers", complete: true });
    expect([...membership!.memberCounts.keys()].sort()).toEqual([ALICE, BOB]);
    expect(repos.listRecords).toHaveBeenCalledTimes(2); // 4 records, 2 per page
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: true, known: true });
    expect(await resolver.isMember(list, CAROL)).toEqual({ member: false, known: true });
    expect(repos.listRecords).toHaveBeenCalledTimes(2); // cached
  });

  it("ignores curation lists (no members read) and never counts the list owner", async () => {
    const { repos, resolver } = harness();
    const curated = repos.addList(OWNER, "cur", CURATELIST);
    repos.addListItem(OWNER, "i1", curated, ALICE);
    expect(await resolver.isMember(curated, ALICE)).toEqual({ member: false, known: true });
    expect(repos.listRecords).not.toHaveBeenCalled();

    const mod = repos.addList(OWNER, "mod", MODLIST);
    repos.addListItem(OWNER, "i2", mod, OWNER);
    expect(await resolver.isMember(mod, OWNER)).toEqual({ member: false, known: true });
  });

  it("a list that does not exist blocks nobody", async () => {
    const { resolver } = harness();
    const missing = `at://${OWNER}/app.bsky.graph.list/gone`;
    expect(await resolver.resolve(missing)).toMatchObject({ exists: false, isModlist: false, complete: true });
    expect(await resolver.isMember(missing, ALICE)).toEqual({ member: false, known: true });
  });

  it("is bounded: past the page budget the result is partial, members found count, the rest is unknown", async () => {
    let now = 1_000_000;
    const { repos, resolver, logger } = harness({ maxPages: 1, now: () => now });
    const list = repos.addList(OWNER, "mod", MODLIST);
    repos.addListItem(OWNER, "i1", list, ALICE);
    repos.addListItem(OWNER, "i2", list, BOB);
    repos.addListItem(OWNER, "i3", list, CAROL); // on page 2, never read

    expect((await resolver.resolve(list))?.complete).toBe(false);
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: true, known: true });
    expect(await resolver.isMember(list, CAROL)).toEqual({ member: false, known: false });
    expect(logger.warn).toHaveBeenCalledWith(
      "[at-blocks] moderation list larger than the page budget; using what was read",
      expect.objectContaining({ listUri: list }),
    );

    // Not cached as complete: a partial result expires after the short TTL (2 min), not the full one.
    const reads = repos.listRecords.mock.calls.length;
    now += 3 * 60_000;
    await resolver.isMember(list, CAROL);
    expect(repos.listRecords.mock.calls.length).toBeGreaterThan(reads);
  });

  it("a page failing after the first keeps what was read as partial", async () => {
    const { repos, resolver } = harness();
    const list = repos.addList(OWNER, "mod", MODLIST);
    repos.addListItem(OWNER, "i1", list, ALICE);
    repos.addListItem(OWNER, "i2", list, BOB);
    repos.addListItem(OWNER, "i3", list, CAROL);
    repos.failAtPage.set(OWNER, 1);
    const membership = await resolver.resolve(list);
    expect(membership?.complete).toBe(false);
    expect(await resolver.isMember(list, BOB)).toEqual({ member: true, known: true });
    expect(await resolver.isMember(list, CAROL)).toEqual({ member: false, known: false });
  });

  it("an unreadable list answers unknown and is not asked again for a while (negative cache)", async () => {
    let now = 5_000_000;
    const { repos, resolver } = harness({ now: () => now });
    const list = repos.addList(OWNER, "mod", MODLIST);
    repos.failing.add(OWNER);
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: false, known: false });
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: false, known: false });
    expect(repos.getRecord).toHaveBeenCalledTimes(1);
    now += 61_000;
    repos.failing.delete(OWNER);
    repos.addListItem(OWNER, "i1", list, ALICE);
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: true, known: true });
  });

  it("a failed refresh keeps the members already known, for up to a day", async () => {
    let now = 5_000_000;
    const { repos, resolver } = harness({ now: () => now });
    const list = repos.addList(OWNER, "mod", MODLIST);
    repos.addListItem(OWNER, "i1", list, ALICE);
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: true, known: true });
    now += 10 * 60_000; // the periodic refresh, inside the 15-minute TTL
    repos.failing.add(OWNER); // the owner's PDS is down (or the request budget is spent) for a moment
    expect(await resolver.refresh([list])).toEqual({ refreshed: 0, failed: 1 });
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: true, known: true });
    // A live commit still reaches the kept entry.
    await resolver.applyCommit({ repoDid: OWNER, operation: "create", collection: "app.bsky.graph.listitem", rkey: "i2", record: { list, subject: BOB } });
    expect(await resolver.isMember(list, BOB)).toEqual({ member: true, known: true });
    // Past its own TTL the members still stand, while nobody else is known not to be on it.
    now += 6 * 60_000;
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: true, known: true });
    expect(await resolver.isMember(list, CAROL)).toEqual({ member: false, known: false });
    now += 23 * 60 * 60_000;
    expect(await resolver.isMember(list, BOB)).toEqual({ member: true, known: true });
    // A day after they were last read, the failure answers unknown.
    now += 60 * 60_000;
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: false, known: false });
  });

  it("a refresh that stops part-way takes nobody off the list; the next whole read does", async () => {
    const { repos, resolver, onChange } = harness();
    const list = repos.addList(OWNER, "mod", MODLIST);
    repos.addListItem(OWNER, "i1", list, ALICE);
    repos.addListItem(OWNER, "i2", list, BOB);
    repos.addListItem(OWNER, "i3", list, CAROL);
    await resolver.resolve(list);
    repos.failAtPage.set(OWNER, 1);
    await resolver.refresh([list]);
    expect(await resolver.isMember(list, CAROL)).toEqual({ member: true, known: true });
    repos.failAtPage.clear();
    repos.delete(OWNER, "app.bsky.graph.listitem", "i3");
    await resolver.refresh([list]);
    expect(await resolver.isMember(list, CAROL)).toEqual({ member: false, known: true });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ removed: [CAROL] }));
  });

  it("a long list waits for the request budget instead of stopping at it, and paces its later pages", async () => {
    const sleep = vi.fn(async () => undefined);
    const { repos, resolver } = harness({ sleep });
    const list = repos.addList(OWNER, "mod", MODLIST);
    for (let i = 0; i < 30; i += 1) repos.addListItem(OWNER, `i${i}`, list, `did:plc:member${i}`);
    const original = repos.listRecords.getMockImplementation()!;
    let refusals = 3;
    repos.listRecords.mockImplementation(async (did, collection, options) => {
      if (options?.cursor === "20" && refusals > 0) {
        refusals -= 1;
        throw new AtRemoteRepoError("rate_limited", "budget spent", { local: true });
      }
      return original(did, collection, options);
    });
    const membership = await resolver.resolve(list);
    expect(membership).toMatchObject({ complete: true });
    expect(membership!.memberCounts.size).toBe(30);
    expect(sleep).toHaveBeenCalled();
  });

  describe("a list of many pages is read from both ends at once", () => {
    const key = (i: number) => `k${String(i).padStart(3, "0")}`;
    function longList(size: number, options: Parameters<typeof harness>[0] = {}) {
      const made = harness(options);
      made.repos.keyOrdered.add(OWNER);
      const list = made.repos.addList(OWNER, "mod", MODLIST);
      for (let i = 0; i < size; i += 1) made.repos.addListItem(OWNER, key(i), list, `did:plc:member${i}`);
      return { ...made, list };
    }

    it.each([3, 4, 5, 20, 21])("%i members: finds them all, in about half the turns", async (size) => {
      const { repos, resolver, list } = longList(size);
      const membership = await resolver.resolve(list);
      expect(membership!.complete).toBe(true);
      expect(membership!.memberCounts.size).toBe(size);
      const calls = repos.listRecords.mock.calls.map(([, , options]) => options);
      const pages = Math.ceil(size / 2);
      expect(calls.length).toBeLessThanOrEqual(pages + 2);
      const down = calls.filter((options) => !options?.reverse).length;
      expect(down).toBeLessThanOrEqual(Math.ceil(pages / 2) + 2);
    });

    it("a record read from both ends is counted once", async () => {
      const { resolver, list } = longList(9);
      const membership = await resolver.resolve(list);
      expect([...membership!.memberCounts.values()].every((count) => count === 1)).toBe(true);
    });

    it("one end failing is made up for by the other", async () => {
      const { repos, resolver, list } = longList(12);
      const original = repos.listRecords.getMockImplementation()!;
      repos.listRecords.mockImplementation(async (did, collection, options) => {
        if (options?.reverse) throw new AtRemoteRepoError("unavailable", "reverse is refused");
        return original(did, collection, options);
      });
      const membership = await resolver.resolve(list);
      expect(membership!.complete).toBe(true);
      expect(membership!.memberCounts.size).toBe(12);
    });

    it("a server that ignores `reverse` is read from one end, and never taken for read when it is not", async () => {
      const { repos, resolver, list } = longList(12);
      const original = repos.listRecords.getMockImplementation()!;
      repos.listRecords.mockImplementation((did, collection, options) => original(did, collection, { ...options, reverse: false }));
      const membership = await resolver.resolve(list);
      expect(membership!.complete).toBe(true);
      expect(membership!.memberCounts.size).toBe(12);
    });

    it("the page budget counts both ends", async () => {
      const { repos, resolver, list } = longList(20, { maxPages: 4 });
      const membership = await resolver.resolve(list);
      expect(membership!.complete).toBe(false);
      expect(repos.listRecords).toHaveBeenCalledTimes(4);
      expect(membership!.memberCounts.size).toBe(8);
    });
  });

  it("a long first read holds nobody up: who is found so far counts at once, the rest when it ends", async () => {
    let release: () => void = () => undefined;
    const { repos, resolver } = harness({ waitMs: 20 });
    const list = repos.addList(OWNER, "mod", MODLIST);
    repos.addListItem(OWNER, "i1", list, ALICE);
    repos.addListItem(OWNER, "i2", list, BOB);
    repos.addListItem(OWNER, "i3", list, CAROL);
    const original = repos.listRecords.getMockImplementation()!;
    repos.listRecords.mockImplementation(async (did, collection, options) => {
      if (options?.cursor) await new Promise<void>((resolve) => { release = resolve; });
      return original(did, collection, options);
    });
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: true, known: true });
    expect(await resolver.isMember(list, CAROL)).toEqual({ member: false, known: false });
    release();
    expect(await resolver.resolve(list, { whole: true })).toMatchObject({ complete: true });
    expect(await resolver.isMember(list, CAROL)).toEqual({ member: true, known: true });
  });

  it("concurrent lookups share one read", async () => {
    const { repos, resolver } = harness();
    const list = repos.addList(OWNER, "mod", MODLIST);
    repos.addListItem(OWNER, "i1", list, ALICE);
    await Promise.all([resolver.isMember(list, ALICE), resolver.isMember(list, BOB), resolver.resolve(list)]);
    expect(repos.getRecord).toHaveBeenCalledTimes(1);
  });

  it("verified firehose listitem commits update a cached list and report the change", async () => {
    const { repos, resolver, onChange } = harness();
    const list = repos.addList(OWNER, "mod", MODLIST);
    repos.addListItem(OWNER, "i1", list, ALICE);
    await resolver.resolve(list);

    await resolver.applyCommit({
      repoDid: OWNER,
      operation: "create",
      collection: "app.bsky.graph.listitem",
      rkey: "i9",
      record: { list, subject: BOB },
    });
    expect(await resolver.isMember(list, BOB)).toEqual({ member: true, known: true });
    expect(onChange).toHaveBeenLastCalledWith({ listUri: list, added: [BOB], removed: [] });

    // A delete names no list: found by record key.
    await resolver.applyCommit({ repoDid: OWNER, operation: "delete", collection: "app.bsky.graph.listitem", rkey: "i1" });
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: false, known: true });
    expect(onChange).toHaveBeenLastCalledWith({ listUri: list, added: [], removed: [ALICE] });

    // A listitem claiming a list in another repo is ignored.
    await resolver.applyCommit({
      repoDid: "did:plc:mallory",
      operation: "create",
      collection: "app.bsky.graph.listitem",
      rkey: "x",
      record: { list, subject: CAROL },
    });
    expect(await resolver.isMember(list, CAROL)).toEqual({ member: false, known: true });
    expect(repos.listRecords).toHaveBeenCalledTimes(1);
  });

  it("a listitem moved to another list of the same owner leaves the old list first", async () => {
    const { repos, resolver, onChange } = harness();
    const a = repos.addList(OWNER, "a", MODLIST);
    const b = repos.addList(OWNER, "b", MODLIST);
    repos.addListItem(OWNER, "i1", a, ALICE);
    repos.addListItem(OWNER, "i2", b, BOB);
    await resolver.resolve(a);
    await resolver.resolve(b);
    onChange.mockClear();

    await resolver.applyCommit({
      repoDid: OWNER,
      operation: "update",
      collection: "app.bsky.graph.listitem",
      rkey: "i1",
      record: { list: b, subject: ALICE },
    });
    expect(await resolver.isMember(a, ALICE)).toEqual({ member: false, known: true });
    expect(resolver.cached(a)!.items.has("i1")).toBe(false);
    expect(await resolver.isMember(b, ALICE)).toEqual({ member: true, known: true });
    // The removal is reported before the addition.
    expect(onChange.mock.calls.map(([change]) => change)).toEqual([
      { listUri: a, added: [], removed: [ALICE] },
      { listUri: b, added: [ALICE], removed: [] },
    ]);

    // Moved again, to a list that is not cached: it still leaves the one it was on.
    onChange.mockClear();
    const c = `at://${OWNER}/app.bsky.graph.list/c`;
    await resolver.applyCommit({
      repoDid: OWNER,
      operation: "update",
      collection: "app.bsky.graph.listitem",
      rkey: "i1",
      record: { list: c, subject: ALICE },
    });
    expect(await resolver.isMember(b, ALICE)).toEqual({ member: false, known: true });
    expect(await resolver.isMember(b, BOB)).toEqual({ member: true, known: true });
    expect(onChange.mock.calls.map(([change]) => change)).toEqual([{ listUri: b, added: [], removed: [ALICE] }]);

    // An update that now names another repo's list belongs to no list.
    await resolver.applyCommit({
      repoDid: OWNER,
      operation: "update",
      collection: "app.bsky.graph.listitem",
      rkey: "i2",
      record: { list: "at://did:plc:mallory/app.bsky.graph.list/x", subject: BOB },
    });
    expect(await resolver.isMember(b, BOB)).toEqual({ member: false, known: true });
    expect(onChange).toHaveBeenLastCalledWith({ listUri: b, added: [], removed: [BOB] });
  });

  it("a subject on a list through two records stays a member until both are gone", async () => {
    const { repos, resolver, onChange } = harness();
    const a = repos.addList(OWNER, "a", MODLIST);
    const b = repos.addList(OWNER, "b", MODLIST);
    repos.addListItem(OWNER, "i1", a, ALICE);
    repos.addListItem(OWNER, "i2", a, ALICE);
    await resolver.resolve(a);
    await resolver.resolve(b);
    onChange.mockClear();

    await resolver.applyCommit({
      repoDid: OWNER,
      operation: "update",
      collection: "app.bsky.graph.listitem",
      rkey: "i1",
      record: { list: b, subject: ALICE },
    });
    expect(await resolver.isMember(a, ALICE)).toEqual({ member: true, known: true });
    expect(await resolver.isMember(b, ALICE)).toEqual({ member: true, known: true });
    expect(onChange.mock.calls.map(([change]) => change)).toEqual([{ listUri: b, added: [ALICE], removed: [] }]);

    await resolver.applyCommit({ repoDid: OWNER, operation: "delete", collection: "app.bsky.graph.listitem", rkey: "i2" });
    expect(await resolver.isMember(a, ALICE)).toEqual({ member: false, known: true });
    expect(await resolver.isMember(b, ALICE)).toEqual({ member: true, known: true });
    expect(onChange).toHaveBeenLastCalledWith({ listUri: a, added: [], removed: [ALICE] });
  });

  it("a list turned into a curation list (or deleted) is dropped and reported", async () => {
    const { repos, resolver, onChange } = harness();
    const list = repos.addList(OWNER, "mod", MODLIST);
    repos.addListItem(OWNER, "i1", list, ALICE);
    await resolver.resolve(list);
    repos.addList(OWNER, "mod", CURATELIST);
    await resolver.applyCommit({
      repoDid: OWNER,
      operation: "update",
      collection: "app.bsky.graph.list",
      rkey: "mod",
      record: { purpose: CURATELIST, name: "now curated" },
    });
    expect(onChange).toHaveBeenLastCalledWith({ listUri: list, added: [], removed: [ALICE], reset: true });
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: false, known: true });
  });

  it("the owner index stays as small as the cache: 1,000 lists of one owner, 2 cached", async () => {
    const { repos, resolver, onChange } = harness({ maxEntries: 2 });
    const uris: string[] = [];
    for (let index = 0; index < 1_000; index += 1) uris.push(repos.addList(OWNER, `l${index}`, MODLIST));
    repos.addListItem(OWNER, "i1", uris[999]!, ALICE);
    for (const uri of uris) await resolver.resolve(uri);

    const index = (resolver as any).listsByOwner as Map<string, Set<string>>;
    expect([...(index.get(OWNER) ?? [])].sort()).toEqual([uris[998], uris[999]].sort());
    expect([...index.get(OWNER)!].every((uri) => resolver.cached(uri) !== null)).toBe(true);

    // A listitem delete looks only at what is cached, and still finds the record.
    const peek = vi.spyOn((resolver as any).cache, "peek");
    await resolver.applyCommit({ repoDid: OWNER, operation: "delete", collection: "app.bsky.graph.listitem", rkey: "i1" });
    expect(peek.mock.calls.length).toBeLessThanOrEqual(2);
    expect(onChange).toHaveBeenLastCalledWith({ listUri: uris[999], added: [], removed: [ALICE] });

    // Expired and dropped entries leave the index too; an owner with nothing cached leaves it.
    (resolver as any).cache.delete(uris[998]);
    (resolver as any).cache.delete(uris[999]);
    expect(index.has(OWNER)).toBe(false);
  });

  /** Makes the next listRecords read the repo now but answer only when released. */
  function holdNextRead(repos: FakeRemoteRepos) {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    const readTaken = new Promise<void>((resolve) => {
      started = resolve;
    });
    const original = repos.listRecords.getMockImplementation()!;
    repos.listRecords.mockImplementationOnce(async (...args) => {
      const page = await original(...args);
      started();
      await gate;
      return page;
    });
    return { readTaken, release };
  }

  it("a refresh never loses a live change made while it was reading (add, delete, move)", async () => {
    const { repos, resolver, onChange } = harness();
    const list = repos.addList(OWNER, "mod", MODLIST);
    const other = repos.addList(OWNER, "other", MODLIST);
    repos.addListItem(OWNER, "i1", list, ALICE);
    repos.addListItem(OWNER, "i2", list, CAROL);
    await resolver.resolve(list);
    await resolver.resolve(other);
    onChange.mockClear();

    const held = holdNextRead(repos);
    const refreshing = resolver.refresh([list]);
    await held.readTaken; // the refresh has its snapshot: ALICE and CAROL
    // Live, verified: BOB added, ALICE's record deleted, CAROL's record moved to the other list.
    await resolver.applyCommit({ repoDid: OWNER, operation: "create", collection: "app.bsky.graph.listitem", rkey: "i3", record: { list, subject: BOB } });
    await resolver.applyCommit({ repoDid: OWNER, operation: "delete", collection: "app.bsky.graph.listitem", rkey: "i1" });
    await resolver.applyCommit({ repoDid: OWNER, operation: "update", collection: "app.bsky.graph.listitem", rkey: "i2", record: { list: other, subject: CAROL } });
    held.release();
    expect(await refreshing).toEqual({ refreshed: 1, failed: 0 });

    expect(await resolver.isMember(list, BOB)).toEqual({ member: true, known: true });
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: false, known: true });
    expect(await resolver.isMember(list, CAROL)).toEqual({ member: false, known: true });
    expect(await resolver.isMember(other, CAROL)).toEqual({ member: true, known: true });
    // Only the live commits were reported; the refresh found nothing else and took nothing back.
    expect(onChange.mock.calls.map(([change]) => change)).toEqual([
      { listUri: list, added: [BOB], removed: [] },
      { listUri: list, added: [], removed: [ALICE] },
      { listUri: list, added: [], removed: [CAROL] },
      { listUri: other, added: [CAROL], removed: [] },
    ]);
    expect((resolver as any).readJournals.size).toBe(0); // no read running, nothing kept
  });

  it("a first read keeps a live change too, and a list deleted while read is cached as gone", async () => {
    const { repos, resolver } = harness();
    const list = repos.addList(OWNER, "mod", MODLIST);
    repos.addListItem(OWNER, "i1", list, ALICE);

    let held = holdNextRead(repos);
    const reading = resolver.resolve(list);
    await held.readTaken;
    await resolver.applyCommit({ repoDid: OWNER, operation: "create", collection: "app.bsky.graph.listitem", rkey: "i2", record: { list, subject: BOB } });
    held.release();
    await reading;
    expect(await resolver.isMember(list, BOB)).toEqual({ member: true, known: true });

    held = holdNextRead(repos);
    const refreshing = resolver.resolve(list, { fresh: true });
    await held.readTaken;
    await resolver.applyCommit({ repoDid: OWNER, operation: "delete", collection: "app.bsky.graph.list", rkey: "mod" });
    held.release();
    expect(await refreshing).toMatchObject({ exists: false, isModlist: false });
    expect(await resolver.isMember(list, ALICE)).toEqual({ member: false, known: true });
  });

  it("refresh reads subscribed lists again and reports the difference", async () => {
    const { repos, resolver, onChange } = harness();
    const list = repos.addList(OWNER, "mod", MODLIST);
    repos.addListItem(OWNER, "i1", list, ALICE);
    await resolver.resolve(list);
    repos.delete(OWNER, "app.bsky.graph.listitem", "i1");
    repos.addListItem(OWNER, "i2", list, BOB);
    expect(await resolver.refresh([list])).toEqual({ refreshed: 1, failed: 0 });
    expect(onChange).toHaveBeenLastCalledWith({ listUri: list, added: [BOB], removed: [ALICE] });
  });
});
