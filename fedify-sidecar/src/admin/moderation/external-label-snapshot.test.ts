import { generateKeyPairSync } from "node:crypto";
import { Readable } from "node:stream";
import type { Dispatcher } from "undici";
import { describe, expect, it, vi } from "vitest";
import { ExternalLabelSnapshotReader, type PublicLabelSubject } from "./external-label-snapshot.js";
import { createAtLabelEmitter } from "./label-emitter.js";
import { InMemoryModerationBridgeStore } from "./store.memory.js";
import type { LabelerAuthority } from "./labeler-authority.js";
import type { AtLabel } from "./types.js";

const SOURCE = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const AUTHOR = "did:plc:abcdefghijklmnopqrstuvwx";
const URI = `at://${AUTHOR}/site.standard.document/article`;
const CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const NOW = Date.parse("2026-12-14T00:00:10.000Z");
const subject = { authorDid: AUTHOR, record: { uri: URI, cid: CID } };

function fixture(did = SOURCE, now = () => new Date(NOW - 1000).toISOString()) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const emitter = createAtLabelEmitter(new InMemoryModerationBridgeStore(), {
    labelerDid: did, signingKeyHex: Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url").toString("hex"),
    now,
  });
  const authority: LabelerAuthority = { did, keyId: did + "#atproto_label", key: publicKey,
    publicKeyMultibase: "fixture-key", endpoint: "https://labeler.example" };
  return { emitter, authority };
}
function wire(label: AtLabel) {
  return { ...label, sig: { $bytes: Buffer.from(label.sig as string, "base64").toString("base64") } };
}
function response(value: unknown) {
  const body = Readable.from([Buffer.from(JSON.stringify(value))]);
  return { statusCode: 200, headers: { "content-type": "application/json" }, body } as unknown as Dispatcher.ResponseData;
}

describe("current external native label snapshots", () => {
  it("queries exact public author and record without viewer credentials and verifies independent signed evidence", async () => {
    const a = fixture(), b = fixture(OTHER);
    const one = wire(await a.emitter.emit({ uri: URI, cid: CID, val: "spam" }));
    const two = wire(await b.emitter.emit({ uri: AUTHOR, val: "!warn" }));
    const resolve = vi.fn(async (did: string) => did === SOURCE ? a.authority : b.authority);
    const request = vi.fn(async (url: string | URL) => response({ labels: [
      new URL(url).searchParams.get("sources") === SOURCE ? one : two,
    ] }));
    const confirmPublic = vi.fn(async () => true);
    const reader = new ExternalLabelSnapshotReader({ resolve, request, confirmPublic, now: () => NOW });
    expect(await reader.read(subject, [SOURCE, OTHER])).toMatchObject({ status: "verified", sources: [SOURCE, OTHER],
      labels: expect.arrayContaining([expect.objectContaining({ src: SOURCE, uri: URI, val: "spam" }),
        expect.objectContaining({ src: OTHER, uri: AUTHOR, val: "!warn" })]) });
    expect(resolve).toHaveBeenCalledTimes(4);
    expect(confirmPublic).toHaveBeenCalledTimes(2);
    for (const [url] of request.mock.calls) {
      const parsed = new URL(url);
      expect(parsed.searchParams.getAll("uriPatterns")).toEqual([AUTHOR, URI]);
      expect(parsed.pathname).toBe("/xrpc/com.atproto.label.queryLabels");
    }
  });
  it("accepts unpadded Lexicon bytes and preserves submillisecond negation order", async () => {
    let instant = "2026-12-14T00:00:09.000001Z";
    const a = fixture(SOURCE, () => instant);
    const negative = await a.emitter.negate(AUTHOR, "!warn");
    instant = "2026-12-13T19:00:09.000002-05:00";
    const positive = wire(await a.emitter.emit({ uri: AUTHOR, val: "!warn", exp: "2026-12-14T00:00:10.000001Z" }));
    positive.sig.$bytes = positive.sig.$bytes.replace(/=+$/u, "");
    const reader = new ExternalLabelSnapshotReader({ resolve: async () => a.authority,
      request: async () => response({ labels: [wire(negative), positive] }), confirmPublic: async () => true, now: () => NOW });
    expect(await reader.read({ authorDid: AUTHOR }, [SOURCE])).toMatchObject({
      status: "verified", labels: [{ val: "!warn", cts: instant }],
    });
  });
  it("never contacts a source for a nonpublic or mismatched subject", async () => {
    const resolve = vi.fn(async () => fixture().authority);
    const request = vi.fn(async () => response({ labels: [] }));
    const reader = new ExternalLabelSnapshotReader({ resolve, request, confirmPublic: async () => false });
    expect(await reader.read(subject, [SOURCE])).toEqual({ status: "unavailable" });
    expect(await reader.read({ ...subject, record: { uri: URI.replace(AUTHOR, OTHER), cid: CID } }, [SOURCE])).toEqual({ status: "unavailable" });
    expect(resolve).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
  it("refuses invalid subject shapes before authority or disclosure calls", async () => {
    const resolve = vi.fn(async () => fixture().authority);
    const request = vi.fn(async () => response({ labels: [] }));
    const confirmPublic = vi.fn(async () => true);
    const reader = new ExternalLabelSnapshotReader({ resolve, request, confirmPublic });
    for (const invalid of [{authorDid: AUTHOR, record: null}, {authorDid: AUTHOR, record: false},
      {authorDid: AUTHOR, record: {uri: 1, cid: CID}}, {authorDid: {toString: () => AUTHOR}}]) {
      expect(await reader.read(invalid as unknown as PublicLabelSubject, [SOURCE])).toEqual({status:"unavailable"});
    }
    expect(await reader.read(subject, [null] as unknown as string[])).toEqual({status:"unavailable"});
    expect(confirmPublic).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
  it("retains capacity while overdue disclosure work has not settled and recovers afterward", async () => {
    vi.useFakeTimers();
    let finish!: (value: boolean) => void;
    const blocked = new Promise<boolean>(resolve => { finish = resolve; });
    try {
      const a = fixture();
      const resolve = vi.fn(async () => a.authority);
      const request = vi.fn(async () => response({labels:[]}));
      const confirmPublic = vi.fn(async () => true);
      for (let i=0;i<4;i++) confirmPublic.mockImplementationOnce(() => blocked);
      const reader = new ExternalLabelSnapshotReader({ resolve, request, confirmPublic, now: () => NOW });
      const pending = Array.from({length:4}, () => reader.read(subject,[SOURCE]));
      expect(await reader.read(subject,[SOURCE])).toEqual({status:"unavailable"});
      expect(confirmPublic).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(await Promise.all(pending)).toEqual(Array.from({length:4},()=>({status:"unavailable"})));
      // A timed-out caller does not release actual in-flight work.
      expect(await reader.read(subject,[SOURCE])).toEqual({status:"unavailable"});
      expect(confirmPublic).toHaveBeenCalledTimes(4);
      expect(request).not.toHaveBeenCalled();
      finish(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(await reader.read(subject,[SOURCE])).toEqual({status:"verified",sources:[SOURCE],labels:[]});
      expect(confirmPublic).toHaveBeenCalledTimes(6);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      finish(false);
      vi.useRealTimers();
    }
  });
  it("bounds source fanout and preserves exact selected-source order", async () => {
    const sources = ["a","b","c","d","e"].map(letter => "did:plc:" + letter.repeat(24));
    const authorities = new Map(sources.map(did => [did, fixture(did).authority]));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let active = 0, peak = 0;
    const resolve = vi.fn(async (did: string) => authorities.get(did)!);
    const request = vi.fn(async () => {
      active++;
      peak = Math.max(peak, active);
      try { await gate; return response({labels:[]}); } finally { active--; }
    });
    const reader = new ExternalLabelSnapshotReader({ resolve, request, confirmPublic: async () => true, now: () => NOW });
    const pending = reader.read(subject, sources);
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
      expect(peak).toBe(2);
    } finally { release(); }
    expect(await pending).toEqual({status:"verified", sources, labels:[]});
    expect(request).toHaveBeenCalledTimes(5);
    expect(resolve).toHaveBeenCalledTimes(10);
    expect(peak).toBe(2);
  });
  it("does not start remaining source work after a sibling fails", async () => {
    const sources = ["a","b","c","d"].map(letter => "did:plc:" + letter.repeat(24));
    const authorities = new Map(sources.map(did => [did, fixture(did).authority]));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const resolve = vi.fn(async (did: string) => authorities.get(did)!);
    const request = vi.fn(async (url: string | URL, _options: unknown, signal?: AbortSignal) => {
      const did = new URL(url).searchParams.get("sources");
      await gate;
      if (did === sources[0]) return response({labels:[],cursor:"incomplete"});
      if (!signal) throw Error("Missing fixture cancellation signal");
      if (!signal.aborted) await new Promise<void>(finish => signal.addEventListener("abort", () => finish(), { once:true }));
      return response({labels:[]});
    });
    const reader = new ExternalLabelSnapshotReader({ resolve, request, confirmPublic: async () => true, now: () => NOW });
    const pending = reader.read(subject, sources);
    try { await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2)); }
    finally { release(); }
    expect(await pending).toEqual({status:"unavailable"});
    expect(request).toHaveBeenCalledTimes(2);
    expect(resolve.mock.calls.map(([did])=>did)).not.toContain(sources[2]);
    expect(resolve.mock.calls.map(([did])=>did)).not.toContain(sources[3]);
  });
  it("rejects incomplete, unsigned, unrelated or altered pages instead of returning a clean result", async () => {
    const a = fixture();
    const label = wire(await a.emitter.emit({ uri: URI, cid: CID, val: "spam" }));
    const unrelated = wire(await a.emitter.emit({ uri: OTHER, val: "spam" }));
    for (const page of [{ labels: [], cursor: "next" }, { labels: [{ ...label, sig: undefined }] },
      { labels: [{ ...label, val: "!hide" }] }, { labels: [unrelated] },
      { labels: Array.from({ length: 250 }, () => label) }]) {
      const reader = new ExternalLabelSnapshotReader({ resolve: async () => a.authority,
        request: async () => response(page), confirmPublic: async () => true, now: () => NOW });
      expect(await reader.read(subject, [SOURCE])).toEqual({ status: "unavailable" });
    }
  });
  it("fails closed on rotation, revocation or a missing selected source", async () => {
    const a = fixture(), rotated = fixture();
    const resolve = vi.fn(async () => a.authority).mockResolvedValueOnce(a.authority).mockResolvedValueOnce(rotated.authority);
    const request = vi.fn(async () => response({ labels: [] }));
    const reader = new ExternalLabelSnapshotReader({ resolve, request, confirmPublic: async () => true, now: () => NOW });
    expect(await reader.read(subject, [SOURCE])).toEqual({ status: "unavailable" });
    const changedKeyId = new ExternalLabelSnapshotReader({ resolve: vi.fn(async () => a.authority)
      .mockResolvedValueOnce(a.authority).mockResolvedValueOnce({...a.authority,keyId:SOURCE+"#changed"}),
      request, confirmPublic: async () => true, now: () => NOW });
    expect(await changedKeyId.read(subject,[SOURCE])).toEqual({status:"unavailable"});
    const revoked = new ExternalLabelSnapshotReader({ resolve: async () => a.authority, request,
      confirmPublic: vi.fn(async () => false).mockResolvedValueOnce(true), now: () => NOW });
    expect(await revoked.read(subject, [SOURCE])).toEqual({ status: "unavailable" });
    const missing = new ExternalLabelSnapshotReader({ resolve: async did => {
      if (did === OTHER) throw Error("unavailable"); return a.authority;
    }, request, confirmPublic: async () => true, now: () => NOW });
    expect(await missing.read(subject, [SOURCE, OTHER])).toEqual({ status: "unavailable" });
  });
  it("evaluates account-only evidence and an explicitly empty source set independently", async () => {
    const a = fixture();
    const label = wire(await a.emitter.emit({ uri: AUTHOR, val: "!warn" }));
    const reader = new ExternalLabelSnapshotReader({ resolve: async () => a.authority,
      request: async () => response({ labels: [label] }), confirmPublic: async () => true, now: () => NOW });
    expect(await reader.read({ authorDid: AUTHOR }, [SOURCE])).toMatchObject({ status: "verified", labels: [{ uri: AUTHOR, val: "!warn" }] });
    expect(await reader.read({ authorDid: AUTHOR }, [])).toEqual({ status: "verified", sources: [], labels: [] });
  });
});
