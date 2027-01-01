/**
 * One blocked server, one limited server and one listed word, tried at every way in. A new way in belongs here too.
 * Fails when a list is empty, doesn't load or isn't enforced.
 */
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContentTermFilter, resolveContentTermConfig } from "../../content-terms/ContentTermFilter.js";
import { ContentTermScreen } from "../../content-terms/ContentTermScreen.js";
import { screenInboundActivity, type InboundScreenDeps } from "../../delivery/inbound-screen.js";
import { registerInboundScreenRoute } from "../../delivery/inbound-screen-route.js";
import { AccountProfiles, screenRefuses, type ProfileScreen } from "../../discovery/AccountProfiles.js";
import { PeopleSearch } from "../../discovery/PeopleSearch.js";
import { FederationBlockService, type BlockRedis } from "../../federation-blocks/FederationBlockService.js";
import { isExcludedFromDiscovery, isFederationLimited, isFederationSuspended, rejectsFederationMedia, resetFederationBlockSet } from "../../federation-blocks/active.js";
import { bridgedHandleHost, bridgedRecordHost } from "../../federation-blocks/bridged.js";
import { resolveFederationBlocklistConfig } from "../../federation-blocks/config.js";
import { SpamEvaluator } from "../../mrf/SpamEvaluator.js";
import { ListsInForce, registerListsInForceRoute } from "./lists-in-force.js";
import { registerServerDomainBlockRoute } from "./server-domain-blocks.js";

const BLOCKED = "blocked-server.social";
const LIMITED = "limited-server.social";
const WORD = "forbiddenword";
const TOKEN = "sidecar-token";

/** The parts of ioredis the lists use. */
function memoryRedis() {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const sets = new Map<string, Set<string>>();
  const hash = (key: string) => hashes.get(key) ?? hashes.set(key, new Map()).get(key)!;
  const set = (key: string) => sets.get(key) ?? sets.set(key, new Set()).get(key)!;
  return {
    hashes,
    get: async (key: string) => strings.get(key) ?? null,
    set: async (key: string, value: string, ...args: unknown[]) => args.includes("NX") && strings.has(key) ? null : (strings.set(key, value), "OK"),
    del: async (key: string) => Number(strings.delete(key) || hashes.delete(key) || sets.delete(key)),
    incr: async (key: string) => { const next = Number(strings.get(key) ?? 0) + 1; strings.set(key, String(next)); return next; },
    hgetall: async (key: string) => Object.fromEntries(hash(key)),
    hset: async (key: string, ...pairs: string[]) => { for (let i = 0; i < pairs.length; i += 2) hash(key).set(pairs[i]!, pairs[i + 1]!); return 1; },
    hdel: async (key: string, field: string) => Number(hash(key).delete(field)),
    hincrby: async (key: string, field: string, by: number) => { const next = Number(hash(key).get(field) ?? 0) + by; hash(key).set(field, String(next)); return next; },
    smembers: async (key: string) => [...set(key)],
    sadd: async (key: string, member: string) => { set(key).add(member); return 1; },
    srem: async (key: string, member: string) => Number(set(key).delete(member)),
    zadd: async () => 1, zrangebyscore: async () => ["friend.example", "101010.pl"], zremrangebyscore: async () => 0, xrevrange: async () => [],
  };
}

const LISTS = { "suspend.csv": `#domain,#severity\n${BLOCKED},suspend\n`, "silence.csv": `#domain,#severity\n${LIMITED},silence\n` };
const SOURCES = JSON.stringify([
  { id: "blocks", url: "https://lists.example/suspend.csv", severity: "suspend" },
  { id: "limits", url: "https://lists.example/silence.csv", severity: "silence" },
]);

async function blockLists(options: { lists?: Record<string, string>; env?: Record<string, string>; redis?: ReturnType<typeof memoryRedis> } = {}) {
  const lists: Record<string, string> = options.lists ?? LISTS;
  const service = new FederationBlockService({
    redis: (options.redis ?? memoryRedis()) as unknown as BlockRedis,
    config: resolveFederationBlocklistConfig({ FEDERATION_BLOCKLIST_SOURCES: SOURCES, FEDERATION_BLOCKLISTS_REPORT_WINDOW_MINUTES: "0", ...options.env }),
    ownHosts: ["pod.example"],
    fetchImpl: (async (url: string) => new Response(lists[String(url).split("/").pop()!] ?? "", { status: 200 })) as unknown as typeof fetch,
  });
  await service.refresh();
  return service;
}

const wordScreen = (env: Record<string, string> = { CONTENT_TERMS_ALWAYS_REJECT: WORD }, redis: ReturnType<typeof memoryRedis> | null = null) =>
  new ContentTermScreen(new ContentTermFilter(resolveContentTermConfig(env)), redis as never);

const suspended = async (host: string) => isFederationSuspended(host);
const screen: ProfileScreen = { isDomainBlocked: async (host) => isExcludedFromDiscovery(host), isDomainSuspended: suspended };
const note = (host: string, content = "hello") => ({
  id: `https://${host}/notes/1`, type: "Note", attributedTo: `https://${host}/users/a`, content, to: ["https://www.w3.org/ns/activitystreams#Public"],
});
const create = (host: string, content?: string) => ({ id: `https://${host}/activities/1`, type: "Create", actor: `https://${host}/users/a`, object: note(host, content) });
const boost = (object: unknown) => ({ id: "https://friend.example/activities/2", type: "Announce", actor: "https://friend.example/users/b", object });
const FRIEND = "https://friend.example/users/b";

afterEach(() => resetFederationBlockSet());

describe("a blocked server, a limited server and a listed word at every way in", () => {
  let deps: InboundScreenDeps;
  let words: ContentTermScreen;
  beforeEach(async () => {
    await blockLists();
    words = wordScreen();
    deps = {
      isDomainBlocked: suspended, fetchActorDocument: async () => null,
      spamEvaluator: new SpamEvaluator(() => null, null, null, words),
    };
  });
  const arrives = async (activity: Record<string, unknown>, actorUri: string) =>
    (await screenInboundActivity(deps, { activity, actorUri, requestId: "t" }))?.by ?? "accepted";

  it("activities from other servers: posts, and boosts by someone on an open server", async () => {
    expect(await arrives(create(BLOCKED), `https://${BLOCKED}/users/a`)).toBe("server-block");
    expect(await arrives(create(`deep.${BLOCKED}`), `https://deep.${BLOCKED}/users/a`)).toBe("server-block");
    expect(await arrives({ type: "Follow", actor: `https://${BLOCKED}/users/a`, object: "https://pod.example/me" }, `https://${BLOCKED}/users/a`)).toBe("server-block");
    expect(await arrives(boost(`https://${BLOCKED}/notes/1`), FRIEND)).toBe("server-block");
    expect(await arrives(boost({ ...note("friend.example"), attributedTo: [{ id: `https://${BLOCKED}/users/a` }] }), FRIEND)).toBe("server-block");
    expect(await arrives(create("friend.example", `a ${WORD}`), FRIEND)).toBe("spam");
    expect(await arrives(create("friend.example", "a forbid\u200bden\u200bword"), FRIEND)).toBe("spam");
    // A limited server's posts still reach the people who follow its accounts.
    expect(await arrives(create(LIMITED), `https://${LIMITED}/users/a`)).toBe("accepted");
    expect(await arrives(boost("https://friend.example/notes/1"), FRIEND)).toBe("accepted");
    // However it is written: the types, the ids, a host with its closing dot, a post passed on inside its activity.
    for (const activity of [
      { ...boost(`https://${BLOCKED}/notes/1`), type: ["x", "as:Announce"] },
      boost({ "@id": `https://${BLOCKED}/notes/1` }),
      boost(`https://${BLOCKED}./notes/1`),
      boost({ ...create(BLOCKED), id: "https://friend.example/activities/3" }),
      { ...create("friend.example"), object: note(BLOCKED) },
      { "@type": ["https://www.w3.org/ns/activitystreams#Announce"], "https://www.w3.org/ns/activitystreams#object": [{ "@id": `https://${BLOCKED}/notes/1` }] },
    ]) expect(await arrives(activity, FRIEND), JSON.stringify(activity)).toBe("server-block");
    expect(await arrives(create(`${BLOCKED}.`), `https://${BLOCKED}./users/a`)).toBe("server-block");
    expect(await arrives(boost(Array.from({ length: 21 }, (_, n) => `https://friend.example/notes/${n}`)), FRIEND)).toBe("malformed");
  });

  it("activities delivered straight to a Pod, asked about by the Pod provider", async () => {
    const app = Fastify();
    let broken = false;
    const error = vi.fn();
    registerInboundScreenRoute(app, {
      sidecarToken: TOKEN, logger: { info: vi.fn(), error },
      screen: async (activity, actorUri, requestId) => {
        if (broken) throw new Error("redis down");
        return screenInboundActivity(deps, { activity, actorUri, requestId });
      },
    });
    const ask = async (activity: unknown, actorUri: string, token = TOKEN) => {
      const answer = await app.inject({ method: "POST", url: "/internal/mrf/screen", headers: { authorization: `Bearer ${token}` }, payload: { activity, actorUri } });
      return { status: answer.statusCode, body: answer.json() };
    };
    expect(await ask(create(BLOCKED), `https://${BLOCKED}/users/a`)).toEqual({ status: 200, body: { accepted: false, by: "server-block" } });
    expect(await ask(create("friend.example", WORD), FRIEND)).toEqual({ status: 200, body: { accepted: false, by: "spam" } });
    expect(await ask(create("friend.example"), FRIEND)).toEqual({ status: 200, body: { accepted: true } });
    expect((await ask(create("friend.example"), FRIEND, "wrong")).status).toBe(401);
    expect((await ask("text", FRIEND)).status).toBe(400);
    broken = true;
    expect((await ask(create("friend.example"), FRIEND)).status).toBe(503);
    expect(error).toHaveBeenCalledOnce();
    await app.close();
  });

  it("posts read by their address", async () => {
    expect(await words.refusesRead(note("friend.example", `<p>${WORD}</p>`))).toBe(true);
    expect(await words.refusesRead(note("friend.example"))).toBe(false);
    expect(await words.refusesRead({ type: "Person", summary: WORD })).toBe(false);
  });

  it("profiles and search: blocked never, limited only for whoever names the account", async () => {
    const actor = (host: string) => `https://${host}/users/a`;
    const profiles = new AccountProfiles({
      screen, appView: async () => ({ profiles: [
        { did: `did:plc:${"a".repeat(24)}`, handle: `someone.${BLOCKED}.ap.brid.gy` },
        { did: `did:plc:${"b".repeat(24)}`, handle: "someone.friend.example.ap.brid.gy" },
      ] }),
      ap: { fetch: async ({ url }) => ({ ok: true, body: { id: url, type: "Person", preferredUsername: "a", inbox: `${url}/inbox` }, finalUrl: url }) as never },
      cache: { get: async () => null, set: async () => "OK" } as never,
    });
    const [blocked, limited, open, copied, copiedOpen] = await profiles.read([
      actor(BLOCKED), actor(LIMITED), actor("friend.example"), `did:plc:${"a".repeat(24)}`, `did:plc:${"b".repeat(24)}`,
    ]);
    expect(blocked).toMatchObject({ ok: false, reason: "refused" });
    expect(limited).toMatchObject({ ok: true, profile: { limited: true } });
    expect(open).toMatchObject({ ok: true });
    expect((open as { profile: object }).profile).not.toHaveProperty("limited");
    expect(copied).toMatchObject({ ok: false, reason: "refused" });
    expect(copiedOpen).toMatchObject({ ok: true });

    const search = (typed: string, found: string) => new PeopleSearch({
      sources: [], apSources: [{ name: "index.example", search: async () => [actor(found)] }],
      content: { search: async () => ({ body: { hits: { hits: [] } } }) } as never,
      consent: { checkDid: vi.fn(), checkActor: async (id: string) => ({ ok: true, account: { protocol: "ap", actorUri: id, did: null, handle: "@a@x", displayName: null, avatarUrl: null, summary: null, featuredTags: [] } }) } as never,
      profiles, screen, appView: async () => { throw new Error("HTTP 400"); },
      ap: { fetch: async () => ({ ok: true, body: { subject: `acct:a@${found}`, links: [{ rel: "self", type: "application/activity+json", href: actor(found) }] } }) as never },
      cache: { get: async () => null, set: async () => "OK" } as never,
    }).search(typed, 5).then(({ accounts }) => accounts.map(({ actorUri }) => actorUri));
    expect(await search(`@a@${BLOCKED}`, BLOCKED)).toEqual([]);
    expect(await search("some words", BLOCKED)).toEqual([]);
    expect(await search(`@a@${LIMITED}`, LIMITED)).toEqual([actor(LIMITED)]);
    expect(await search("some words", LIMITED)).toEqual([]);
    expect(await search("some words", "friend.example")).toEqual([actor("friend.example")]);
  });

  it("suggestions, feeds, media and bridged copies", async () => {
    for (const host of [BLOCKED, LIMITED]) {
      expect(await screenRefuses(screen, `https://${host}/users/a`)).toBe(true);
      expect(await screenRefuses(screen, `did:plc:${"a".repeat(24)}`, undefined, { handle: `a.${host}.ap.brid.gy` })).toBe(true);
    }
    expect(rejectsFederationMedia(`https://${BLOCKED}/a.jpg`)).toBe(true);
    expect(isFederationLimited(`https://${LIMITED}/users/a`)).toBe(true);
    expect(bridgedHandleHost("some-one.social.blocked-server.social.ap.brid.gy")).toBe("social.blocked-server.social");
    expect(bridgedHandleHost("blocked-server.social.web.brid.gy")).toBe(BLOCKED);
    for (const other of ["alice.bsky.social", "ap.brid.gy", "x.ap.brid.gy", "", null]) expect(bridgedHandleHost(other)).toBeNull();
    expect(bridgedRecordHost({ bridgyOriginalUrl: `https://${BLOCKED}/@a/1` })).toBe(BLOCKED);
    expect(bridgedRecordHost({ text: "native" })).toBeNull();
  });

  it("the Pod provider and the apps, which ask for the blocks themselves", async () => {
    const app = Fastify();
    registerServerDomainBlockRoute(app, { sidecarToken: TOKEN, getStore: () => null });
    const answer = await app.inject({ method: "GET", url: "/internal/moderation/domain-blocks", headers: { authorization: `Bearer ${TOKEN}` } });
    expect(answer.json()).toMatchObject({
      domains: [BLOCKED], servers: { rejected: [], suspended: [{ domain: BLOCKED }], limited: [{ domain: LIMITED }] },
    });
    expect(answer.json().servers.allowed).toContain("threads.net");
    await app.close();
  });
});

describe("lists that are not at work are reported", () => {
  const lists = (blocks: FederationBlockService | null, words: ContentTermScreen | null) => {
    const logger = { info: vi.fn(), error: vi.fn() };
    return { logger, lists: new ListsInForce({ blocks: () => blocks, words: () => words, store: () => null, logger }) };
  };

  it("says so once when all is at work", async () => {
    const { lists: both, logger } = lists(await blockLists(), wordScreen());
    expect(await both.report()).toMatchObject({ ok: true, problems: [], serverBlocks: { suspend: 1, silence: 1, enforcing: true }, words: { enforced: 1 } });
    await both.check();
    await both.check();
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledOnce();
    expect(logger.info.mock.calls[0]![0]).toContain("1 servers blocked, 1 limited, 1 words kept out");
  });

  it("an empty block list, one list that never loaded, and blocks that aren't enforced", async () => {
    const empty = await blockLists({ lists: {} });
    expect(await empty.problems()).toContain("no server is blocked: the block lists are empty or did not load");
    const half = await blockLists({ lists: { "suspend.csv": LISTS["suspend.csv"] } });
    expect((await half.problems()).join()).toMatch(/^block list limits holds no servers/);
    const loaded = await blockLists();
    expect(await loaded.problems()).toEqual([]);
    resetFederationBlockSet();
    expect(await loaded.problems()).toEqual(["a listed server is not refused"]);
    expect(await (await blockLists({ env: { FEDERATION_BLOCKLISTS: "off" } })).problems()).toEqual([]);

    const { lists: both, logger } = lists(empty, wordScreen());
    await both.check();
    expect(logger.error.mock.calls[0]![0]).toContain("no server is blocked");
    const app = Fastify();
    registerListsInForceRoute(app, { sidecarToken: TOKEN, lists: both });
    const get = (token: string) => app.inject({ method: "GET", url: "/internal/moderation/lists-in-force", headers: { authorization: `Bearer ${token}` } });
    expect((await get("no")).statusCode).toBe(401);
    expect((await get(TOKEN)).statusCode).toBe(503);
    await app.close();
  });

  it("words that were there before and are gone, unless the operator turned the filter off or never had any", async () => {
    const redis = memoryRedis();
    expect(await wordScreen({}, redis).problems()).toEqual([]);
    expect(await wordScreen({ CONTENT_TERMS_ALWAYS_REJECT: "one, two", CONTENT_TERMS: "three" }, redis).problems()).toEqual([]);
    expect(await wordScreen({ CONTENT_TERMS: "three" }, redis).problems()).toEqual(["the list of words always kept out is empty and held 2 before"]);
    expect(await wordScreen({}, redis).problems()).toHaveLength(2);
    expect(await wordScreen({ CONTENT_TERMS_MODE: "off" }, redis).problems()).toEqual([]);
    // Every word moved to the other list: none is gone.
    expect(await wordScreen({ CONTENT_TERMS: "one, two, three" }, redis).problems()).toEqual([]);
  });
});

describe("lists as they ship", () => {
  it("block from the start, with lists set", () => {
    const config = resolveFederationBlocklistConfig({});
    expect(config.mode).toBe("enforce");
    expect(config.sources.filter((source) => source.mode !== "report" && source.severity === "suspend").map(({ id }) => id)).toEqual(["iftas-dni", "iftas-aud"]);
  });

  it("only count what Oliphant's retired tier 0 would block, until the operator turns it on", async () => {
    const counting = await blockLists();
    expect(isFederationSuspended("nixnet.social")).toBe(false);
    expect(counting.blockSet().matchWatched("nixnet.social")).toMatchObject({ severity: "suspend", sources: ["oliphant-tier0"] });
    expect(counting.blockSet().list().map(({ domain }) => domain)).toEqual([BLOCKED, LIMITED]);
    await counting.flushHits();

    const redis = memoryRedis();
    const on = await blockLists({ env: { FEDERATION_BLOCKLIST_OLIPHANT_TIER0: "suspend" }, redis });
    expect(isFederationSuspended("nixnet.social")).toBe(true);
    // Never blocked by a list, and held for review where someone here has a relationship.
    expect(isFederationSuspended("minds.com")).toBe(false);
    expect(isFederationSuspended("101010.pl")).toBe(false);
    expect((await on.status())["held"]).toMatchObject([{ domain: "101010.pl", sources: ["oliphant-tier0"] }]);

    // One setting takes it back at the next start, without waiting for the next refresh.
    const back = new FederationBlockService({
      redis: redis as unknown as BlockRedis, ownHosts: ["pod.example"],
      config: resolveFederationBlocklistConfig({ FEDERATION_BLOCKLIST_SOURCES: SOURCES, FEDERATION_BLOCKLIST_OLIPHANT_TIER0: "off" }),
      fetchImpl: (async (url: string) => new Response((LISTS as Record<string, string>)[String(url).split("/").pop()!])) as unknown as typeof fetch,
    });
    await back.start();
    await vi.waitFor(() => expect(isFederationSuspended("nixnet.social")).toBe(false));
    back.stop();
    expect(() => resolveFederationBlocklistConfig({ FEDERATION_BLOCKLIST_OLIPHANT_TIER0: "maybe" })).toThrow();
  });
});
