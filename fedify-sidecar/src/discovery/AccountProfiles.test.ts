import { describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import type { ApReader, DiscoveryCache } from "./AccountConsent.js";
import { AccountProfiles } from "./AccountProfiles.js";
import { registerDiscoveryRoutes } from "./routes.js";

function memoryCache(): DiscoveryCache & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => { store.set(key, value); return "OK"; },
  };
}

function apReader(documents: Record<string, unknown>, failing = new Set<string>()): ApReader & { fetch: ReturnType<typeof vi.fn> } {
  return {
    fetch: vi.fn(async ({ url }: { url: string }) => {
      if (failing.has(url)) return { ok: false as const, status: 503, reason: "remote-status" };
      return url in documents ? { ok: true as const, body: documents[url], finalUrl: url } : { ok: false as const, status: 404, reason: "remote-status" };
    }),
  };
}

const ADA = "https://masto.example/users/ada";
const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const DID2 = "did:plc:bcdefghijklmnopqrstuvwxy";

describe("account profiles for listed accounts", () => {
  it("reads actors from their server and Bluesky accounts from the AppView, in the order asked", async () => {
    const ap = apReader({
      // Not indexable and no consent asked: a pack already names this account.
      [ADA]: { id: ADA, type: "Person", preferredUsername: "ada", name: "<b>Ada</b>", summary: "<p>Maths</p>", icon: { url: "https://masto.example/a.png" } },
    });
    const appView = vi.fn(async (_method: string, params: Record<string, string | string[]>) => ({
      profiles: (params["actors"] as string[]).filter((did) => did === DID).map((did) => ({
        did, handle: "ada.bsky.social", displayName: "Ada <3", avatar: "https://cdn.bsky.app/a.jpg", description: "1 < 2",
      })),
    }));
    const profiles = new AccountProfiles({ ap, appView, cache: memoryCache() });
    const answers = await profiles.read([DID, ADA, DID2, "https://masto.example/users/gone"]);
    expect(answers).toEqual([
      { ok: true, profile: { protocol: "at", id: DID, handle: "ada.bsky.social", displayName: "Ada <3", avatarUrl: "https://cdn.bsky.app/a.jpg", summary: "1 < 2" } },
      { ok: true, profile: { protocol: "ap", id: ADA, handle: "@ada@masto.example", displayName: "Ada", avatarUrl: "https://masto.example/a.png", summary: "Maths" } },
      { ok: false, id: DID2, reason: "gone" },
      { ok: false, id: "https://masto.example/users/gone", reason: "gone" },
    ]);
    expect(appView).toHaveBeenCalledTimes(1);
    expect(appView.mock.calls[0]![1]).toEqual({ actors: [DID, DID2] });
  });

  it("says which accounts are groups", async () => {
    const ap = apReader({ [ADA]: { id: ADA, type: "Group", preferredUsername: "gardening" } });
    const [answer] = await new AccountProfiles({ ap, appView: async () => ({ profiles: [] }), cache: memoryCache() }).read([ADA]);
    expect(answer).toMatchObject({ ok: true, profile: { handle: "@gardening@masto.example", group: true } });
  });

  it("keeps what it read, but not a failure, and asks the AppView 25 at a time", async () => {
    const cache = memoryCache();
    const failing = new Set([ADA]);
    const ap = apReader({ [ADA]: { id: ADA, type: "Person", preferredUsername: "ada" } }, failing);
    const dids = Array.from({ length: 30 }, (_, i) => `did:plc:${String(i).padStart(2, "0")}cdefghijklmnopqrstuv`);
    const appView = vi.fn(async (_m: string, params: Record<string, string | string[]>) => ({
      profiles: (params["actors"] as string[]).map((did) => ({ did, handle: "x.bsky.social" })),
    }));
    const profiles = new AccountProfiles({ ap, appView, cache });
    const first = await profiles.read([ADA, ...dids]);
    expect(first[0]).toEqual({ ok: false, id: ADA, reason: "unreadable" });
    expect(appView).toHaveBeenCalledTimes(2);
    failing.clear();
    const second = await profiles.read([ADA, ...dids]);
    expect(second[0]).toMatchObject({ ok: true, profile: { handle: "@ada@masto.example" } });
    // The Bluesky accounts came from what was kept.
    expect(appView).toHaveBeenCalledTimes(2);
    expect(ap.fetch).toHaveBeenCalledTimes(2);
  });

  it("refuses a document that is not the actor asked for, or not an actor", async () => {
    const OTHER = "https://masto.example/users/bob";
    const SAME_SERVER = "https://masto.example/users/carol";
    const ap: ApReader = {
      fetch: vi.fn(async ({ url }: { url: string }) =>
        url === OTHER
          ? { ok: true as const, body: { id: "https://evil.example/users/bob", type: "Person" }, finalUrl: OTHER }
          : url === SAME_SERVER
            // Another account on the same server (a redirect, or the wrong document): not this one's profile.
            ? { ok: true as const, body: { id: "https://masto.example/users/eve", type: "Person", preferredUsername: "eve" }, finalUrl: "https://masto.example/users/eve" }
            : { ok: true as const, body: { id: url, type: "Note" }, finalUrl: url }),
    };
    const cache = memoryCache();
    const profiles = new AccountProfiles({ ap, appView: vi.fn(), cache });
    expect(await profiles.read([OTHER, ADA, SAME_SERVER])).toEqual([
      { ok: false, id: OTHER, reason: "unreadable" },
      { ok: false, id: ADA, reason: "unreadable" },
      { ok: false, id: SAME_SERVER, reason: "unreadable" },
    ]);
    expect(cache.store.size).toBe(0);
  });

  it("applies this server's blocks and rules to every answer, a kept one included", async () => {
    const ap = apReader({ [ADA]: { id: ADA, type: "Person", preferredUsername: "ada" } });
    const appView = vi.fn(async () => ({ profiles: [{ did: "did:web:blocked.example", handle: "x.blocked.example" }] }));
    const blocked = new Set<string>();
    let rulesDown = false;
    const screen = {
      isDomainBlocked: vi.fn(async (host: string) => blocked.has(host)),
      isSubjectRefused: vi.fn(async () => { if (rulesDown) throw new Error("store down"); return false; }),
    };
    const profiles = new AccountProfiles({ ap, appView, cache: memoryCache(), screen });
    expect((await profiles.read([ADA]))[0]).toMatchObject({ ok: true });
    blocked.add("masto.example");
    blocked.add("blocked.example");
    expect(await profiles.read([ADA, "did:web:blocked.example"])).toEqual([
      { ok: false, id: ADA, reason: "refused" },
      { ok: false, id: "did:web:blocked.example", reason: "refused" },
    ]);
    // Read once only: the second answer for Ada came from what was kept, and was still refused.
    expect(ap.fetch).toHaveBeenCalledTimes(1);
    // A did:web whose host cannot be decoded is refused on its own; the rest still get their answers.
    blocked.clear();
    expect(await profiles.read(["did:web:bad%zz.example", ADA])).toEqual([
      { ok: false, id: "did:web:bad%zz.example", reason: "refused" },
      expect.objectContaining({ ok: true }),
    ]);
    // A port is not part of the domain that is blocked.
    const PORTED = "https://masto.example:8443/users/ada";
    blocked.add("masto.example");
    expect((await profiles.read([PORTED]))[0]).toEqual({ ok: false, id: PORTED, reason: "refused" });
    blocked.clear();
    rulesDown = true;
    expect((await profiles.read([ADA]))[0]).toEqual({ ok: false, id: ADA, reason: "refused" });
  });

  it("reads an actor URI with a query, and answers an id it does not take as invalid", async () => {
    const QUERY = "https://masto.example/actor?id=7";
    const ap = apReader({ [QUERY]: { id: QUERY, type: "Person", preferredUsername: "seven" } });
    const profiles = new AccountProfiles({ ap, appView: vi.fn(), cache: memoryCache(), screen: { isDomainBlocked: async () => false } });
    expect(await profiles.read([QUERY, "ftp://x"])).toEqual([
      { ok: true, profile: expect.objectContaining({ id: QUERY, handle: "@seven@masto.example" }) },
      { ok: false, id: "ftp://x", reason: "invalid" },
    ]);
  });

  it("answers every Bluesky account as unreadable when the AppView is down", async () => {
    const appView = vi.fn(async () => { throw new Error("down"); });
    const profiles = new AccountProfiles({ ap: apReader({}), appView, cache: memoryCache() });
    expect(await profiles.read([DID])).toEqual([{ ok: false, id: DID, reason: "unreadable" }]);
  });

  it("is served at /internal/discovery/profiles with the sidecar token", async () => {
    const app = Fastify();
    const read = vi.fn(async (ids: string[]) => ids.map((id) => ({ ok: false, id, reason: "gone" })));
    registerDiscoveryRoutes(app, { sidecarToken: "secret", suggestions: { suggest: vi.fn(), consent: {}, profiles: { read } } as any });
    const post = (headers: Record<string, string>, payload: unknown) =>
      app.inject({ method: "POST", url: "/internal/discovery/profiles", headers, payload: payload as any });
    const auth = { authorization: "Bearer secret" };
    expect((await post({}, { accounts: [DID] })).statusCode).toBe(401);
    expect((await post(auth, { accounts: [] })).statusCode).toBe(400);
    expect((await post(auth, { accounts: [42] })).statusCode).toBe(400);
    // An actor URI with a query is an account like any other, and one odd id costs the others nothing.
    const mixed = await post(auth, { accounts: ["https://a.example/actor?id=7", "ftp://x"] });
    expect(mixed.statusCode).toBe(200);
    expect(read).toHaveBeenLastCalledWith(["https://a.example/actor?id=7", "ftp://x"]);
    expect((await post(auth, { accounts: Array.from({ length: 51 }, () => DID) })).statusCode).toBe(400);
    const ok = await post(auth, { accounts: [DID, ADA] });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ profiles: [{ ok: false, id: DID, reason: "gone" }, { ok: false, id: ADA, reason: "gone" }] });
    await app.close();
  });
});
