import { describe, expect, it, vi } from "vitest";
import { FedidevsPacks, ListedMembers, packsInPage } from "./Fedidevs.js";
import { packChangeFromActivity, packChangeFromDocument } from "./PackIndex.js";
import { PackSuggestions } from "./PackSuggestions.js";
import { RemoteStarterPackReader } from "../starter-packs/RemoteStarterPackReader.js";

const NOW = Date.parse("2027-01-01T12:00:00Z");
const PACK = "https://fedidevs.com/s/abc123/";
const MAKER = "https://masto.example/users/maker";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const member = (n: string) => `https://masto.example/users/${n}`;
const pack = (items: string[], more: object = {}) => ({
  "@context": "https://www.w3.org/ns/activitystreams", type: "Collection", id: PACK, name: "Gardeners", summary: "People who #garden",
  totalItems: items.length, items, attributedTo: MAKER, ...more,
});

/** Who is on masto.example: the profile, and the day of their last post. */
function setup(people: Record<string, { last?: string | null; count?: number; actor?: object }>, document: object = pack(Object.keys(people).map(member)), page = { html: `<a href="/s/abc123/">Gardeners</a>`, listed: true }) {
  const kept = new Map<string, string>();
  const fetch = vi.fn(async ({ url, accept }: { url: string; accept?: string }) => {
    const at = new URL(url);
    const answer = (body: unknown) => ({ ok: true as const, body, finalUrl: url });
    if (url === PACK) return answer(accept === "application/json" ? { published_at: page.listed ? "2026-12-30" : null } : document);
    const name = at.searchParams.get("acct") ?? at.pathname.split("/").pop()!;
    const person = people[name];
    if (!person) return { ok: false as const, status: 404, reason: "remote-status" };
    if (at.pathname !== "/api/v1/accounts/lookup") return answer({ id: member(name), type: "Person", preferredUsername: name, discoverable: true, indexable: false, ...person.actor });
    return person.last === undefined ? { ok: false as const, status: 429, reason: "rate-limited" } : answer({ id: "1", uri: member(name), last_status_at: person.last, statuses_count: person.count ?? 0 });
  });
  const cache = { get: async (key: string) => kept.get(key) ?? null, set: async (key: string, value: string) => kept.set(key, value) };
  const members = new ListedMembers({ ap: { fetch }, cache, now: () => NOW });
  const apply = vi.fn(async () => undefined);
  const info = vi.fn();
  const packs = new FedidevsPacks({
    ap: { fetch }, members, index: { apply }, cache, readPage: async () => page.html, pauseMs: 0, now: () => NOW, logger: { warn: vi.fn(), info },
  });
  return { kept, page, fetch, cache, members, packs, apply, info };
}
const active = { last: "2026-12-20" };

describe("packs on Fedidevs", () => {
  it("finds the packs its list links to, and no address with a question mark", () => {
    expect(packsInPage(`<a href="/s/abc/">a</a> <a href="/s/abc/">a</a> <a href="/s/de-f_1/">b</a> <a href="/s/x/?page=2">c</a> <a href="/starter-packs/?page=2">d</a> <a href="https://evil.example/s/x/">e</a>`))
      .toEqual(["https://fedidevs.com/s/abc/", "https://fedidevs.com/s/de-f_1/"]);
  });

  it("shows only people who want to be found, may be featured, and posted in the last 45 days", async () => {
    const { members, fetch, cache } = setup({
      fine: active, edge: { last: "2026-11-17" }, quiet: { last: "2026-11-16" }, never: { last: null },
      hidden: { ...active, actor: { discoverable: false } }, unsaid: { ...active, actor: { discoverable: undefined } },
      tagged: { ...active, actor: { summary: "<p>#NoBots</p>" } },
      asks: { ...active, actor: { interactionPolicy: { canFeature: { automaticApproval: [member("asks")] } } } },
      open: { ...active, actor: { interactionPolicy: { canFeature: { automaticApproval: [PUBLIC] } } } },
      unsure: {},
    });
    const keep = vi.spyOn(cache, "set");
    const answers: Record<string, string> = {};
    for (const name of ["fine", "edge", "quiet", "never", "hidden", "unsaid", "tagged", "asks", "open", "unsure", "gone"]) answers[name] = await members.check(member(name));
    expect(answers).toEqual({ fine: "ok", edge: "ok", quiet: "no", never: "no", hidden: "no", unsaid: "no", tagged: "no", asks: "no", open: "ok", unsure: "unknown", gone: "no" });
    const asked = fetch.mock.calls.length;
    await members.check(member("fine"));
    expect(fetch).toHaveBeenCalledTimes(asked);
    // Kept for an hour only, so that the rest of a pack gets its turn.
    expect(await members.check(member("unsure"))).toBe("unknown");
    expect(fetch).toHaveBeenCalledTimes(asked);
    expect((keep.mock.calls as unknown[][]).filter((call) => call[1] === "unknown")).toEqual([[expect.any(String), "unknown", "EX", 3600]]);
  });

  it("goes by the newest posts where a server doesn't say when someone last posted, as on Pixelfed", async () => {
    const outbox = (published: string | null) => ({ ...{ last: null, count: 7 }, actor: { outbox: `${member("box")}${published ?? "none"}` } });
    const { fetch, cache } = setup({ lately: outbox("2026-12-30"), long: outbox("2025-01-01"), unread: { last: null, count: 7 }, elsewhere: { last: null, count: 7, actor: { outbox: "https://other.example/outbox" } } });
    const ap = { fetch: vi.fn(async (request: { url: string; accept?: string }) => {
      const at = request.url.split("/box").pop()!;
      return request.url.includes("/box")
        ? { ok: true as const, finalUrl: request.url, body: { type: "OrderedCollection", totalItems: 7, first: { type: "OrderedCollectionPage", orderedItems: [{ type: "Create", published: "2024-05-01T00:00:00Z" }, { type: "Create", object: { published: `${at}T10:00:00Z` } }] } } }
        : fetch(request);
    }) };
    const members = new ListedMembers({ ap, cache, now: () => NOW });
    const answers = await Promise.all(["lately", "long", "unread", "elsewhere"].map((name) => members.check(member(name))));
    expect(answers).toEqual(["ok", "no", "unknown", "unknown"]);
    expect(ap.fetch.mock.calls.some(([{ url }]) => url.includes("other.example"))).toBe(false);
  });

  it("asks Bluesky about a bridged account, and leaves out one that hides from people who aren't signed in", async () => {
    const answer = async (consent: object, feed: unknown, more: object = {}) => {
      const did = `did:plc:${"b".repeat(24)}`;
      const uri = `https://bsky.brid.gy/ap/${did}`;
      const fetch = async () => ({ ok: true as const, finalUrl: uri, body: { id: uri, type: "Person", preferredUsername: "b.example", discoverable: true, ...more } });
      const bluesky = { consent: { checkDid: async () => consent }, appView: async () => feed };
      return new ListedMembers({ ap: { fetch }, cache: { get: async () => null, set: async () => undefined }, bluesky, now: () => NOW } as never).check(uri);
    };
    const feed = (...days: string[]) => ({ feed: days.map((day) => ({ post: { indexedAt: `${day}T00:00:00Z` } })) });
    expect(await answer({ ok: true }, feed("2023-01-01", "2026-12-30"))).toBe("ok");
    expect(await answer({ ok: true }, feed("2023-01-01"))).toBe("no");
    expect(await answer({ ok: true }, {})).toBe("unknown");
    expect(await answer({ ok: false, reason: "hidden_from_logged_out" }, feed("2026-12-30"))).toBe("no");
    expect(await answer({ ok: false, reason: "unreadable" }, feed("2026-12-30"))).toBe("unknown");
    expect(await answer({ ok: true }, feed("2026-12-30"), { discoverable: false })).toBe("no");
  });

  it("puts a pack in the index with the people who may be shown, and takes out one with too few", async () => {
    const enough = setup({ a: active, b: active, c: active, d: { last: "2025-01-01" } });
    await enough.packs.round();
    expect(enough.apply.mock.calls).toEqual([[{ kind: "upsert", pack: expect.objectContaining({ uri: PACK, curator: MAKER, name: "Gardeners", members: 3 }) }]]);
    expect(enough.info).toHaveBeenCalledWith("discovery: packs on Fedidevs", { packs: 1, again: 0, kept: 1, few: 0, gone: 0, failed: 0, members: 4, shown: 3, activeDays: 45 });
    const few = setup({ a: active, b: active, d: { last: "2025-01-01" } });
    await few.packs.round();
    expect(few.apply.mock.calls).toEqual([[{ kind: "remove", uri: PACK, by: MAKER }]]);
  });

  it("looks again at a pack that left the first page, and takes it out once its people or its maker did", async () => {
    for (const change of ["nothing", "quiet", "unlisted", "down"] as const) {
      const people: Parameters<typeof setup>[0] = { a: active, b: active, c: active };
      const { packs, apply, page, kept } = setup(people);
      await packs.round();
      apply.mockClear();
      page.html = "";
      for (const key of [...kept.keys()]) if (key.includes("listedmember")) kept.delete(key);
      if (change === "quiet") people["a"] = { last: "2025-01-01" };
      if (change === "unlisted") page.listed = false;
      if (change === "down") people["a"] = {};
      await packs.round();
      const kinds = (apply.mock.calls as unknown as [{ kind: string }][]).map(([{ kind }]) => kind);
      expect([change, kinds]).toEqual([change, { nothing: ["upsert"], quiet: ["remove"], unlisted: ["remove"], down: [] }[change]]);
      // One taken out isn't looked at again.
      apply.mockClear();
      await packs.round();
      if (change === "quiet" || change === "unlisted") expect(apply).not.toHaveBeenCalled();
    }
  });

  it("believes a maker elsewhere only from Fedidevs' own answer", () => {
    const document = pack([member("a")]);
    expect(packChangeFromDocument(document, MAKER, NOW)).toMatchObject({ kind: "upsert", pack: { uri: PACK, curator: MAKER } });
    expect(packChangeFromActivity({ type: "Update", actor: MAKER, to: PUBLIC, object: { ...document, type: "FeaturedCollection" } }, NOW)).toBeNull();
    expect(packChangeFromDocument({ ...document, id: "https://other.example/s/abc123/", type: "FeaturedCollection", discoverable: true }, MAKER, NOW)).toBeNull();
  });

  it("opens with the same people, and is refused where Fedidevs isn't read", async () => {
    const { fetch, cache, members } = setup({ a: active, b: { last: "2025-01-01" }, c: {} });
    const sets = { sadd: async () => 1, srem: async () => 1, smembers: async () => [], expire: async () => 1 };
    const read = (more: object) => new RemoteStarterPackReader({ cache: { ...cache, ...sets }, apFetch: fetch, ...more } as never).read(PACK);
    expect(await read({})).toMatchObject({ state: "refused" });
    expect(await read({ listedMember: members.check.bind(members) })).toMatchObject({
      state: "found", pack: { uri: PACK, curator: MAKER, name: "Gardeners", members: [{ id: member("a") }], complete: false },
    });
  });

  it("checks a bridged Bluesky account as the pack names it, before showing it under its own id", async () => {
    const did = `did:plc:${"a".repeat(24)}`;
    const bridged = `https://bsky.brid.gy/ap/${did}`;
    const { fetch, cache } = setup({}, pack([bridged]));
    const sets = { sadd: async () => 1, srem: async () => 1, smembers: async () => [], expire: async () => 1 };
    for (const [verdict, shown] of [["ok", [{ id: did }]], ["no", []]] as const) {
      const listedMember = vi.fn(async () => verdict);
      const read = await new RemoteStarterPackReader({ cache: { ...cache, ...sets, get: async () => null }, apFetch: fetch, listedMember } as never).read(PACK);
      expect(listedMember).toHaveBeenCalledWith(bridged);
      expect(read).toMatchObject({ state: "found", pack: { members: shown } });
    }
  });

  it("is found in search with its shown members, until its maker takes it off the list", async () => {
    for (const [published_at, found] of [["2026-12-30T00:00:00Z", 1], [null, 0]] as const) {
      const change = packChangeFromDocument(pack([member("a")]), MAKER, NOW);
      if (change?.kind !== "upsert") throw new Error("no pack");
      const remove = vi.fn(async () => undefined);
      const fetch = async ({ url, accept }: { url: string; accept?: string }) => ({ ok: true as const, finalUrl: url, body: accept === "application/json" ? { published_at } : pack(Array.from({ length: 9 }, (_, n) => member(`m${n}`))) });
      const suggestions = new PackSuggestions({
        index: { candidates: async () => [{ ...change.pack, members: 4 }], remove, correct: async () => undefined }, appView: async () => ({}), ap: { fetch },
        consent: { checkActor: async () => ({ ok: true, account: { handle: "maker@masto.example" } }) }, cache: { get: async () => null, set: async () => undefined },
      } as never);
      const { packs } = await suggestions.search("gardeners", 5);
      expect(packs).toHaveLength(found);
      if (found) expect(packs[0]).toMatchObject({ uri: PACK, members: 4, curatorHandle: "maker@masto.example" });
      expect(remove).toHaveBeenCalledTimes(1 - found);
    }
  });
});
