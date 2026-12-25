import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { CarWriter } from "@ipld/car";
import * as dagCbor from "@ipld/dag-cbor";
import { sha256 } from "multiformats/hashes/sha2";
import { CID } from "multiformats/cid";
import {
  InMemoryAtprotoRepoRegistry,
  RegistryError,
  RegistryErrorCode,
  type AtprotoRepoRegistry,
} from "../../atproto/repo/AtprotoRepoRegistry.js";
import { HttpAtIdentityResolver } from "../ingress/HttpAtIdentityResolver.js";
import { HttpAtSyncRebuilder } from "../ingress/HttpAtSyncRebuilder.js";

const DID = "did:plc:alice";
const PLC = "https://plc.directory/did%3Aplc%3Aalice";
const LATEST = "https://pds.example.com/xrpc/com.atproto.sync.getLatestCommit?did=did%3Aplc%3Aalice";
const REV = "3jzfcijpj2z2a";
const P256_ORDER = BigInt("0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551");

describe("HttpAtSyncRebuilder", () => {
  it("re-anchors on the PDS's latest signed commit without downloading the repo", async () => {
    const fixture = await signedHead();
    const fetchImpl = pdsServing(fixture);
    const repoRegistry = new InMemoryAtprotoRepoRegistry();
    const rebuilder = makeRebuilder(fetchImpl, repoRegistry);

    const result = await rebuilder.rebuildRepo(DID, { source: "wss://relay.example/xrpc/com.atproto.sync.subscribeRepos" });

    expect(result).toMatchObject({ success: true });
    const state = await repoRegistry.getRepoState(DID);
    // The stored root is the MST data root, which the next commit's prevData
    // is checked against; the commit's own CID is kept beside it.
    expect(state).toEqual(expect.objectContaining({ did: DID, rootCid: fixture.dataCid, rev: REV, status: "active" }));
    expect(state?.commits[0]).toEqual(expect.objectContaining({ cid: fixture.commitCid, rootCid: fixture.dataCid }));
    const urls = fetchImpl.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes("com.atproto.sync.getRepo"))).toBe(false);
    expect(urls).toContain(blocksUrl(fixture.commitCid));
  });

  it("brings in the records written since the head we had, from the PDS's diff", async () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const publicJwk = pair.publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    const kept = await blockOf({ $type: "app.bsky.feed.post", text: "seen before the gap", createdAt: "2026-12-05T10:00:00Z" });
    const missed = await blockOf({ $type: "app.bsky.feed.post", text: "written during the gap", createdAt: "2026-12-05T11:00:00Z" });
    const node = await blockOf({
      l: null,
      e: [
        { p: 0, k: bytes("app.bsky.feed.post/3jzfcijpj2z2a"), v: kept.cid, t: null },
        { p: 19, k: bytes("3jzfcijpj2z2b"), v: missed.cid, t: null },
      ],
    });
    const unsigned = { did: DID, version: 3, data: node.cid, rev: "3jzfcijpj2z3c", prev: null };
    const commit = await blockOf({ ...unsigned, sig: signLowS(dagCbor.encode(unsigned), pair.privateKey) });
    // Only blocks written after the old head: the commit, the changed node, the new record.
    const diff = await encodeCar(commit.cid, [commit, node, missed]);
    const repoRegistry = new InMemoryAtprotoRepoRegistry();
    await repoRegistry.register({
      did: DID, rootCid: "bafyold", rev: "3jzfcijpj2z2a", commits: [], collections: [], totalRecords: 0, sizeBytes: 0,
      status: "active", lastCommitAt: "", snapshotAt: "", createdAt: "", updatedAt: "",
    } as any);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === PLC) return jsonResponse(didDocument(publicJwk));
      if (url === LATEST) return jsonResponse({ cid: commit.cid.toString(), rev: "3jzfcijpj2z3c" });
      if (url === "https://pds.example.com/xrpc/com.atproto.sync.getRepo?did=did%3Aplc%3Aalice&since=3jzfcijpj2z2a") {
        return bytesResponse(diff, "application/vnd.ipld.car");
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const result = await makeRebuilder(fetchImpl, repoRegistry).rebuildRepo(DID);

    expect(result).toMatchObject({ success: true, rev: "3jzfcijpj2z3c" });
    expect(result.recovered).toEqual([
      expect.objectContaining({ collection: "app.bsky.feed.post", rkey: "3jzfcijpj2z2b", record: expect.objectContaining({ text: "written during the gap" }) }),
    ]);
    expect((await repoRegistry.getRepoState(DID))?.rootCid).toBe(node.cid.toString());
  });

  it("refuses a commit block that doesn't hash to its CID or isn't signed by the DID's key", async () => {
    const fixture = await signedHead();
    const otherKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });

    const tampered = await signedHead({ signer: fixture.signer, rev: REV });
    const swapped = pdsServing({ ...fixture, car: await encodeCar(CID.parse(fixture.commitCid), [{ cid: CID.parse(fixture.commitCid), bytes: tampered.blockBytesWithDifferentData }]) });
    const registry1 = new InMemoryAtprotoRepoRegistry();
    const first = await makeRebuilder(swapped, registry1).rebuildRepo(DID);
    expect(first.success).toBe(false);
    expect(first.reason).toMatch(/hash/);
    expect(await registry1.getRepoState(DID)).toBeNull();

    const forged = await signedHead({ signer: otherKey.privateKey });
    const registry2 = new InMemoryAtprotoRepoRegistry();
    const second = await makeRebuilder(pdsServing({ ...forged, publicJwk: fixture.publicJwk }), registry2).rebuildRepo(DID);
    expect(second.success).toBe(false);
    expect(second.reason).toMatch(/signature/);
    expect(await registry2.getRepoState(DID)).toBeNull();
  });

  it("reads the DID document again when the signing key has rotated", async () => {
    const fixture = await signedHead();
    const oldKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    let plcReads = 0;
    const fetchImpl = pdsServing(fixture, () => {
      plcReads += 1;
      return plcReads === 1 ? oldKey.publicKey.export({ format: "jwk" }) as Record<string, unknown> : fixture.publicJwk;
    });
    const repoRegistry = new InMemoryAtprotoRepoRegistry();
    const result = await makeRebuilder(fetchImpl, repoRegistry).rebuildRepo(DID);
    expect(result).toMatchObject({ success: true });
    expect(plcReads).toBe(2);
  });

  it("reuses transient DID rebuild failures within cooldown TTL", async () => {
    const fixture = await signedHead();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === PLC) return jsonResponse(didDocument(fixture.publicJwk));
      if (url === LATEST) throw new TypeError("fetch failed");
      throw new Error(`Unexpected URL ${url}`);
    });
    const rebuilder = makeRebuilder(fetchImpl, new InMemoryAtprotoRepoRegistry(), { didFailureCacheTtlMs: 60_000 });

    const first = await rebuilder.rebuildRepo(DID);
    const second = await rebuilder.rebuildRepo(DID);

    expect(first.success).toBe(false);
    expect(second.success).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(second.reason).toContain("Network error while requesting");
  });

  it("deduplicates concurrent rebuilds for the same DID", async () => {
    const fixture = await signedHead();
    const fetchImpl = pdsServing(fixture, undefined, 25);
    const rebuilder = makeRebuilder(fetchImpl, new InMemoryAtprotoRepoRegistry());

    const [first, second] = await Promise.all([rebuilder.rebuildRepo(DID), rebuilder.rebuildRepo(DID)]);

    expect(first).toMatchObject({ success: true });
    expect(second).toMatchObject({ success: true });
    const latestFetches = fetchImpl.mock.calls.map((call) => String(call[0])).filter((url) => url === LATEST);
    expect(latestFetches).toHaveLength(1);
  });

  it("recovers cleanly when a concurrent rebuild wins the initial register race", async () => {
    const fixture = await signedHead();
    const fetchImpl = pdsServing(fixture);
    let storedState: any = null;
    let getCalls = 0;
    const repoRegistry: AtprotoRepoRegistry = {
      register: vi.fn(async (state) => {
        storedState = state;
        throw new RegistryError(RegistryErrorCode.ALREADY_EXISTS, `Repository already exists: ${state.did}`);
      }),
      getByDid: vi.fn(async () => null),
      getRepoState: vi.fn(async () => {
        getCalls += 1;
        return getCalls === 1 ? null : storedState;
      }),
      update: vi.fn(async (state) => {
        storedState = state;
      }),
      delete: vi.fn(async () => false),
      list: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      exists: vi.fn(async () => false),
      getByCollection: vi.fn(async () => []),
      getWithPendingCommits: vi.fn(async () => []),
      transaction: vi.fn(async (callback) => callback(repoRegistry)),
      health: vi.fn(async () => true),
    };

    const result = await makeRebuilder(fetchImpl, repoRegistry).rebuildRepo(DID);

    expect(result).toMatchObject({ success: true });
    expect(repoRegistry.register).toHaveBeenCalledTimes(1);
    expect(repoRegistry.update).toHaveBeenCalledTimes(1);
    expect(storedState.commits[0]).toEqual(expect.objectContaining({ cid: fixture.commitCid, rootCid: fixture.dataCid }));
  });
});

interface Head {
  signer: KeyObject;
  publicJwk: Record<string, unknown>;
  commitCid: string;
  dataCid: string;
  car: Uint8Array;
  blockBytesWithDifferentData: Uint8Array;
}

async function signedHead(input: { signer?: KeyObject; rev?: string } = {}): Promise<Head> {
  const pair = input.signer ? null : generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const signer = input.signer ?? pair!.privateKey;
  const publicJwk = (pair?.publicKey.export({ format: "jwk" }) ?? {}) as Record<string, unknown>;
  const data = await cidOf({ e: [], l: null });
  const unsigned = { did: DID, version: 3, data, rev: input.rev ?? REV, prev: null };
  const sig = signLowS(dagCbor.encode(unsigned), signer);
  const bytes = dagCbor.encode({ ...unsigned, sig });
  const commitCid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
  const other = dagCbor.encode({ ...unsigned, data: await cidOf({ e: [], l: null, x: 1 }), sig });
  return {
    signer,
    publicJwk,
    commitCid: commitCid.toString(),
    dataCid: data.toString(),
    car: await encodeCar(commitCid, [{ cid: commitCid, bytes }]),
    blockBytesWithDifferentData: other,
  };
}

function pdsServing(head: Head, jwkForRead?: () => Record<string, unknown>, delayMs = 0) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === PLC) return jsonResponse(didDocument(jwkForRead ? jwkForRead() : head.publicJwk));
    if (url === LATEST) {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return jsonResponse({ cid: head.commitCid, rev: REV });
    }
    if (url === blocksUrl(head.commitCid)) return bytesResponse(head.car, "application/vnd.ipld.car");
    throw new Error(`Unexpected URL ${url}`);
  });
}

function blocksUrl(cid: string): string {
  return `https://pds.example.com/xrpc/com.atproto.sync.getBlocks?did=did%3Aplc%3Aalice&cids=${cid}`;
}

function makeRebuilder(fetchImpl: ReturnType<typeof vi.fn>, repoRegistry: AtprotoRepoRegistry, extra: { didFailureCacheTtlMs?: number; isBlockedHost?: (host: string) => Promise<boolean> } = {}) {
  const identityResolver = new HttpAtIdentityResolver({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    resolveTxtImpl: vi.fn().mockResolvedValue([]),
    maxAttempts: 1,
  });
  return new HttpAtSyncRebuilder({
    repoRegistry,
    identityResolver,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    maxAttempts: 1,
    ...extra,
  });
}

function didDocument(publicJwk: Record<string, unknown>): Record<string, unknown> {
  return {
    id: DID,
    verificationMethod: [{ id: `${DID}#atproto`, type: "JsonWebKey2020", controller: DID, publicKeyJwk: publicJwk }],
    assertionMethod: [`${DID}#atproto`],
    service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example.com" }],
  };
}

async function cidOf(value: unknown): Promise<CID> {
  return CID.createV1(dagCbor.code, await sha256.digest(dagCbor.encode(value)));
}

function signLowS(unsignedBytes: Uint8Array, signer: KeyObject): Uint8Array {
  const stream = createSign("sha256");
  stream.update(unsignedBytes);
  stream.end();
  const signature = stream.sign({ key: signer, dsaEncoding: "ieee-p1363" });
  const r = BigInt(`0x${Buffer.from(signature.subarray(0, 32)).toString("hex")}`);
  let s = BigInt(`0x${Buffer.from(signature.subarray(32)).toString("hex")}`);
  if (s > P256_ORDER / 2n) s = P256_ORDER - s;
  const hex = (value: bigint) => Buffer.from(value.toString(16).padStart(64, "0"), "hex");
  return Uint8Array.from(Buffer.concat([hex(r), hex(s)]));
}

async function encodeCar(root: CID, blocks: Array<{ cid: CID; bytes: Uint8Array }>): Promise<Uint8Array> {
  const { writer, out } = CarWriter.create([root]);
  const chunks: Uint8Array[] = [];
  const collect = (async () => {
    for await (const chunk of out) chunks.push(chunk);
  })();
  for (const block of blocks) await writer.put(block);
  await writer.close();
  await collect;
  return Uint8Array.from(Buffer.concat(chunks));
}

function jsonResponse(body: Record<string, unknown>): Response {
  const encoded = JSON.stringify(body);
  return new Response(encoded, {
    status: 200,
    headers: { "content-type": "application/json", "content-length": Buffer.byteLength(encoded, "utf8").toString() },
  });
}

function bytesResponse(body: Uint8Array, contentType: string): Response {
  return new Response(Buffer.from(body), {
    status: 200,
    headers: { "content-type": contentType, "content-length": body.byteLength.toString() },
  });
}

async function blockOf(value: unknown): Promise<{ cid: CID; bytes: Uint8Array }> {
  const encoded = dagCbor.encode(value);
  return { cid: CID.createV1(dagCbor.code, await sha256.digest(encoded)), bytes: encoded };
}

function bytes(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text, "ascii"));
}

describe("HttpAtSyncRebuilder background re-syncs", () => {
  const OLD = "3jzfcijpj2z2a";
  const NEW = "3jzfcijpj2z3c";

  async function gap(options: {
    diff?: () => Response | Promise<Response>;
    /** getLatestCommit names this older commit first. */
    behind?: number;
    isBlockedHost?: (host: string) => Promise<boolean>;
  } = {}) {
    let behind = options.behind ?? 0;
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const publicJwk = pair.publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    const missed = await blockOf({ $type: "app.bsky.feed.post", text: "missed", createdAt: "2026-12-05T11:00:00Z" });
    const node = await blockOf({ l: null, e: [{ p: 0, k: bytes("app.bsky.feed.post/3jzfcijpj2z2b"), v: missed.cid, t: null }] });
    const unsigned = { did: DID, version: 3, data: node.cid, rev: NEW, prev: null };
    const commit = await blockOf({ ...unsigned, sig: signLowS(dagCbor.encode(unsigned), pair.privateKey) });
    const diffCar = await encodeCar(commit.cid, [commit, node, missed]);
    const commitCar = await encodeCar(commit.cid, [commit]);
    const repoRegistry = new InMemoryAtprotoRepoRegistry();
    await repoRegistry.register({
      did: DID, rootCid: "bafyold", rev: OLD, commits: [], collections: [], totalRecords: 0, sizeBytes: 0,
      status: "active", lastCommitAt: "", snapshotAt: "", createdAt: "", updatedAt: "",
    } as any);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === PLC) return jsonResponse(didDocument(publicJwk));
      if (url === LATEST) {
        if (behind-- > 0) return jsonResponse({ cid: missed.cid.toString(), rev: "3jzfcijpj2z3a" });
        return jsonResponse({ cid: commit.cid.toString(), rev: NEW });
      }
      if (url.includes("com.atproto.sync.getRepo?")) return options.diff ? options.diff() : bytesResponse(diffCar, "application/vnd.ipld.car");
      if (url === blocksUrl(commit.cid.toString())) return bytesResponse(commitCar, "application/vnd.ipld.car");
      throw new Error(`Unexpected URL ${url}`);
    });
    const rev = async () => (await repoRegistry.getRepoState(DID))?.rev;
    return { repoRegistry, fetchImpl, rev, rebuilder: makeRebuilder(fetchImpl, repoRegistry, {
      didFailureCacheTtlMs: 0, ...(options.isBlockedHost ? { isBlockedHost: options.isBlockedHost } : {}),
    }) };
  }

  it("publishes the missed records before it moves the head", async () => {
    const t = await gap();
    let headWhilePublishing: string | undefined;
    const result = await t.rebuilder.rebuildRepo(DID, {
      publishRecovered: async (recovery) => {
        headWhilePublishing = await t.rev();
        expect(recovery).toMatchObject({ rev: NEW, truncated: false, records: [{ rkey: "3jzfcijpj2z2b" }] });
      },
    });
    expect(result).toMatchObject({ success: true, rev: NEW });
    expect(headWhilePublishing).toBe(OLD);
    expect(await t.rev()).toBe(NEW);
  });

  it("leaves the head alone when the missed records could not be published", async () => {
    const t = await gap();
    const result = await t.rebuilder.rebuildRepo(DID, { publishRecovered: async () => { throw new Error("broker is down"); } });
    expect(result.success).toBe(false);
    expect(await t.rev()).toBe(OLD);
  });

  it("with requireDiff, does not skip missed records because the PDS failed for a moment", async () => {
    const t = await gap({ diff: () => new Response("busy", { status: 503 }) });
    expect((await t.rebuilder.rebuildRepo(DID, { requireDiff: true })).success).toBe(false);
    expect(await t.rev()).toBe(OLD);
    // Without it (after several tries) the repo is re-anchored so new posts get through.
    expect(await t.rebuilder.rebuildRepo(DID)).toMatchObject({ success: true, rev: NEW });
    expect(await t.rev()).toBe(NEW);
  });

  it("with requireDiff, still re-anchors when the PDS will never give the diff", async () => {
    const t = await gap({ diff: () => new Response("no", { status: 400 }) });
    expect(await t.rebuilder.rebuildRepo(DID, { requireDiff: true })).toMatchObject({ success: true, rev: NEW });
  });

  it("keeps time to re-anchor when the diff never arrives, and stops at its time limit", async () => {
    const t = await gap({ diff: () => new Response(new ReadableStream(), { status: 200 }) });
    const started = performance.now();
    expect(await t.rebuilder.rebuildRepo(DID, { timeoutMs: 600 })).toMatchObject({ success: true, rev: NEW });
    expect(performance.now() - started).toBeLessThan(600);
  });

  it("reads the diff again when the account wrote something in between", async () => {
    const t = await gap({ behind: 1 });
    const result = await t.rebuilder.rebuildRepo(DID, { requireDiff: true });
    expect(result).toMatchObject({ success: true, rev: NEW, recoveredSince: OLD, recovered: [{ rkey: "3jzfcijpj2z2b" }] });
  });

  it("with requireDiff, does not move the head past records it could not read", async () => {
    const t = await gap({ diff: () => new Response("not a car", { status: 200 }) });
    expect((await t.rebuilder.rebuildRepo(DID, { requireDiff: true })).success).toBe(false);
    expect(await t.rev()).toBe(OLD);
  });

  it("never contacts a blocked PDS host", async () => {
    const t = await gap({ isBlockedHost: async (host) => host === "pds.example.com" });
    expect(await t.rebuilder.rebuildRepo(DID)).toEqual({ success: false, reason: "PDS host blocked" });
    expect(t.fetchImpl.mock.calls.map((call) => String(call[0]))).toEqual([PLC]);
  });

  it("publishes and stores nothing once its caller may not continue", async () => {
    const t = await gap();
    const publishRecovered = vi.fn(async () => undefined);
    const result = await t.rebuilder.rebuildRepo(DID, { publishRecovered, mayContinue: () => false });
    expect(result.success).toBe(false);
    expect(publishRecovered).not.toHaveBeenCalled();
    expect(await t.rev()).toBe(OLD);
  });

  it("does not move the head back when verified commits moved it on meanwhile", async () => {
    const t = await gap();
    const state = (await t.repoRegistry.getRepoState(DID))!;
    await t.rebuilder.rebuildRepo(DID, {
      publishRecovered: async () => { await t.repoRegistry.update({ ...state, rev: "3jzfcijpj2z4a", rootCid: "bafynewer" }); },
    });
    expect(await t.repoRegistry.getRepoState(DID)).toMatchObject({ rev: "3jzfcijpj2z4a", rootCid: "bafynewer" });
  });
});

describe("HttpAtSyncRebuilder.fetchProvenRecord", () => {
  const RECORD_URL = (rkey: string) =>
    `https://pds.example.com/xrpc/com.atproto.sync.getRecord?did=did%3Aplc%3Aalice&collection=app.bsky.feed.post&rkey=${rkey}`;

  /** A repo of two posts in one MST node (left subtree holding a third), signed, as getRecord serves it. */
  async function provenRepo(opts: { signer?: KeyObject; tamperRecord?: boolean } = {}) {
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const publicJwk = pair.publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    const early = await blockOf({ $type: "app.bsky.feed.post", text: "first", createdAt: "2026-12-05T09:00:00Z" });
    const wanted = await blockOf({ $type: "app.bsky.feed.post", text: "the parent post", createdAt: "2026-12-05T10:00:00Z" });
    const later = await blockOf({ $type: "app.bsky.feed.post", text: "later", createdAt: "2026-12-05T11:00:00Z" });
    const left = await blockOf({ l: null, e: [{ p: 0, k: bytes("app.bsky.feed.post/3jzfcijpj2z2a"), v: early.cid, t: null }] });
    const root = await blockOf({
      l: left.cid,
      e: [
        { p: 0, k: bytes("app.bsky.feed.post/3jzfcijpj2z2c"), v: wanted.cid, t: null },
        { p: 19, k: bytes("3jzfcijpj2z2e"), v: later.cid, t: null },
      ],
    });
    const unsigned = { did: DID, version: 3, data: root.cid, rev: "3jzfcijpj2z3c", prev: null };
    const commit = await blockOf({ ...unsigned, sig: signLowS(dagCbor.encode(unsigned), opts.signer ?? pair.privateKey) });
    const recordBlock = opts.tamperRecord ? { cid: wanted.cid, bytes: later.bytes } : wanted;
    return { publicJwk, commit, root, left, wanted, recordBlock };
  }

  function serving(publicJwk: Record<string, unknown>, cars: Record<string, Uint8Array>) {
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === PLC) return jsonResponse(didDocument(publicJwk));
      const car = cars[url];
      if (car) return bytesResponse(car, "application/vnd.ipld.car");
      return new Response(JSON.stringify({ error: "RecordNotFound" }), { status: 400, headers: { "content-type": "application/json" } });
    });
  }

  it("returns the record the author's repo holds, proven by the signed commit", async () => {
    const repo = await provenRepo();
    const car = await encodeCar(repo.commit.cid, [repo.commit, repo.root, repo.wanted]);
    const rebuilder = makeRebuilder(serving(repo.publicJwk, { [RECORD_URL("3jzfcijpj2z2c")]: car }), new InMemoryAtprotoRepoRegistry());

    const result = await rebuilder.fetchProvenRecord(DID, "app.bsky.feed.post", "3jzfcijpj2z2c");

    expect(result).toMatchObject({ status: "found", rev: "3jzfcijpj2z3c", cid: repo.wanted.cid.toString(), record: { text: "the parent post" } });
  });

  it("proves a record is absent when the path to its key holds no entry", async () => {
    const repo = await provenRepo();
    // 3jzfcijpj2z2b sorts between ...2a (left subtree) and ...2c: the left node is the proof.
    const car = await encodeCar(repo.commit.cid, [repo.commit, repo.root, repo.left]);
    const rebuilder = makeRebuilder(serving(repo.publicJwk, { [RECORD_URL("3jzfcijpj2z2b")]: car }), new InMemoryAtprotoRepoRegistry());

    expect(await rebuilder.fetchProvenRecord(DID, "app.bsky.feed.post", "3jzfcijpj2z2b")).toEqual({ status: "absent", rev: "3jzfcijpj2z3c" });
  });

  it("refuses a record block that doesn't match, a commit signed by another key, and a missing path", async () => {
    const tampered = await provenRepo({ tamperRecord: true });
    const tamperedCar = await encodeCar(tampered.commit.cid, [tampered.commit, tampered.root, tampered.recordBlock]);
    const first = await makeRebuilder(serving(tampered.publicJwk, { [RECORD_URL("3jzfcijpj2z2c")]: tamperedCar }), new InMemoryAtprotoRepoRegistry())
      .fetchProvenRecord(DID, "app.bsky.feed.post", "3jzfcijpj2z2c");
    expect(first).toMatchObject({ status: "failed" });

    const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const forged = await provenRepo({ signer: other.privateKey });
    const forgedCar = await encodeCar(forged.commit.cid, [forged.commit, forged.root, forged.wanted]);
    const second = await makeRebuilder(serving(forged.publicJwk, { [RECORD_URL("3jzfcijpj2z2c")]: forgedCar }), new InMemoryAtprotoRepoRegistry())
      .fetchProvenRecord(DID, "app.bsky.feed.post", "3jzfcijpj2z2c");
    expect(second).toMatchObject({ status: "failed", reason: expect.stringMatching(/signature/) });

    const repo = await provenRepo();
    const partial = await encodeCar(repo.commit.cid, [repo.commit, repo.root]);
    const third = await makeRebuilder(serving(repo.publicJwk, { [RECORD_URL("3jzfcijpj2z2a")]: partial }), new InMemoryAtprotoRepoRegistry())
      .fetchProvenRecord(DID, "app.bsky.feed.post", "3jzfcijpj2z2a");
    expect(third).toMatchObject({ status: "failed", reason: expect.stringMatching(/missing MST node/) });
  });

  it("does not contact a blocked PDS host", async () => {
    const repo = await provenRepo();
    const fetchImpl = serving(repo.publicJwk, {});
    const rebuilder = new HttpAtSyncRebuilder({
      repoRegistry: new InMemoryAtprotoRepoRegistry(),
      identityResolver: new HttpAtIdentityResolver({ fetchImpl }),
      fetchImpl,
      isBlockedHost: async (host) => host === "pds.example.com",
    });
    expect(await rebuilder.fetchProvenRecord(DID, "app.bsky.feed.post", "3jzfcijpj2z2c")).toMatchObject({ status: "failed", reason: "PDS host blocked" });
    expect(fetchImpl.mock.calls.map((call) => String(call[0])).some((url) => url.includes("getRecord"))).toBe(false);
  });

  it("limits record reads per PDS host", async () => {
    const repo = await provenRepo();
    const car = await encodeCar(repo.commit.cid, [repo.commit, repo.root, repo.wanted]);
    const fetchImpl = serving(repo.publicJwk, { [RECORD_URL("3jzfcijpj2z2c")]: car });
    const rebuilder = new HttpAtSyncRebuilder({
      repoRegistry: new InMemoryAtprotoRepoRegistry(),
      identityResolver: new HttpAtIdentityResolver({ fetchImpl: fetchImpl as unknown as typeof fetch, maxAttempts: 1 }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      maxAttempts: 1,
      recordReadsPerHostPerMinute: 2,
    });
    expect((await rebuilder.fetchProvenRecord(DID, "app.bsky.feed.post", "3jzfcijpj2z2c")).status).toBe("found");
    expect((await rebuilder.fetchProvenRecord(DID, "app.bsky.feed.post", "3jzfcijpj2z2c")).status).toBe("found");
    expect(await rebuilder.fetchProvenRecord(DID, "app.bsky.feed.post", "3jzfcijpj2z2c")).toMatchObject({ status: "failed", reason: "rate-limited" });
  });

  it("reports a record the PDS doesn't have", async () => {
    const repo = await provenRepo();
    const rebuilder = makeRebuilder(serving(repo.publicJwk, {}), new InMemoryAtprotoRepoRegistry());
    expect(await rebuilder.fetchProvenRecord(DID, "app.bsky.feed.post", "3jzfcijpj2z2z")).toEqual({ status: "absent", rev: "" });
  });
});

describe("HttpAtSyncRebuilder.listOriginRecords", () => {
  const LIST_URL = "https://pds.example.com/xrpc/com.atproto.repo.listRecords?repo=did%3Aplc%3Aalice&collection=app.bsky.graph.listitem&limit=100";

  it("lists a collection from the DID's own PDS, keeping only that repo's records of that collection", async () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const publicJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === PLC) return jsonResponse(didDocument(publicJwk));
      if (url === LIST_URL) {
        return jsonResponse({
          cursor: "next",
          records: [
            { uri: `at://${DID}/app.bsky.graph.listitem/1`, cid: "bafyone", value: { subject: "did:plc:bob" } },
            { uri: "at://did:plc:mallory/app.bsky.graph.listitem/2", cid: "bafytwo", value: { subject: "did:plc:eve" } },
            { uri: `at://${DID}/app.bsky.feed.post/3`, cid: "bafythree", value: { text: "x" } },
          ],
        });
      }
      return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
    });
    const rebuilder = makeRebuilder(fetchImpl, new InMemoryAtprotoRepoRegistry());
    const page = await rebuilder.listOriginRecords(DID, "app.bsky.graph.listitem", { limit: 100 });
    expect(page).toEqual({
      status: "found",
      records: [{ uri: `at://${DID}/app.bsky.graph.listitem/1`, cid: "bafyone", value: { subject: "did:plc:bob" } }],
      cursor: "next",
      pdsEndpoint: "https://pds.example.com",
    });
  });

  it("never contacts a blocked PDS host", async () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const publicJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) =>
      String(input) === PLC ? jsonResponse(didDocument(publicJwk)) : new Response("{}", { status: 500 }));
    const identityResolver = new HttpAtIdentityResolver({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolveTxtImpl: vi.fn().mockResolvedValue([]),
      maxAttempts: 1,
    });
    const rebuilder = new HttpAtSyncRebuilder({
      repoRegistry: new InMemoryAtprotoRepoRegistry(),
      identityResolver,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      maxAttempts: 1,
      isBlockedHost: async (host) => host === "pds.example.com",
    });
    expect(await rebuilder.listOriginRecords(DID, "app.bsky.graph.listitem")).toEqual({
      status: "failed",
      reason: "PDS host blocked",
      pdsHost: "pds.example.com",
    });
    expect(fetchImpl.mock.calls.map((call) => String(call[0]))).toEqual([PLC]);
  });
});
