import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { parseMastodonBlockList, blockListHostname } from "./mastodonCsv.js";
import { FederationBlockSet } from "./FederationBlockSet.js";
import { FederationBlockService, type BlockRedis, FEDERATION_PEERS_KEY } from "./FederationBlockService.js";
import { resolveFederationBlocklistConfig, type FederationBlocklistConfig } from "./config.js";
import {
  isExcludedFromDiscovery,
  isFederationLimited,
  isFederationSuspended,
  notePeerDomain,
  rejectsFederationMedia,
  resetFederationBlockSet,
} from "./active.js";
import { inboundSignerHost } from "./signer-host.js";
import { federationBlockHosts } from "./hosts.js";
import { registerAdminPrivateOnlyGuard, registerFederationBlockAdminRoutes } from "./admin-routes.js";

/** The subset of ioredis the service uses, in memory. */
class FakeRedis {
  strings = new Map<string, string>();
  hashes = new Map<string, Map<string, string>>();
  sets = new Map<string, Set<string>>();
  zsets = new Map<string, Map<string, number>>();
  streams = new Map<string, Array<[string, string[]]>>();
  async get(key: string) {
    return this.strings.get(key) ?? null;
  }
  async set(key: string, value: string, ...args: unknown[]) {
    if (args.includes("NX") && this.strings.has(key)) return null;
    this.strings.set(key, value);
    return "OK";
  }
  async del(...keys: string[]) {
    let n = 0;
    for (const key of keys) {
      n += [this.strings, this.hashes, this.sets, this.zsets].some((m) => m.delete(key)) ? 1 : 0;
    }
    return n;
  }
  async incr(key: string) {
    const next = Number(this.strings.get(key) ?? 0) + 1;
    this.strings.set(key, String(next));
    return next;
  }
  private hash(key: string) {
    if (!this.hashes.has(key)) this.hashes.set(key, new Map());
    return this.hashes.get(key)!;
  }
  async hgetall(key: string) {
    return Object.fromEntries(this.hashes.get(key) ?? []);
  }
  async hset(key: string, field: string, value: string) {
    this.hash(key).set(field, value);
    return 1;
  }
  async hdel(key: string, field: string) {
    return this.hashes.get(key)?.delete(field) ? 1 : 0;
  }
  async hincrby(key: string, field: string, by: number) {
    const next = Number(this.hash(key).get(field) ?? 0) + by;
    this.hash(key).set(field, String(next));
    return next;
  }
  private set_(key: string) {
    if (!this.sets.has(key)) this.sets.set(key, new Set());
    return this.sets.get(key)!;
  }
  async smembers(key: string) {
    return [...(this.sets.get(key) ?? [])];
  }
  async sadd(key: string, ...members: string[]) {
    for (const m of members) this.set_(key).add(m);
    return members.length;
  }
  async srem(key: string, member: string) {
    return this.sets.get(key)?.delete(member) ? 1 : 0;
  }
  async zadd(key: string, score: number, member: string) {
    if (!this.zsets.has(key)) this.zsets.set(key, new Map());
    this.zsets.get(key)!.set(member, score);
    return 1;
  }
  async zrangebyscore(key: string, min: number, _max: string) {
    return [...(this.zsets.get(key) ?? [])].filter(([, s]) => s >= min).map(([m]) => m);
  }
  async zremrangebyscore(key: string, _min: number, max: number) {
    const z = this.zsets.get(key);
    if (!z) return 0;
    let n = 0;
    for (const [m, s] of z) if (s <= max) {
      z.delete(m);
      n++;
    }
    return n;
  }
  async xrevrange(key: string) {
    return this.streams.get(key) ?? [];
  }
}

const DNI = '"#domain","#severity","#reject_media","#reject_reports","#public_comment","#obfuscate"\n' +
  '"dni.invalid","suspend","TRUE","TRUE","canary","FALSE"\n' +
  '"bad.example.social","suspend","TRUE","TRUE","harassment, ""receipts""","FALSE"\n' +
  '"repl.co","suspend","TRUE","TRUE","","FALSE"\n' +
  '"threads.net","suspend","TRUE","TRUE","","FALSE"\n' +
  '"pe*r.example","suspend","TRUE","TRUE","","TRUE"\n';
const CARIAD = "#domain,#severity\nlimited.social,suspend\nbad.example.social,suspend\n";

function config(overrides: Partial<FederationBlocklistConfig> = {}): FederationBlocklistConfig {
  return {
    ...resolveFederationBlocklistConfig({}),
    sources: [
      { id: "dni", name: "DNI", url: "https://lists.example/dni.csv", severity: "suspend" },
      { id: "cariad", name: "CARIAD", url: "https://lists.example/cariad.csv", severity: "silence" },
    ],
    ...overrides,
  };
}

function fetchFrom(bodies: Record<string, string | number>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const body = Object.entries(bodies).find(([key]) => url.includes(key))?.[1];
    if (typeof body === "number") return new Response("nope", { status: body });
    return new Response(body ?? "", { status: body === undefined ? 404 : 200, headers: { "content-type": "text/csv" } });
  }) as typeof fetch;
}

afterEach(() => resetFederationBlockSet());

describe("Mastodon block-list CSV", () => {
  it("reads quoted headers and fields, skips canaries and obfuscated rows", () => {
    const parsed = parseMastodonBlockList(DNI);
    expect(parsed.rows.map((row) => row.domain)).toEqual(["bad.example.social", "repl.co", "threads.net"]);
    expect(parsed.rows[0]!.publicComment).toBe('harassment, "receipts"');
    expect(parsed.rows[0]!.rejectMedia).toBe(true);
    expect(parsed.skipped).toBe(2);
  });

  it("refuses text with no domain column", () => {
    expect(() => parseMastodonBlockList("<html>sign in</html>\n")).toThrow(/domain column/);
  });

  it("normalizes wildcards and refuses IPs and reserved names", () => {
    expect(blockListHostname("*.Spam.Social.")).toBe("spam.social");
    expect(blockListHostname("10.0.0.1")).toBeNull();
    expect(blockListHostname("cariad.invalid")).toBeNull();
  });
});

describe("FederationBlockSet", () => {
  const set = new FederationBlockSet({
    version: 1,
    compiledAt: "",
    allow: ["threads.net"],
    entries: [
      { domain: "bad.social", severity: "suspend", rejectMedia: true, sources: ["dni"], exactOnly: false },
      { domain: "repl.co", severity: "suspend", rejectMedia: true, sources: ["dni"], exactOnly: true },
      { domain: "threads.net", severity: "suspend", rejectMedia: true, sources: ["x"], exactOnly: false },
    ],
  });

  it("covers subdomains except for exact-only shared hosting", () => {
    expect(set.match("media.bad.social")?.domain).toBe("bad.social");
    expect(set.match("https://bad.social/users/x#main-key")?.domain).toBe("bad.social");
    expect(set.match("notbad.social")).toBeNull();
    expect(set.match("repl.co")?.domain).toBe("repl.co");
    expect(set.match("someone.repl.co")).toBeNull();
  });

  it("never lets a child's lighter entry weaken a parent's suspension", () => {
    const layered = new FederationBlockSet({
      version: 1,
      compiledAt: "",
      allow: [],
      entries: [
        { domain: "bad.social", severity: "suspend", rejectMedia: true, sources: ["dni"], exactOnly: false },
        { domain: "sub.bad.social", severity: "silence", rejectMedia: false, sources: ["cariad"], exactOnly: false },
      ],
    });
    expect(layered.match("x.sub.bad.social")).toMatchObject({ severity: "suspend", rejectMedia: true, domain: "bad.social" });
  });

  it("knows when a blocked domain has an allowed host under it", () => {
    const withException = new FederationBlockSet({
      version: 1,
      compiledAt: "",
      allow: ["safe.bad.social"],
      entries: [{ domain: "bad.social", severity: "suspend", rejectMedia: true, sources: ["dni"], exactOnly: false }],
    });
    expect(withException.hasAllowedSubdomain("bad.social")).toBe(true);
    expect(withException.match("safe.bad.social")).toBeNull();
    expect(withException.match("other.bad.social")?.severity).toBe("suspend");
  });

  it("lets the allow list win, subdomains included", () => {
    expect(set.match("www.threads.net")).toBeNull();
  });
});

describe("FederationBlockService", () => {
  it("merges lists, applies the allow list and opens a report window before enforcing", async () => {
    const redis = new FakeRedis();
    let now = Date.parse("2026-12-21T14:00:00Z");
    const service = new FederationBlockService({
      redis: redis as unknown as BlockRedis,
      config: config({ reportWindowMs: 30 * 60_000 }),
      ownHosts: ["pods.example"],
      fetchImpl: fetchFrom({ "dni.csv": DNI, "cariad.csv": CARIAD }),
      now: () => now,
    });
    await service.start();
    const result = await service.refresh();
    expect(result.ran).toBe(true);
    expect(result.counts).toEqual({ suspend: 2, silence: 1, held: 0 });
    // threads.net is on the default allow list; the most severe source wins for bad.example.social.
    expect(service.blockSet().match("threads.net")).toBeNull();
    expect(service.blockSet().match("bad.example.social")?.sources).toEqual(["dni", "cariad"]);

    // Report window: matched, counted, not enforced.
    expect(isFederationSuspended("bad.example.social")).toBe(false);
    // When the window ends, the review recompiles (the service's own timer does this in production).
    now += 30 * 60_000;
    await service.recompile();
    now += 2 * 60_000;
    expect(isFederationSuspended("x.bad.example.social")).toBe(true);
    expect(isFederationLimited("limited.social")).toBe(true);
    expect(isFederationSuspended("limited.social")).toBe(false);
    expect(isExcludedFromDiscovery("limited.social")).toBe(true);
    expect(rejectsFederationMedia("bad.example.social")).toBe(true);
    expect(rejectsFederationMedia("limited.social")).toBe(false);
    const report = (await service.report()) as { hits: Array<{ domain: string; outcome: string }> };
    expect(report.hits.some((hit) => hit.domain === "bad.example.social" && hit.outcome === "would-block")).toBe(true);
    expect(report.hits.some((hit) => hit.domain === "bad.example.social" && hit.outcome === "blocked")).toBe(true);
    service.stop();
  });

  it("holds a new block on a server we deliver to, until it is approved", async () => {
    const redis = new FakeRedis();
    const now = Date.now();
    await redis.zadd(FEDERATION_PEERS_KEY, now, "friends.bad.example.social");
    const service = new FederationBlockService({
      redis: redis as unknown as BlockRedis,
      config: config({ reportWindowMs: 0 }),
      ownHosts: [],
      fetchImpl: fetchFrom({ "dni.csv": DNI, "cariad.csv": CARIAD }),
      now: () => now,
    });
    await service.start();
    const result = await service.refresh();
    expect(result.newlyHeld).toEqual(["bad.example.social"]);
    expect(isFederationSuspended("bad.example.social")).toBe(false);
    expect(await service.approveHeld("bad.example.social")).toBe(true);
    expect(isFederationSuspended("bad.example.social")).toBe(true);
    // Approved once: the next refresh keeps it in force.
    await service.refresh();
    expect(isFederationSuspended("bad.example.social")).toBe(true);
    service.stop();
  });

  it("keeps a held block held after its relationship ages out, and reviews a block that returns", async () => {
    const redis = new FakeRedis();
    let now = Date.parse("2026-12-21T14:00:00Z");
    let body = DNI;
    const service = new FederationBlockService({
      redis: redis as unknown as BlockRedis,
      config: config({ reportWindowMs: 0, sources: [{ id: "dni", name: "DNI", url: "https://lists.example/dni.csv", severity: "suspend" }] }),
      ownHosts: [],
      fetchImpl: (async () => new Response(body)) as typeof fetch,
      now: () => now,
    });
    await redis.zadd(FEDERATION_PEERS_KEY, now, "bad.example.social");
    await service.start();
    expect((await service.refresh()).counts).toMatchObject({ held: 1 });
    now += 91 * 24 * 3_600_000;
    expect((await service.refresh()).counts).toMatchObject({ held: 1 });
    expect(isFederationSuspended("bad.example.social")).toBe(false);

    // Approved and in force, then dropped by the list, then a relationship forms, then it returns.
    expect(await service.approveHeld("bad.example.social")).toBe(true);
    expect(isFederationSuspended("bad.example.social")).toBe(true);
    body = DNI.replace('"bad.example.social","suspend","TRUE","TRUE","harassment, ""receipts""","FALSE"\n', "");
    await service.refresh();
    expect(isFederationSuspended("bad.example.social")).toBe(false);
    await redis.zadd(FEDERATION_PEERS_KEY, now, "bad.example.social");
    body = DNI;
    const returned = await service.refresh();
    expect(returned.newlyHeld).toEqual(["bad.example.social"]);
    expect(isFederationSuspended("bad.example.social")).toBe(false);
    service.stop();
  });

  it("does not hold a block whose only relationship is an allow-listed subdomain", async () => {
    const redis = new FakeRedis();
    const now = Date.now();
    const service = new FederationBlockService({
      redis: redis as unknown as BlockRedis,
      config: config({ reportWindowMs: 0, allow: ["safe.bad.example.social"] }),
      ownHosts: [],
      fetchImpl: fetchFrom({ "dni.csv": DNI, "cariad.csv": CARIAD }),
      now: () => now,
    });
    await redis.zadd(FEDERATION_PEERS_KEY, now, "safe.bad.example.social");
    await service.start();
    const result = await service.refresh();
    expect(result.newlyHeld).toEqual([]);
    expect(isFederationSuspended("x.bad.example.social")).toBe(true);
    expect(isFederationSuspended("safe.bad.example.social")).toBe(false);
    service.stop();
  });

  it("reviews a limit that becomes a suspension when it would cut a relationship", async () => {
    const redis = new FakeRedis();
    const now = Date.now();
    let dni = "#domain\nother.social\n";
    const service = new FederationBlockService({
      redis: redis as unknown as BlockRedis,
      config: config({ reportWindowMs: 0 }),
      ownHosts: [],
      fetchImpl: (async (input: string | URL | Request) =>
        new Response(String(input).includes("dni") ? dni : CARIAD)) as typeof fetch,
      now: () => now,
    });
    await service.start();
    await service.refresh();
    expect(isFederationLimited("limited.social")).toBe(true);
    await redis.zadd(FEDERATION_PEERS_KEY, now, "limited.social");
    dni = "#domain\nother.social\nlimited.social\n";
    expect((await service.refresh()).newlyHeld).toEqual(["limited.social"]);
    expect(isFederationSuspended("limited.social")).toBe(false);
    service.stop();
  });

  it("holds blocks for servers first seen during the report window before enforcing", async () => {
    const redis = new FakeRedis();
    let now = Date.parse("2026-12-21T14:00:00Z");
    const service = new FederationBlockService({
      redis: redis as unknown as BlockRedis,
      config: config({ reportWindowMs: 30 * 60_000 }),
      ownHosts: [],
      fetchImpl: fetchFrom({ "dni.csv": DNI, "cariad.csv": CARIAD }),
      now: () => now,
    });
    await service.start();
    await service.refresh();
    // A delivery in the window's last minute records its server (nothing is enforced yet, so it goes out).
    now += 29 * 60_000 + 30_000;
    notePeerDomain("bad.example.social");
    await new Promise((resolve) => setTimeout(resolve, 0));
    now -= 29 * 60_000 + 30_000;
    now += 30 * 60_000;
    await service.recompile();
    now += 2 * 60_000;
    expect(isFederationSuspended("bad.example.social")).toBe(false);
    expect(((await service.status()) as { counts: { held: number } }).counts.held).toBe(1);
    service.stop();
  });

  it("keeps a list's last good copy when the download fails or the list shrinks by half", async () => {
    const redis = new FakeRedis();
    const rows = Array.from({ length: 30 }, (_, i) => `s${i}.example.social,suspend`).join("\n");
    let body: string | number = `#domain,#severity\n${rows}\n`;
    const service = new FederationBlockService({
      redis: redis as unknown as BlockRedis,
      config: config({ reportWindowMs: 0, sources: [{ id: "dni", name: "DNI", url: "https://lists.example/dni.csv", severity: "suspend" }] }),
      ownHosts: [],
      fetchImpl: (async () => (typeof body === "number" ? new Response("", { status: body }) : new Response(body))) as typeof fetch,
    });
    await service.start();
    expect((await service.refresh()).counts?.suspend).toBe(30);
    body = 503;
    const failed = await service.refresh();
    expect(failed.sources[0]).toMatchObject({ ok: false, kept: true });
    expect(failed.counts?.suspend).toBe(30);
    body = "#domain\ns1.example.social\n";
    expect((await service.refresh()).counts?.suspend).toBe(30);
    service.stop();
  });

  it("opens the report window only once a list has arrived", async () => {
    const redis = new FakeRedis();
    let now = Date.parse("2026-12-21T14:00:00Z");
    let body: string | number = 503;
    const service = new FederationBlockService({
      redis: redis as unknown as BlockRedis,
      config: config({ reportWindowMs: 30 * 60_000, sources: [{ id: "dni", name: "DNI", url: "https://lists.example/dni.csv", severity: "suspend" },
        // A list that only reports, and comes with the server, doesn't count as one.
        { id: "watched", name: "Watched", url: "", domains: ["watched.social"], severity: "suspend", mode: "report" }] }),
      ownHosts: [],
      fetchImpl: (async () => (typeof body === "number" ? new Response("", { status: body }) : new Response(body))) as typeof fetch,
      now: () => now,
    });
    await service.start();
    await service.refresh();
    expect(await redis.get("federation:blocks:v1:enforce-after")).toBeNull();
    now += 6 * 3_600_000;
    body = DNI;
    await service.refresh();
    expect(isFederationSuspended("bad.example.social")).toBe(false);
    now += 30 * 60_000;
    await service.recompile();
    now += 2 * 60_000;
    expect(isFederationSuspended("bad.example.social")).toBe(true);
    service.stop();
  });

  it("runs an overdue window review at once after a restart, and enforces only once it ran", async () => {
    const redis = new FakeRedis();
    let now = Date.parse("2026-12-21T14:00:00Z");
    const make = () =>
      new FederationBlockService({
        redis: redis as unknown as BlockRedis,
        config: config({ reportWindowMs: 30 * 60_000 }),
        ownHosts: [],
        fetchImpl: fetchFrom({ "dni.csv": DNI, "cariad.csv": CARIAD }),
        now: () => now,
      });
    const first = make();
    await first.start();
    await first.refresh();
    first.stop();
    now += 40 * 60_000;
    const second = make();
    await second.start();
    // Past the window but the review hasn't run: not enforced until it does.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(isFederationSuspended("bad.example.social")).toBe(true);
    expect(await redis.get("federation:blocks:v1:window-reviewed")).not.toBeNull();
    second.stop();
  });

  it("applies a manual block at once, with no list data and no report window", async () => {
    const redis = new FakeRedis();
    const service = new FederationBlockService({
      redis: redis as unknown as BlockRedis,
      config: config({ reportWindowMs: 30 * 60_000, sources: [] }),
      ownHosts: [],
      fetchImpl: fetchFrom({}),
    });
    await service.start();
    await service.refresh();
    await service.blockManually("spammy.social", "suspend", "spam wave");
    expect(isFederationSuspended("a.spammy.social")).toBe(true);
    service.stop();
  });

  it("never blocks this server's own host, by list or by hand", async () => {
    const redis = new FakeRedis();
    const service = new FederationBlockService({
      redis: redis as unknown as BlockRedis,
      config: config({ reportWindowMs: 0 }),
      ownHosts: ["bad.example.social"],
      fetchImpl: fetchFrom({ "dni.csv": DNI, "cariad.csv": CARIAD }),
    });
    await service.start();
    await service.refresh();
    expect(service.blockSet().match("bad.example.social")).toBeNull();
    await expect(service.blockManually("example.social", "suspend")).rejects.toThrow(/own host/);
    service.stop();
  });
});

describe("edges", () => {
  it("reads the signer's host from either signature format", () => {
    expect(inboundSignerHost({ signature: 'keyId="https://Bad.Social/users/a#main-key",algorithm="rsa-sha256"' })).toBe("bad.social");
    expect(inboundSignerHost({ "signature-input": 'sig1=("@method");created=1;keyid="https://x.example/actor#k"' })).toBe("x.example");
    expect(inboundSignerHost({})).toBeNull();
  });

  it("finds own hosts, relay actors and relay feed servers", () => {
    const hosts = federationBlockHosts(
      { DOMAIN: "sidecar.example", AT_HANDLE_DOMAINS: ".pods.example", RAILWAY_PUBLIC_DOMAIN: "sidecar.up.railway.app" },
      ["https://relay.fedi.buzz/instance/fedizen.net", "https://relay.toot.io/actor"],
    );
    expect(hosts.ownHosts).toEqual(expect.arrayContaining(["sidecar.example", "pods.example", "relay.fedi.buzz", "relay.toot.io"]));
    expect(hosts.relayFeedHosts).toEqual(["fedizen.net"]);
    expect(hosts.publicHosts).toEqual(["sidecar.example", "sidecar.up.railway.app"]);
  });

  it("answers admin routes on the private address only, with the token", async () => {
    const redis = new FakeRedis();
    const service = new FederationBlockService({
      redis: redis as unknown as BlockRedis,
      config: config(),
      ownHosts: [],
      fetchImpl: fetchFrom({}),
    });
    const app = Fastify();
    registerAdminPrivateOnlyGuard(app, ["sidecar.example"], false);
    registerFederationBlockAdminRoutes(app, { service, adminToken: "t0ken" });
    const ok = await app.inject({ method: "GET", url: "/internal/admin/federation-blocks", headers: { host: "fedify-sidecar.railway.internal:8080", authorization: "Bearer t0ken" } });
    expect(ok.statusCode).toBe(200);
    const publicHost = await app.inject({ method: "GET", url: "/internal/admin/federation-blocks", headers: { host: "sidecar.example", authorization: "Bearer t0ken" } });
    expect(publicHost.statusCode).toBe(404);
    const spoofed = await app.inject({ method: "GET", url: "/internal/admin/federation-blocks", headers: { host: "sidecar.example", "x-forwarded-host": "internal", authorization: "Bearer t0ken" } });
    expect(spoofed.statusCode).toBe(404);
    const noToken = await app.inject({ method: "GET", url: "/internal/admin/federation-blocks", headers: { host: "fedify-sidecar.railway.internal" } });
    expect(noToken.statusCode).toBe(401);
    await app.close();
  });
});
