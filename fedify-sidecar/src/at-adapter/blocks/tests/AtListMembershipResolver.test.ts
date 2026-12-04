import { describe, expect, it, vi } from "vitest";
import { AtListMembershipResolver } from "../AtListMembershipResolver.js";
import { CURATELIST, FakeRemoteRepos, MODLIST } from "./fakeRemoteRepos.js";

const OWNER = "did:plc:listowner";
const ALICE = "did:plc:alice";
const BOB = "did:plc:bob";
const CAROL = "did:plc:carol";

function harness(options: { maxPages?: number; now?: () => number } = {}) {
  const repos = new FakeRemoteRepos();
  const onChange = vi.fn();
  const logger = { warn: vi.fn() };
  const resolver = new AtListMembershipResolver({
    reader: repos,
    onChange,
    logger,
    ...(options.maxPages ? { maxPages: options.maxPages } : {}),
    ...(options.now ? { now: options.now } : {}),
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
