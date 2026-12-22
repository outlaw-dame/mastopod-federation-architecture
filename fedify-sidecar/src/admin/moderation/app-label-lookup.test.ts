import { generateKeyPairSync } from "node:crypto";
import { Readable } from "node:stream";
import Fastify from "fastify";
import type { Dispatcher } from "undici";
import { describe, expect, it, vi } from "vitest";
import { AppLabelLookup, parseLabelSubject, parseLabelerDids } from "./app-label-lookup.js";
import { HttpAtRemoteRepoReader, AtRemoteRepoError } from "../../at-adapter/blocks/AtRemoteRepoReader.js";
import { LabelerDefinitionsReader, labelerReadConcurrencyFor, parseLabelerPolicies } from "./app-labeler-definitions.js";
import { registerAppLabelRoutes } from "./app-label-routes.js";
import { readLabelQueryPage } from "./external-label-snapshot.js";
import { createAtLabelEmitter } from "./label-emitter.js";
import type { LabelerAuthority } from "./labeler-authority.js";
import { InMemoryModerationBridgeStore } from "./store.memory.js";
import type { AtLabel } from "./types.js";

const BSKY = "did:plc:ar7c4by46qjdydhdevvrndac";
const BLACKSKY = "did:plc:d2mkddsbmnrgr3domzg5qexf";
const AUTHOR = "did:plc:abcdefghijklmnopqrstuvwx";
const POST = `at://${AUTHOR}/app.bsky.feed.post/3kpost`;
const CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const NOW = Date.parse("2026-12-22T12:00:10.000Z");
const TOKEN = "sidecar-token-for-tests";

function fixture(did: string, at = () => new Date(NOW - 5_000).toISOString()) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const emitter = createAtLabelEmitter(new InMemoryModerationBridgeStore(), {
    labelerDid: did,
    signingKeyHex: Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url").toString("hex"),
    now: at,
  });
  const authority: LabelerAuthority = {
    did, keyId: `${did}#atproto_label`, key: publicKey, publicKeyMultibase: "fixture", endpoint: `https://${did.slice(8, 14)}.labeler.example`,
  };
  return { emitter, authority };
}
function wire(label: AtLabel) {
  return { ...label, sig: { $bytes: Buffer.from(label.sig as unknown as Uint8Array).toString("base64") } };
}
function response(value: unknown) {
  const body = Readable.from([Buffer.from(JSON.stringify(value))]);
  return { statusCode: 200, headers: { "content-type": "application/json" }, body } as unknown as Dispatcher.ResponseData;
}
function subjects(...uris: string[]) {
  return uris.map((uri) => parseLabelSubject(uri)!);
}

describe("app label lookup", () => {
  it("returns verified labels per subject; a later negation cancels and an expired label is dropped", async () => {
    let instant = new Date(NOW - 9_000).toISOString();
    const a = fixture(BSKY, () => instant);
    const porn = wire(await a.emitter.emit({ uri: POST, val: "porn" }));
    const spam = wire(await a.emitter.emit({ uri: AUTHOR, val: "spam" }));
    const old = wire(await a.emitter.emit({ uri: POST, val: "rude", exp: new Date(NOW - 1_000).toISOString() }));
    instant = new Date(NOW - 8_000).toISOString();
    const negSpam = wire(await a.emitter.negate(AUTHOR, "spam"));
    const request = vi.fn(async (url: string | URL) => {
      const parsed = new URL(url);
      expect(parsed.pathname).toBe("/xrpc/com.atproto.label.queryLabels");
      expect(parsed.searchParams.getAll("sources")).toEqual([BSKY]);
      expect(parsed.searchParams.getAll("uriPatterns")).toEqual([POST, AUTHOR]);
      // Ozone sends a cursor with every non-empty page.
      return response({ cursor: "41", labels: [porn, spam, old, negSpam] });
    });
    const lookup = new AppLabelLookup({ resolve: async () => a.authority, request, now: () => NOW });
    const answer = await lookup.query(subjects(POST, AUTHOR), [BSKY]);
    expect(answer.labelers).toEqual([{ did: BSKY, status: "ok" }]);
    expect(answer.subjects[0]).toMatchObject({ uri: POST, unavailable: [], labels: [{ src: BSKY, uri: POST, val: "porn" }] });
    expect(answer.subjects[0]!.labels).toHaveLength(1);
    expect(answer.subjects[1]).toMatchObject({ uri: AUTHOR, labels: [], unavailable: [], selfLabels: null });
  });

  it("serves repeat lookups from the cache and drops a label that expires while cached", async () => {
    let clock = NOW;
    const a = fixture(BSKY);
    const soon = wire(await a.emitter.emit({ uri: POST, val: "graphic-media", exp: new Date(NOW + 5_000).toISOString() }));
    const request = vi.fn(async () => response({ labels: [soon] }));
    const resolve = vi.fn(async () => a.authority);
    const lookup = new AppLabelLookup({ resolve, request, now: () => clock });
    expect((await lookup.query(subjects(POST), [BSKY])).subjects[0]!.labels).toHaveLength(1);
    expect((await lookup.query(subjects(POST), [BSKY])).subjects[0]!.labels).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(1);
    clock = NOW + 10_000;
    expect((await lookup.query(subjects(POST), [BSKY])).subjects[0]!.labels).toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
    clock = NOW + 120_000; // past the cache TTL: read again
    await lookup.query(subjects(POST), [BSKY]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenCalledTimes(1); // DID document cached for 5 minutes
  });

  it("keeps the cache bounded", async () => {
    const a = fixture(BSKY);
    const lookup = new AppLabelLookup({
      resolve: async () => a.authority, request: async () => response({ labels: [] }), now: () => NOW, maxCacheEntries: 100,
    });
    const many = Array.from({ length: 100 }, (_, i) => `at://${AUTHOR}/app.bsky.feed.post/p${i}`);
    await lookup.query(subjects(...many), [BSKY]);
    await lookup.query(subjects(...many.map((uri) => `${uri}x`)), [BSKY]);
    expect(lookup.cachedEntries).toBe(100);
  });

  it("asks in chunks of 25 subjects", async () => {
    const a = fixture(BSKY);
    const request = vi.fn(async () => response({ labels: [] }));
    const lookup = new AppLabelLookup({ resolve: async () => a.authority, request, now: () => NOW });
    const many = Array.from({ length: 60 }, (_, i) => `at://${AUTHOR}/app.bsky.feed.post/p${i}`);
    const answer = await lookup.query(subjects(...many), [BSKY]);
    expect(request).toHaveBeenCalledTimes(3);
    expect(answer.subjects.every((subject) => subject.unavailable.length === 0)).toBe(true);
  });

  it("answers within its time budget when a labeler hangs, and backs off from it", async () => {
    const a = fixture(BSKY), b = fixture(BLACKSKY);
    const label = wire(await b.emitter.emit({ uri: POST, val: "nudity" }));
    const request = vi.fn(async (url: string | URL, _options: unknown, signal?: AbortSignal) => {
      if (new URL(url).searchParams.get("sources") === BLACKSKY) return response({ labels: [label] });
      return new Promise<Dispatcher.ResponseData>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const lookup = new AppLabelLookup({
      resolve: async (did) => (did === BSKY ? a.authority : b.authority), request, now: () => NOW, requestBudgetMs: 50,
    });
    const started = Date.now();
    const answer = await lookup.query(subjects(POST), [BSKY, BLACKSKY]);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(answer.labelers).toEqual([{ did: BSKY, status: "timeout" }, { did: BLACKSKY, status: "ok" }]);
    expect(answer.subjects[0]).toMatchObject({ labels: [{ src: BLACKSKY, val: "nudity" }], unavailable: [BSKY] });
    const calls = request.mock.calls.length;
    const again = await lookup.query(subjects(POST), [BSKY, BLACKSKY]);
    expect(again.labelers[0]).toEqual({ did: BSKY, status: "backoff" });
    expect(request.mock.calls.length).toBe(calls);
  });

  it("does not back off from a labeler that never got a turn before the budget ran out", async () => {
    // Five labelers, four read at a time: the four hang, so the fifth never starts.
    const dids = ["a", "b", "c", "d", "e"].map((letter) => `did:plc:${letter.repeat(24)}`);
    const fixtures = new Map(dids.map((did) => [did, fixture(did)]));
    const last = dids[4]!;
    const label = wire(await fixtures.get(last)!.emitter.emit({ uri: POST, val: "nudity" }));
    const request = vi.fn(async (url: string | URL, _options: unknown, signal?: AbortSignal) => {
      if (new URL(url).searchParams.get("sources") === last) return response({ labels: [label] });
      return new Promise<Dispatcher.ResponseData>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const lookup = new AppLabelLookup({
      resolve: async (did) => fixtures.get(did)!.authority, request, now: () => NOW, requestBudgetMs: 50,
    });
    const first = await lookup.query(subjects(POST), dids);
    expect(first.labelers.map((entry) => entry.status)).toEqual(["timeout", "timeout", "timeout", "timeout", "timeout"]);
    expect(request.mock.calls.some(([url]) => new URL(url as string).searchParams.get("sources") === last)).toBe(false);
    // The four slow ones are backed off; the one that never got a turn is read now.
    const again = await lookup.query(subjects(POST), dids);
    expect(again.labelers.map((entry) => entry.status)).toEqual(["backoff", "backoff", "backoff", "backoff", "ok"]);
    expect(again.subjects[0]).toMatchObject({ labels: [{ src: last, val: "nudity" }], unavailable: dids.slice(0, 4) });
  });

  it("fails closed on a label that does not verify, after re-reading the DID document once", async () => {
    const a = fixture(BSKY), impostor = fixture(BSKY);
    const forged = wire(await impostor.emitter.emit({ uri: POST, val: "!hide" }));
    const resolve = vi.fn(async () => a.authority);
    const lookup = new AppLabelLookup({ resolve, request: async () => response({ labels: [forged] }), now: () => NOW });
    const answer = await lookup.query(subjects(POST), [BSKY]);
    expect(answer.labelers).toEqual([{ did: BSKY, status: "unavailable" }]);
    expect(answer.subjects[0]).toMatchObject({ labels: [], unavailable: [BSKY] });
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("pins record labels to the CID when one is given", async () => {
    const a = fixture(BSKY);
    const other = wire(await a.emitter.emit({ uri: POST, cid: "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku", val: "sexual" }));
    const lookup = new AppLabelLookup({ resolve: async () => a.authority, request: async () => response({ labels: [other] }), now: () => NOW });
    const pinned = await lookup.query([parseLabelSubject({ uri: POST, cid: CID })!], [BSKY]);
    expect(pinned.subjects[0]!.labels).toEqual([]);
    const anyVersion = await lookup.query(subjects(POST), [BSKY]);
    expect(anyVersion.subjects[0]!.labels).toMatchObject([{ val: "sexual" }]);
  });

  it("keeps labels apart for the same record pinned to different CIDs and unpinned in one batch", async () => {
    const a = fixture(BSKY);
    const OTHER_CID = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
    const onOther = wire(await a.emitter.emit({ uri: POST, cid: OTHER_CID, val: "sexual" }));
    const request = vi.fn(async (url: string | URL) => {
      expect(new URL(url).searchParams.getAll("uriPatterns")).toEqual([POST]);
      return response({ labels: [onOther] });
    });
    const lookup = new AppLabelLookup({ resolve: async () => a.authority, request, now: () => NOW });
    const batch = [
      parseLabelSubject({ uri: POST, cid: CID })!,
      parseLabelSubject({ uri: POST, cid: OTHER_CID })!,
      parseLabelSubject(POST)!,
    ];
    const answer = await lookup.query(batch, [BSKY]);
    expect(answer.labelers).toEqual([{ did: BSKY, status: "ok" }]);
    expect(answer.subjects.map((subject) => [subject.cid, subject.labels.map((label) => label.val), subject.unavailable]))
      .toEqual([[CID, [], []], [OTHER_CID, ["sexual"], []], [undefined, ["sexual"], []]]);
    // Each version is cached under its own identity: the CID without the label stays clean.
    const cached = await lookup.query([parseLabelSubject({ uri: POST, cid: CID })!], [BSKY]);
    expect(cached.subjects[0]!.labels).toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps the chunks that arrived when a later chunk fails or runs out of time", async () => {
    const a = fixture(BSKY);
    const many = Array.from({ length: 30 }, (_, i) => `at://${AUTHOR}/app.bsky.feed.post/p${i}`);
    const first = wire(await a.emitter.emit({ uri: many[0]!, val: "porn" }));
    for (const mode of ["fail", "hang"] as const) {
      const request = vi.fn(async (url: string | URL, _options: unknown, signal?: AbortSignal) => {
        if (new URL(url).searchParams.getAll("uriPatterns").includes(many[0]!)) return response({ labels: [first] });
        if (mode === "fail") throw Error("down");
        return new Promise<Dispatcher.ResponseData>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      });
      const lookup = new AppLabelLookup({ resolve: async () => a.authority, request, now: () => NOW, requestBudgetMs: 50 });
      const answer = await lookup.query(subjects(...many), [BSKY]);
      expect(answer.labelers).toEqual([{ did: BSKY, status: mode === "fail" ? "unavailable" : "timeout" }]);
      expect(answer.subjects[0]).toMatchObject({ labels: [{ val: "porn" }], unavailable: [] });
      expect(answer.subjects.slice(0, 25).every((subject) => subject.unavailable.length === 0)).toBe(true);
      expect(answer.subjects.slice(25).every((subject) => subject.unavailable.join() === BSKY)).toBe(true);
    }
  });

  it("returns self-labels the sidecar already holds", async () => {
    const a = fixture(BSKY);
    const lookup = new AppLabelLookup({
      resolve: async () => a.authority, request: async () => response({ labels: [] }), now: () => NOW,
      readSelfLabels: async (uris) => new Map(uris.map((uri) => [uri, { selfLabels: ["nudity"], cid: CID }])),
    });
    const answer = await lookup.query(subjects(POST, AUTHOR), [BSKY]);
    expect(answer.subjects[0]!.selfLabels).toEqual(["nudity"]);
    expect(answer.subjects[1]!.selfLabels).toBeNull();
  });

  it("gives a CID-pinned subject self-labels only from that same version", async () => {
    const a = fixture(BSKY);
    const other = "bafkreihc5nmbtusj7afevfcfk3th6zpnlq276x5jfbghbe46ydss4rkdnm";
    const held = (cid: string | null) => new AppLabelLookup({
      resolve: async () => a.authority, request: async () => response({ labels: [] }), now: () => NOW,
      readSelfLabels: async (uris) => new Map(uris.map((uri) => [uri, { selfLabels: ["porn"], cid }])),
    });
    const parse = (...inputs: Array<{ uri: string; cid?: string }>) => inputs.map((input) => parseLabelSubject(input)!);
    const pinned = await held(CID).query(parse({ uri: POST, cid: CID }, { uri: POST, cid: other }, { uri: POST }), [BSKY]);
    expect(pinned.subjects.map((subject) => subject.selfLabels)).toEqual([["porn"], null, ["porn"]]);
    // A held copy with no known CID answers unpinned subjects only.
    const unknown = await held(null).query(parse({ uri: POST, cid: CID }, { uri: POST }), [BSKY]);
    expect(unknown.subjects.map((subject) => subject.selfLabels)).toEqual([null, ["porn"]]);
  });

  it("reads a partial Ozone page with a cursor as the last one, and follows a full page", async () => {
    const a = fixture(BSKY);
    const label = wire(await a.emitter.emit({ uri: POST, val: "porn" }));
    const partial = await readLabelQueryPage(response({ cursor: "9", labels: [label] }), new AbortController().signal);
    expect(partial).toMatchObject({ more: false, cursor: "9" });
    const full = await readLabelQueryPage(response({ cursor: "250", labels: Array.from({ length: 250 }, () => label) }), new AbortController().signal);
    expect(full.more).toBe(true);
    await expect(readLabelQueryPage(response({ labels: Array.from({ length: 250 }, () => label) }), new AbortController().signal))
      .rejects.toThrow();
  });

  it("validates subjects and labelers", () => {
    expect(parseLabelSubject(POST)).toMatchObject({ uri: POST, authorDid: AUTHOR, record: true });
    expect(parseLabelSubject(AUTHOR)).toMatchObject({ uri: AUTHOR, record: false });
    expect(parseLabelSubject({ uri: POST, cid: "not-a-cid" })).toBeNull();
    expect(parseLabelSubject({ uri: AUTHOR, cid: CID })).toBeNull();
    expect(parseLabelSubject("https://example.com/notes/1")).toBeNull();
    expect(parseLabelSubject(`at://${AUTHOR}/app.bsky.graph.list/x`)).toBeNull();
    expect(parseLabelerDids([BSKY, BLACKSKY])).toEqual([BSKY, BLACKSKY]);
    expect(parseLabelerDids([BSKY, BSKY])).toBeNull();
    expect(parseLabelerDids(["did:example:x"])).toBeNull();
    expect(parseLabelerDids(Array.from({ length: 21 }, (_, i) => `did:plc:${String(i).padStart(24, "a")}`))).toBeNull();
    expect(parseLabelerDids([])).toBeNull();
  });
});

describe("labeler definitions", () => {
  const record = {
    policies: {
      labelValues: ["porn", "spam", "rude", "BAD VALUE"],
      labelValueDefinitions: [
        { identifier: "rude", severity: "alert", blurs: "content", defaultSetting: "warn", adultOnly: false,
          locales: [{ lang: "en", name: "Rude", description: "Rude to others" }] },
        { identifier: "gore", severity: "none", blurs: "media", adultOnly: true, locales: [] },
        { identifier: "!bad", severity: "alert", blurs: "content", locales: [] },
        { identifier: "x", severity: "loud", blurs: "content", locales: [] },
      ],
    },
  };

  it("parses label values and definitions, dropping invalid ones", () => {
    const parsed = parseLabelerPolicies(record);
    expect(parsed.labelValues).toEqual(["porn", "spam", "rude"]);
    expect(parsed.definitions).toEqual([
      { identifier: "rude", severity: "alert", blurs: "content", defaultSetting: "warn", adultOnly: false,
        locales: [{ lang: "en", name: "Rude", description: "Rude to others" }] },
      { identifier: "gore", severity: "none", blurs: "media", defaultSetting: "warn", adultOnly: true, locales: [] },
    ]);
  });

  it("caches definitions and backs off from a labeler that cannot be read", async () => {
    const getRecord = vi.fn(async (did: string) => {
      if (did === BLACKSKY) throw Error("down");
      return { value: record };
    });
    const reader = new LabelerDefinitionsReader({ getRecord, now: () => NOW });
    const first = await reader.read([BSKY, BLACKSKY]);
    expect(first.map((view) => view.status)).toEqual(["ok", "unavailable"]);
    const second = await reader.read([BSKY, BLACKSKY]);
    expect(second.map((view) => view.status)).toEqual(["ok", "backoff"]);
    expect(getRecord).toHaveBeenCalledTimes(2);
  });

  const labelerDids = (count: number) =>
    Array.from({ length: count }, (_, index) => `did:plc:${"a".repeat(22)}${"abcdefghijklmnopqrstuvwxyz"[Math.floor(index / 26)]}${"abcdefghijklmnopqrstuvwxyz"[index % 26]}`);

  it("reads 20 uncached labelers through the repo reader without its in-flight cap refusing any", async () => {
    let inFlight = 0;
    let peak = 0;
    const repo = new HttpAtRemoteRepoReader({
      resolvePdsEndpoint: async (did) => `https://${did.slice(-2)}.pds.example`,
      fetchJson: async (url) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        const did = url.searchParams.get("repo")!;
        return { status: 200, body: { uri: `at://${did}/app.bsky.labeler.service/self`, cid: null, value: record } };
      },
    });
    expect(repo.maxRequestsInFlight).toBe(16);
    const reader = new LabelerDefinitionsReader({
      getRecord: (did, collection, rkey) => repo.getRecord(did, collection, rkey),
      maxConcurrentReads: labelerReadConcurrencyFor(repo.maxRequestsInFlight),
    });
    const dids = labelerDids(20);
    // Two requests at once share the limit (and the reads of the same labelers).
    const [first, second] = await Promise.all([reader.read(dids), reader.read(dids)]);
    expect(first.every((view) => view.status === "ok")).toBe(true);
    expect(second.every((view) => view.status === "ok")).toBe(true);
    expect(peak).toBeLessThanOrEqual(8);
    expect(peak).toBeLessThan(repo.maxRequestsInFlight);
  });

  it("keeps the concurrency limit below the reader's cap", () => {
    expect(labelerReadConcurrencyFor(16)).toBe(8);
    expect(labelerReadConcurrencyFor(8)).toBe(6);
    expect(labelerReadConcurrencyFor(4)).toBe(3);
    expect(labelerReadConcurrencyFor(2)).toBe(1);
    expect(labelerReadConcurrencyFor(1)).toBe(1);
  });

  it("does not back off a labeler the repo reader refused locally for capacity", async () => {
    let refuse = true;
    const getRecord = vi.fn(async () => {
      if (refuse) throw new AtRemoteRepoError("rate_limited", "Too many remote repo requests in flight", { local: true });
      return { value: record };
    });
    const reader = new LabelerDefinitionsReader({ getRecord, now: () => NOW });
    expect((await reader.read([BSKY])).map((view) => view.status)).toEqual(["unavailable"]);
    refuse = false;
    expect((await reader.read([BSKY])).map((view) => view.status)).toEqual(["ok"]);
    expect(getRecord).toHaveBeenCalledTimes(2);
    // A remote failure (not local) still backs off.
    const failing = new LabelerDefinitionsReader({
      getRecord: async () => { throw new AtRemoteRepoError("rate_limited", "429 from the PDS"); }, now: () => NOW,
    });
    await failing.read([BSKY]);
    expect((await failing.read([BSKY])).map((view) => view.status)).toEqual(["backoff"]);
  });

  it("skips, without backing off, a queued labeler whose turn comes after the budget", async () => {
    let now = NOW;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const getRecord = vi.fn(async (did: string) => {
      if (did === BSKY) await gate;
      return { value: record };
    });
    const reader = new LabelerDefinitionsReader({ getRecord, now: () => now, maxConcurrentReads: 1 });
    const first = await reader.read([BSKY, BLACKSKY], 50);
    expect(first.map((view) => view.status)).toEqual(["timeout", "timeout"]);
    now += 1_000;
    release();
    await vi.waitFor(() => expect(getRecord).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getRecord).toHaveBeenCalledTimes(1);
    const second = await reader.read([BSKY, BLACKSKY]);
    expect(second.map((view) => view.status)).toEqual(["ok", "ok"]);
    expect(getRecord).toHaveBeenCalledTimes(2);
  });
});

describe("label routes", () => {
  async function app(lookup = new AppLabelLookup({
    resolve: async () => fixture(BSKY).authority, request: async () => response({ labels: [] }), now: () => NOW,
  })) {
    const instance = Fastify();
    registerAppLabelRoutes(instance, {
      sidecarToken: TOKEN,
      defaultLabelers: [BSKY],
      lookup,
      definitions: new LabelerDefinitionsReader({ getRecord: async () => null, now: () => NOW }),
    });
    await instance.ready();
    return instance;
  }
  const post = (instance: Awaited<ReturnType<typeof app>>, url: string, payload: unknown, token = TOKEN) =>
    instance.inject({ method: "POST", url, payload: payload as Record<string, unknown>, headers: { authorization: `Bearer ${token}` } });

  it("needs the sidecar token and valid input", async () => {
    const instance = await app();
    expect((await post(instance, "/internal/labels/query", { subjects: [POST] }, "wrong")).statusCode).toBe(401);
    expect((await post(instance, "/internal/labels/query", { subjects: [] })).statusCode).toBe(400);
    expect((await post(instance, "/internal/labels/query", { subjects: Array.from({ length: 101 }, () => POST) })).statusCode).toBe(400);
    expect((await post(instance, "/internal/labels/query", { subjects: ["https://example.com/x"] })).statusCode).toBe(400);
    expect((await post(instance, "/internal/labels/query", { subjects: [POST], labelers: ["not-a-did"] })).statusCode).toBe(400);
    expect((await post(instance, "/internal/labels/labelers", { labelers: [BSKY] }, "wrong")).statusCode).toBe(401);
  });

  it("answers with the default labelers and folds duplicate subjects", async () => {
    const instance = await app();
    const res = await post(instance, "/internal/labels/query", { subjects: [POST, POST, AUTHOR] });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json() as { subjects: unknown[]; labelers: unknown[] };
    expect(body.subjects).toHaveLength(2);
    expect(body.labelers).toEqual([{ did: BSKY, status: "ok" }]);
    const defs = await post(instance, "/internal/labels/labelers", {});
    expect(defs.json()).toMatchObject({
      labelers: [{ did: BSKY, status: "not_found" }],
      globalDefinitions: expect.arrayContaining([expect.objectContaining({ identifier: "porn", adultOnly: true })]),
    });
  });
});
