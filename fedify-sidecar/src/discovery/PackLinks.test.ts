import { describe, expect, it, vi } from "vitest";
import { mayBePack, PackLinks } from "./PackLinks.js";

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const PAGE = "https://loops.example/starter-kits/eAaAZQwIAC/popular-creators";
const ID = "https://loops.example/ap/kit/12";
const MAKER = "https://loops.example/ap/users/3";
const kit = (overrides: object = {}) => ({ id: ID, type: "FeaturedCollection", attributedTo: MAKER, name: "Popular Creators", discoverable: true, sensitive: false, totalItems: 9, ...overrides });
const post = (content: string, overrides: object = {}, type = "Create") => ({ type, object: { type: "Note", to: [PUBLIC], content, ...overrides } });
const link = (href: string) => `<p>Look <a href="${href}">here</a></p>`;

function setup(answers: Record<string, object | number | string> = { [PAGE]: kit(), [ID]: kit() }, kits?: { uri: string }[]) {
  const kept = new Map<string, string>();
  const apply = vi.fn(async () => undefined);
  let time = 1;
  const fetch = vi.fn(async ({ url }: { url: string }) => {
    const answer = answers[url] ?? 404;
    // A word: refused on this side, which has a status of its own too.
    if (typeof answer === "string") return { ok: false as const, status: 403, reason: answer };
    return typeof answer === "number" ? { ok: false as const, status: [403, 404, 410].includes(answer) ? answer : 502, reason: "remote-status", remoteStatus: answer } : { ok: true as const, body: answer, finalUrl: url };
  });
  const info = vi.fn();
  const links = new PackLinks({
    ap: { fetch }, index: { apply }, now: () => time, logger: { warn: vi.fn(), info },
    cache: { get: async (key) => kept.get(key) ?? null, set: async (key, value) => kept.set(key, value) },
    ...(kits ? { kits: { list: async () => kits } } : {}),
  });
  return { links, apply, fetch, kept, info, later: (ms: number) => { time += ms; } };
}

/** A post's commit blocks as far as the scan reads them: the CBOR text key "uri" and its text. */
function blocks(uri: string): Uint8Array {
  const text = Buffer.from(uri);
  return Buffer.concat([Buffer.from([0x63, 0x75, 0x72, 0x69, 0x78, text.length]), text]);
}

describe("packs found by the links people share", () => {
  it("indexes a Loops kit linked in a public post of either network, read once", async () => {
    for (const see of [(l: PackLinks) => l.observeActivity(post(link(PAGE))), (l: PackLinks) => l.observeBlocks(blocks(PAGE))]) {
      const { links, apply, fetch } = setup();
      see(links);
      see(links);
      await links.settled();
      see(links);
      await links.settled();
      expect(fetch.mock.calls.map(([asked]) => asked.url)).toEqual([PAGE, ID]);
      expect(apply).toHaveBeenCalledTimes(1);
      expect(apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "upsert", pack: expect.objectContaining({ uri: ID, curator: MAKER, members: 9 }) }));
    }
  });

  it("counts what came of the links, so that no pack can be told from a failed read", async () => {
    const other = "https://masto.example/collections/116784146949292427";
    const busy = "https://busy.example/collections/116784146949292427";
    const blocked = "https://blocked.example/collections/116784146949292427";
    const { links, info } = setup({ [PAGE]: kit(), [ID]: kit(), [other]: 403, [busy]: 429, [blocked]: "domain-blocked" });
    links.observeBlocks(blocks("https://news.example/story"));
    links.observeActivity(post(link(PAGE)));
    for (const page of [other, busy, blocked]) links.observeActivity(post(link(page)));
    await links.settled();
    info.mockClear();
    links.report();
    expect(info).toHaveBeenCalledWith("discovery: links to packs", { at: 1, ap: 4, links: 4, listed: 0, read: 4, kept: 1, refused: { http_403: 1, http_429: 1, "domain-blocked": 1 } });
    links.report();
    expect(info).toHaveBeenLastCalledWith("discovery: links to packs", { at: 0, ap: 0, links: 0, listed: 0, read: 0, kept: 0, refused: {} });
  });

  it("knows a pack by the shape of its address", () => {
    for (const page of [PAGE, ID, "https://pixelfed.example/kits/1039529066175075479", "https://masto.example/collections/116784146949292427"]) expect(mayBePack(page)).toBe(true);
    for (const page of ["https://shop.example/collections/42", "https://shop.example/collections/summer", "https://loops.example/api/v1/starter-kits/browse", "http://loops.example/ap/kit/12", "https://loops.example/starter-kits/browse"]) {
      expect(mayBePack(page)).toBe(false);
    }
  });

  it("looks at public posts only, without a no-search tag", async () => {
    const { links, fetch } = setup();
    links.observeActivity(post(link(PAGE), { to: [`${MAKER}/followers`] }));
    links.observeActivity(post(link(PAGE), { tag: [{ type: "Hashtag", name: "#nosearch" }] }));
    links.observeActivity(post(link(PAGE), {}, "Announce"));
    links.observeActivity(null);
    links.observeBlocks("nothing");
    await links.settled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("takes out one that isn't discoverable, and leaves alone what is no pack or names another server", async () => {
    const hidden = setup({ [PAGE]: kit(), [ID]: kit({ discoverable: undefined }) });
    hidden.links.observeActivity(post(link(PAGE)));
    await hidden.links.settled();
    expect(hidden.apply).toHaveBeenCalledWith({ kind: "remove", uri: ID, by: MAKER });
    for (const answer of [kit({ id: "https://other.example/ap/kit/12" }), kit({ id: PAGE, attributedTo: "https://other.example/u" }), kit({ id: PAGE, type: "Note" }), 404]) {
      const { links, apply } = setup({ [PAGE]: answer });
      links.observeActivity(post(link(PAGE)));
      await links.settled();
      expect(apply).not.toHaveBeenCalled();
    }
  });

  it("stops at its hourly allowance, and goes on in the next hour", async () => {
    const { links, fetch, later } = setup({});
    const share = (n: number) => links.observeActivity(post(link(`https://loops.example/starter-kits/kit-${n}/name`)));
    for (let n = 0; n < 150; n += 1) share(n);
    await links.settled();
    expect(fetch).toHaveBeenCalledTimes(120);
    later(60 * 60 * 1000);
    share(149);
    await links.settled();
    expect(fetch).toHaveBeenCalledTimes(121);
  });

  it("puts Loops' own list in the same index where it may be read", async () => {
    const { links, apply } = setup({ [ID]: kit() }, [{ uri: ID }]);
    links.start();
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    links.stop();
  });
});
