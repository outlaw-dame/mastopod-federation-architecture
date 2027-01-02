/**
 * Test double of one Pod repository shard's internal HTTP endpoint (activity-pods `lib/atproto-repo/repo-http.mts`
 * and `repo-writer.mts`, merged in activity-pods #541).
 *
 * It follows the merged contract: routes, bearer-token auth, JSON `{error, message}` errors with the writer's status
 * codes and names, the write checks (≤ 200 writes, NSIDs and record keys, `$type` equal to the collection, DAG-CBOR
 * encodable, create/update/delete existence, `swapCommit`/`swapRecord`), idempotency receipts (same key and request
 * replays, same key and another request is 409 IdempotencyKeyReused), listRecords order and cursors, and a streamed
 * CAR (with `since`) carrying the Atproto-Repo-Rev header.
 *
 * Commits are real: an in-memory `@atproto/repo` with a secp256k1 key per DID, so every CAR it serves verifies with
 * `verifyRepoCar` against the DID's key. Only storage differs (memory instead of one SQLite file per Pod).
 */

import http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Secp256k1Keypair } from '@atproto/crypto';
import { MemoryBlockstore, Repo, WriteOpAction, getRecords, writeCarStream, type RecordWriteOp } from '@atproto/repo';
import { encode } from '@atproto/lex-cbor';
import { cidForCbor, parseCid, type LexMap, type LexValue } from '@atproto/lex-data';
import { jsonToLex, lexToJson } from '@atproto/lex-json';
import { TID } from '@atproto/common-web';
import { isValidNsid, isValidRecordKey, isValidTid } from '@atproto/syntax';

const PREFIX = '/internal/atproto/repo/';
const PLC_DID_RE = /^did:plc:[a-z2-7]{24}$/;

class ShardError extends Error {
  public constructor(public readonly status: number, public readonly type: string, message: string) {
    super(message);
  }
}

interface StoredRepo {
  did: string;
  keypair: Secp256k1Keypair;
  storage: MemoryBlockstore;
  head: { cid: string; dataCid: string; rev: string };
  /** Revision that first wrote each block still in storage (for `since`). */
  blockRevs: Map<string, string>;
  /** uri -> record CID. */
  records: Map<string, { cid: string; collection: string; rkey: string }>;
  receipts: Map<string, { hash: string; result: unknown }>;
  /** Hosting status (getRepoStatus / listRepos); active when unset. */
  status?: string;
}

export interface FakeShardRequest {
  method: string;
  route: string;
  query: Record<string, string>;
  body?: unknown;
  authorization?: string;
}

export interface FakeShardFault {
  route: string;
  /** Answer this status/error instead of serving the request. */
  status?: number;
  error?: string;
  /** Serve the request (commit it), then drop the connection before answering. */
  dropAfterServing?: boolean;
  /** How many matching requests this fault applies to. */
  times: number;
}

const ONE_PER_SUBJECT = [
  'app.bsky.graph.follow',
  'app.bsky.graph.block',
  'app.bsky.graph.listblock',
  'app.bsky.feed.like',
  'app.bsky.feed.repost',
];

function subjectOf(record: unknown): string {
  const subject = (record as { subject?: string | { uri?: string } }).subject;
  return (typeof subject === 'string' ? subject : subject?.uri) ?? '';
}

export class FakePodRepoShard {
  public readonly requests: FakeShardRequest[] = [];
  public readonly faults: FakeShardFault[] = [];
  /** Commits actually applied (replayed receipts do not count). */
  public commitCount = 0;
  /** Bytes of the last CAR stream started, and how many were written before it ended. */
  public carStreamsOpened = 0;
  public carStreamsClosedEarly = 0;
  /** Chunk size of streamed CARs, small to prove the client streams. */
  public carChunkBytes = 512;
  /** Delay between streamed CAR chunks (ms). */
  public carChunkDelayMs = 0;
  private readonly repos = new Map<string, StoredRepo>();
  private server: http.Server | null = null;
  public url = '';

  public constructor(
    private readonly token: string,
    private readonly ownsDid: (did: string) => boolean = () => true,
  ) {}

  public static async start(token: string, ownsDid?: (did: string) => boolean): Promise<FakePodRepoShard> {
    const shard = new FakePodRepoShard(token, ownsDid);
    await shard.listen();
    return shard;
  }

  public async listen(): Promise<void> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  public async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Genesis commit (formatInitCommit) for `did`, signed by a fresh secp256k1 key. */
  public async createRepo(did: string): Promise<{ didKey: string; cid: string; rev: string }> {
    const keypair = await Secp256k1Keypair.create();
    const storage = new MemoryBlockstore();
    const commit = await Repo.formatInitCommit(storage, did, keypair);
    await storage.applyCommit(commit);
    const repo = await Repo.load(storage, commit.cid);
    const blockRevs = new Map<string, string>();
    for (const cid of commit.newBlocks.cids()) blockRevs.set(cid.toString(), commit.rev);
    this.repos.set(did, {
      did,
      keypair,
      storage,
      head: { cid: commit.cid.toString(), dataCid: repo.data.pointer.toString(), rev: commit.rev },
      blockRevs,
      records: new Map(),
      receipts: new Map(),
    });
    return { didKey: keypair.did(), cid: commit.cid.toString(), rev: commit.rev };
  }

  public didKeyOf(did: string): string {
    const repo = this.repos.get(did);
    if (!repo) throw new Error(`no repo for ${did}`);
    return repo.keypair.did();
  }

  /** A signature by the repository's key, as ActivityPods makes one for a service token. */
  public async sign(did: string, bytes: Uint8Array): Promise<Uint8Array> {
    const repo = this.repos.get(did);
    if (!repo) throw new Error(`no repo for ${did}`);
    return repo.keypair.sign(bytes);
  }

  public headOf(did: string): { cid: string; dataCid: string; rev: string } | null {
    return this.repos.get(did)?.head ?? null;
  }

  /** Mark a repository inactive (`deactivated`, `takendown`, ...) or active again (undefined). */
  public setStatus(did: string, status: string | undefined): void {
    const repo = this.repos.get(did);
    if (!repo) throw new Error(`no repo for ${did}`);
    repo.status = status;
  }

  public recordCount(did: string): number {
    return this.repos.get(did)?.records.size ?? 0;
  }

  public requestsFor(route: string): FakeShardRequest[] {
    return this.requests.filter((request) => request.route === route);
  }

  private takeFault(route: string): FakeShardFault | null {
    const fault = this.faults.find((candidate) => candidate.route === route && candidate.times > 0);
    if (!fault) return null;
    fault.times -= 1;
    return fault;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://localhost');
    const route = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : url.pathname;
    const record: FakeShardRequest = {
      method: req.method || 'GET',
      route,
      query: Object.fromEntries(url.searchParams.entries()),
      ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
    };
    this.requests.push(record);
    try {
      const auth = String(req.headers.authorization || '');
      if (!this.token) throw new ShardError(503, 'ServiceUnavailable', 'Internal token is not configured');
      if (auth !== `Bearer ${this.token}`) throw new ShardError(401, 'AuthRequired', 'Unauthorized');
      if (!url.pathname.startsWith(PREFIX)) throw new ShardError(404, 'NotFound', 'Not found');

      const fault = this.takeFault(route);
      if (fault && !fault.dropAfterServing) {
        throw new ShardError(fault.status ?? 503, fault.error ?? 'RepoBusy', 'Injected fault');
      }

      if (req.method === 'POST' && route === 'applyWrites') {
        if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
          throw new ShardError(415, 'InvalidRequest', 'Content-Type must be application/json');
        }
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        record.body = body;
        const result = await this.applyWrites(body);
        if (fault?.dropAfterServing) {
          req.socket.destroy();
          return;
        }
        sendJson(res, 200, result);
        return;
      }
      if (req.method !== 'GET') throw new ShardError(405, 'MethodNotAllowed', 'Method not allowed');
      if (route === 'listRepos') {
        // Keyset by DID ascending over this shard's index (contract §4).
        const limit = Math.min(1000, Math.max(1, Math.floor(Number(url.searchParams.get('limit') ?? 500)) || 500));
        const cursor = url.searchParams.get('cursor') || undefined;
        if (cursor !== undefined && !PLC_DID_RE.test(cursor)) throw new ShardError(400, 'InvalidRequest', 'Invalid cursor');
        const all = [...this.repos.values()]
          .filter((repo) => this.ownsDid(repo.did))
          .filter((repo) => cursor === undefined || repo.did > cursor)
          .sort((a, b) => (a.did < b.did ? -1 : a.did > b.did ? 1 : 0));
        const page = all.slice(0, limit);
        const last = page[page.length - 1];
        sendJson(res, 200, {
          repos: page.map((repo) => ({
            did: repo.did,
            head: repo.head.cid,
            rev: repo.head.rev,
            active: repo.status === undefined,
            ...(repo.status ? { status: repo.status } : {}),
          })),
          ...(all.length > limit && last ? { cursor: last.did } : {}),
        });
        return;
      }
      const did = requireParam(url, 'did');
      const repo = this.repoFor(did);
      switch (route) {
        case 'getHead':
          sendJson(res, 200, { did, ...repo.head });
          return;
        case 'getRecord': {
          const collection = requireParam(url, 'collection');
          const rkey = requireParam(url, 'rkey');
          if (!isValidNsid(collection) || !isValidRecordKey(rkey)) {
            throw new ShardError(400, 'InvalidRequest', 'Invalid collection or record key');
          }
          const uri = `at://${did}/${collection}/${rkey}`;
          const row = repo.records.get(uri);
          const cid = url.searchParams.get('cid');
          if (!row || (cid && cid !== row.cid)) throw new ShardError(404, 'RecordNotFound', 'Record not found');
          const value = await repo.storage.readRecord(parseCid(row.cid));
          sendJson(res, 200, { uri, cid: row.cid, value: lexToJson(value) });
          return;
        }
        case 'listRecords': {
          const collection = requireParam(url, 'collection');
          if (!isValidNsid(collection)) throw new ShardError(400, 'InvalidRequest', 'Invalid collection');
          const limit = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get('limit') ?? 50)) || 50));
          const cursor = url.searchParams.get('cursor') || undefined;
          if (cursor !== undefined && !isValidRecordKey(cursor)) throw new ShardError(400, 'InvalidRequest', 'Invalid cursor');
          const ascending = url.searchParams.get('reverse') === 'true';
          const rows = [...repo.records.entries()]
            .filter(([, row]) => row.collection === collection)
            .filter(([, row]) => (cursor ? (ascending ? row.rkey > cursor : row.rkey < cursor) : true))
            .sort(([, a], [, b]) => (a.rkey < b.rkey ? -1 : a.rkey > b.rkey ? 1 : 0) * (ascending ? 1 : -1))
            .slice(0, limit);
          const records = [];
          for (const [uri, row] of rows) {
            records.push({ uri, cid: row.cid, value: lexToJson(await repo.storage.readRecord(parseCid(row.cid))) });
          }
          const last = rows[rows.length - 1];
          sendJson(res, 200, rows.length === limit && last ? { records, cursor: last[1].rkey } : { records });
          return;
        }
        case 'describeRepo': {
          const collections = [...new Set([...repo.records.values()].map((row) => row.collection))].sort();
          sendJson(res, 200, { did, rev: repo.head.rev, collections });
          return;
        }
        case 'getRepoStatus':
          sendJson(res, 200, {
            did,
            active: repo.status === undefined,
            ...(repo.status ? { status: repo.status } : {}),
            rev: repo.head.rev,
          });
          return;
        case 'getRecordProof': {
          const collection = requireParam(url, 'collection');
          const rkey = requireParam(url, 'rkey');
          if (!isValidNsid(collection) || !isValidRecordKey(rkey)) {
            throw new ShardError(400, 'InvalidRequest', 'Invalid collection or record key');
          }
          // The reference PDS's sync.getRecord: signed commit (root), MST path, and the record block if it exists.
          this.carStreamsOpened += 1;
          res.writeHead(200, {
            'Content-Type': 'application/vnd.ipld.car',
            'Cache-Control': 'no-store',
            'Atproto-Repo-Rev': repo.head.rev,
          });
          for await (const chunk of getRecords(repo.storage, parseCid(repo.head.cid), [{ collection, rkey }])) {
            for (let offset = 0; offset < chunk.length; offset += this.carChunkBytes) {
              if (res.destroyed) return;
              if (this.carChunkDelayMs) await new Promise((resolve) => setTimeout(resolve, this.carChunkDelayMs));
              res.write(chunk.subarray(offset, offset + this.carChunkBytes));
            }
          }
          res.end();
          return;
        }
        case 'getRepo': {
          const since = url.searchParams.get('since') || undefined;
          if (since !== undefined && !isValidTid(since)) throw new ShardError(400, 'InvalidRequest', 'since must be a revision (TID)');
          await this.streamCar(repo, since, res);
          return;
        }
        default:
          throw new ShardError(404, 'NotFound', 'Not found');
      }
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const shardError = error instanceof ShardError ? error : new ShardError(500, 'InternalServerError', 'Internal error');
      sendJson(res, shardError.status, { error: shardError.type, message: shardError.message });
    }
  }

  private repoFor(did: string): StoredRepo {
    if (!PLC_DID_RE.test(did)) throw new ShardError(400, 'InvalidDid', 'Unsupported or malformed DID');
    if (!this.ownsDid(did)) throw new ShardError(503, 'WrongShard', 'This repository shard does not own the account');
    const repo = this.repos.get(did);
    if (!repo) throw new ShardError(404, 'RepoNotFound', 'Repository not found');
    return repo;
  }

  private async applyWrites(body: Record<string, unknown>): Promise<unknown> {
    const did = body['did'];
    if (typeof did !== 'string' || !PLC_DID_RE.test(did)) throw new ShardError(400, 'InvalidDid', 'Unsupported or malformed DID');
    if (!this.ownsDid(did)) throw new ShardError(503, 'WrongShard', 'This repository shard does not own the account');
    const writes = body['writes'];
    if (!Array.isArray(writes) || writes.length === 0) throw new ShardError(400, 'InvalidRequest', 'writes must be a non-empty array');
    if (writes.length > 200) throw new ShardError(400, 'InvalidRequest', 'At most 200 writes per commit');
    const key = body['idempotencyKey'];
    if (key !== undefined && (typeof key !== 'string' || !key || key.length > 200)) {
      throw new ShardError(400, 'InvalidRequest', 'idempotencyKey must be 1-200 characters');
    }
    if (body['internal'] !== undefined && JSON.stringify(body['internal']).length > 16 * 1024) {
      throw new ShardError(400, 'InvalidRequest', 'internal must be an object of at most 16384 bytes');
    }
    const hash = requestHash(body);
    const requested = writes.map((write, index) => prepareWrite(did, write as Record<string, unknown>, index));
    for (const write of requested) if (write.bytes) write.cid = (await cidForCbor(write.bytes)).toString();
    const paths = new Set<string>();
    for (const write of requested) {
      if (paths.has(write.uri)) throw new ShardError(400, 'InvalidRequest', 'A record may be written only once per commit');
      paths.add(write.uri);
    }
    const repo = this.repos.get(did);
    if (key !== undefined && repo) {
      const receipt = repo.receipts.get(key as string);
      if (receipt) {
        if (receipt.hash !== hash) throw new ShardError(409, 'IdempotencyKeyReused', 'Idempotency key was used for another request');
        return receipt.result;
      }
    }
    if (!repo) throw new ShardError(404, 'RepoNotFound', 'Repository not found');
    const swapCommit = body['swapCommit'];
    if (swapCommit !== undefined && swapCommit !== repo.head.cid) {
      throw new ShardError(400, 'InvalidSwap', 'Commit was at a different revision');
    }
    for (const write of requested) {
      const existing = repo.records.get(write.uri);
      if (write.op.action === WriteOpAction.Create && existing) throw new ShardError(400, 'InvalidRequest', 'Record already exists');
      if (write.op.action !== WriteOpAction.Create && !existing) throw new ShardError(400, 'RecordNotFound', 'Record not found');
      if (write.hasSwapRecord && (write.swapRecord ?? null) !== (existing?.cid ?? null)) {
        throw new ShardError(400, 'InvalidSwap', 'Record was at a different version');
      }
    }
    // One follow, block, like or repost per subject: a new one replaces earlier copies in the same commit.
    const written = new Set<string>();
    for (const { op } of requested) {
      if (op.action !== WriteOpAction.Delete && ONE_PER_SUBJECT.includes(op.collection)) {
        written.add(`${op.collection} ${subjectOf(op.record)}`);
      }
    }
    const replaced = [];
    for (const [uri, { cid, collection, rkey }] of written.size ? repo.records : []) {
      if (!ONE_PER_SUBJECT.includes(collection) || paths.has(uri)) continue;
      const subject = subjectOf(await repo.storage.readRecord(parseCid(cid)));
      if (written.has(`${collection} ${subject}`)) {
        replaced.push(prepareWrite(did, { action: 'delete', collection, rkey }, replaced.length));
      }
    }
    const prepared = [...requested, ...replaced];
    const loaded = await Repo.load(repo.storage, parseCid(repo.head.cid));
    const commit = await loaded.formatCommit(prepared.map((write) => write.op), repo.keypair);
    await repo.storage.applyCommit(commit);
    for (const cid of commit.newBlocks.cids()) {
      if (!repo.blockRevs.has(cid.toString())) repo.blockRevs.set(cid.toString(), commit.rev);
    }
    for (const cid of commit.removedCids.toList()) {
      if (!commit.newBlocks.has(cid)) repo.blockRevs.delete(cid.toString());
    }
    const after = await Repo.load(repo.storage, commit.cid);
    repo.head = { cid: commit.cid.toString(), dataCid: after.data.pointer.toString(), rev: commit.rev };
    const results = [];
    for (const write of prepared) {
      if (write.op.action === WriteOpAction.Delete) {
        repo.records.delete(write.uri);
        results.push({ action: 'delete', uri: write.uri });
      } else {
        repo.records.set(write.uri, { cid: write.cid!, collection: write.op.collection, rkey: write.op.rkey });
        results.push({ action: write.op.action, uri: write.uri, cid: write.cid });
      }
    }
    const result = {
      commit: { cid: commit.cid.toString(), rev: commit.rev },
      results: results.slice(0, requested.length),
      ...(replaced.length ? { removed: replaced.map((write) => write.uri) } : {}),
    };
    if (key !== undefined) repo.receipts.set(key as string, { hash, result });
    this.commitCount += 1;
    return result;
  }

  private async streamCar(repo: StoredRepo, since: string | undefined, res: http.ServerResponse): Promise<void> {
    this.carStreamsOpened += 1;
    const head = repo.head;
    const blocks = [...repo.storage.blocks]
      .filter(({ cid }) => !since || (repo.blockRevs.get(cid.toString()) ?? '') > since)
      .sort((a, b) => (a.cid.toString() < b.cid.toString() ? -1 : 1));
    res.writeHead(200, {
      'Content-Type': 'application/vnd.ipld.car',
      'Cache-Control': 'no-store',
      'Atproto-Repo-Rev': head.rev,
    });
    let closedEarly = false;
    res.on('close', () => {
      if (!res.writableFinished) closedEarly = true;
    });
    for await (const chunk of writeCarStream(parseCid(head.cid), blocks)) {
      for (let offset = 0; offset < chunk.length; offset += this.carChunkBytes) {
        if (res.destroyed || closedEarly) {
          this.carStreamsClosedEarly += 1;
          return;
        }
        if (this.carChunkDelayMs) await new Promise((resolve) => setTimeout(resolve, this.carChunkDelayMs));
        if (!res.write(chunk.subarray(offset, offset + this.carChunkBytes)) && !res.destroyed && !closedEarly) {
          await new Promise<void>((resolve) => {
            res.once('drain', resolve);
            res.once('close', resolve);
          });
        }
      }
    }
    if (!res.destroyed) res.end();
  }
}

interface PreparedWrite {
  op: RecordWriteOp;
  uri: string;
  cid: string | null;
  bytes: Uint8Array | null;
  hasSwapRecord: boolean;
  swapRecord: string | null | undefined;
}

function prepareWrite(did: string, input: Record<string, unknown>, index: number): PreparedWrite {
  const action = input['action'];
  const collection = input['collection'];
  if (action !== 'create' && action !== 'update' && action !== 'delete') {
    throw new ShardError(400, 'InvalidRequest', `writes[${index}].action must be create, update or delete`);
  }
  if (typeof collection !== 'string' || !isValidNsid(collection)) {
    throw new ShardError(400, 'InvalidRequest', `writes[${index}].collection is not an NSID`);
  }
  let rkey = input['rkey'];
  if (rkey === undefined && action === 'create') rkey = TID.nextStr();
  if (typeof rkey !== 'string' || !isValidRecordKey(rkey)) {
    throw new ShardError(400, 'InvalidRequest', `writes[${index}].rkey is not a valid record key`);
  }
  const hasSwapRecord = Object.prototype.hasOwnProperty.call(input, 'swapRecord');
  const swapRecord = input['swapRecord'] as string | null | undefined;
  const uri = `at://${did}/${collection}/${rkey}`;
  if (action === 'delete') {
    return { op: { action: WriteOpAction.Delete, collection, rkey } as RecordWriteOp, uri, cid: null, bytes: null, hasSwapRecord, swapRecord };
  }
  const value = input['value'];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ShardError(400, 'InvalidRequest', `writes[${index}].value must be an object`);
  }
  if ((value as { $type?: unknown }).$type !== collection) {
    throw new ShardError(400, 'InvalidRequest', `writes[${index}].value.$type must equal the collection`);
  }
  let record: LexValue;
  let bytes: Uint8Array;
  try {
    record = jsonToLex(value as Parameters<typeof jsonToLex>[0]);
    bytes = encode(record);
  } catch (error) {
    throw new ShardError(400, 'InvalidRequest', `writes[${index}].value is not a valid ATProto record: ${(error as Error).message}`);
  }
  if (bytes.length > 1_000_000) throw new ShardError(400, 'RecordTooLarge', `writes[${index}] record is too large`);
  return {
    op: {
      action: action === 'create' ? WriteOpAction.Create : WriteOpAction.Update,
      collection,
      rkey,
      record: record as LexMap,
    } as RecordWriteOp,
    uri,
    cid: null,
    bytes,
    hasSwapRecord,
    swapRecord,
  };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The writer's request fingerprint (repo-writer.mts requestHash), copied so receipts behave the same. */
function requestHash(input: Record<string, unknown>): string {
  const writes = input['writes'] as Array<Record<string, unknown>>;
  return sha256Hex(
    JSON.stringify({
      swapCommit: input['swapCommit'] ?? null,
      writes: writes.map((w) => ({
        action: w['action'],
        collection: w['collection'],
        rkey: w['rkey'] ?? null,
        swapRecord: w['swapRecord'] === undefined ? '<unset>' : w['swapRecord'],
        value: w['value'] === undefined ? null : sha256Hex(JSON.stringify(w['value'])),
      })),
    }),
  );
}

function requireParam(url: URL, name: string): string {
  const value = url.searchParams.get(name);
  if (value === null || value === '') throw new ShardError(400, 'InvalidRequest', `Missing ${name}`);
  return value;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const chunk of req) parts.push(chunk as Buffer);
  return Buffer.concat(parts).toString('utf8');
}

/** A did:plc whose sha256 first byte (vshard) is in `vshards` (for multi-shard tests). */
export function didInVshards(vshards: (vshard: string) => boolean, seed = 'test'): string {
  for (let n = 0; n < 100_000; n += 1) {
    const suffix = createHash('sha256').update(`${seed}:${n}`).digest('hex');
    const did = `did:plc:${base32(suffix).slice(0, 24)}`;
    const vshard = createHash('sha256').update(did, 'utf8').digest('hex').slice(0, 2);
    if (vshards(vshard)) return did;
  }
  throw new Error('no DID found');
}

function base32(hex: string): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let out = '';
  for (const char of hex) out += alphabet[Number.parseInt(char, 16) * 2 % 32];
  return out;
}
