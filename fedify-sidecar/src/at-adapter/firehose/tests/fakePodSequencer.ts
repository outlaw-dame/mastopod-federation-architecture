/**
 * Test double of the Pod sequencer's internal `events` endpoint (Phase 3 contract §4, activity-pods `repo-http.mts`),
 * so the sidecar's half can be tested before the pod's half exists:
 *
 *   GET /internal/atproto/repo/events?cursor=<seq>&limit=<n<=1000>&wait=<ms<=25000>
 *     200 application/vnd.atproto.frames: per frame a 4-byte big-endian length then the frame bytes, seq > cursor
 *     no cursor: only frames newer than the head at request time; long-poll up to `wait` ms when nothing is newer
 *     headers Atproto-Seq-Head, Atproto-Seq-Oldest, Atproto-Outdated-Cursor: true (cursor older than the window)
 *     400 {"error":"FutureCursor"} for a cursor above the head
 *
 * with the same Bearer token as the other internal routes. Frames are real subscribeRepos messages (DAG-CBOR header
 * and body with `seq` and `time`), written in small chunks so the client's framing is tested across chunk boundaries.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { encode } from 'cborg';

export interface FakeSequencedFrame {
  seq: number;
  bytes: Uint8Array;
}

export class FakePodSequencer {
  public readonly frames: FakeSequencedFrame[] = [];
  public readonly requests: Array<{ query: Record<string, string>; authorization?: string }> = [];
  /** Answer this many requests with 503 ShardUnavailable. */
  public failNext = 0;
  /** Answer requests with this content type instead (protocol-error tests). */
  public contentTypeOverride: string | null = null;
  /** Bytes per written chunk. */
  public chunkBytes = 7;
  /** Requests currently long-polling. */
  public waiting = 0;
  /** Bytes per answer, about (at least one frame), as the Pod sequencer caps a page at ~8 MiB. */
  public maxPageBytes = Infinity;
  public url = '';
  private nextSeq = 1;
  private oldest = 1;
  private server: http.Server | null = null;
  private readonly waiters = new Set<() => void>();

  public constructor(private readonly token: string) {}

  public static async start(token: string): Promise<FakePodSequencer> {
    const sequencer = new FakePodSequencer(token);
    await sequencer.listen();
    return sequencer;
  }

  public get head(): number {
    return this.nextSeq - 1;
  }

  public async listen(): Promise<void> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  public async close(): Promise<void> {
    for (const wake of this.waiters) wake();
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Sequence one frame (a `#identity` event for `did`, or `#commit` when `kind` says so) and wake long-polls. */
  public append(did: string, kind: '#identity' | '#account' | '#commit' = '#identity', padding = 0): FakeSequencedFrame {
    const seq = this.nextSeq++;
    const time = new Date(Date.UTC(2026, 11, 12, 12, 0, seq % 60)).toISOString();
    const body =
      kind === '#commit'
        ? { seq, rebase: false, tooBig: false, repo: did, rev: `3kaaaaaaaa${String(seq).padStart(3, 'a')}`, since: null, blocks: new Uint8Array([seq % 256, 1, 2, 3]), ops: [], blobs: [], time }
        : kind === '#account'
          ? { seq, did, time, active: true }
          : { seq, did, time, handle: `${'u'.repeat(padding)}user${seq}.test` };
    const header = encode({ op: 1, t: kind });
    const payload = encode(body);
    const bytes = new Uint8Array(header.length + payload.length);
    bytes.set(header, 0);
    bytes.set(payload, header.length);
    const frame = { seq, bytes };
    this.frames.push(frame);
    const waiters = [...this.waiters];
    this.waiters.clear();
    for (const wake of waiters) wake();
    return frame;
  }

  /** Drop frames older than `seq` (retention). */
  public trimBefore(seq: number): void {
    this.oldest = seq;
    while (this.frames.length > 0 && this.frames[0]!.seq < seq) this.frames.shift();
  }

  /** Forget everything and start numbering at 1 again (a sequencer reset). */
  public reset(): void {
    this.frames.length = 0;
    this.nextSeq = 1;
    this.oldest = 1;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://localhost');
    const query = Object.fromEntries(url.searchParams.entries());
    this.requests.push({ query, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) });
    if (req.headers.authorization !== `Bearer ${this.token}`) return sendJson(res, 401, { error: 'AuthRequired', message: 'Unauthorized' });
    if (url.pathname !== '/internal/atproto/repo/events') return sendJson(res, 404, { error: 'NotFound', message: 'Not found' });
    if (this.failNext > 0) {
      this.failNext -= 1;
      return sendJson(res, 503, { error: 'ShardUnavailable', message: 'Injected fault' });
    }
    const limit = Math.min(1000, Math.max(1, Number(query['limit'] ?? 1000) || 1000));
    const wait = Math.min(25_000, Math.max(0, Number(query['wait'] ?? 0) || 0));
    let after: number;
    let outdated = false;
    if (query['cursor'] !== undefined) {
      const cursor = Number(query['cursor']);
      if (!Number.isSafeInteger(cursor) || cursor < 0) return sendJson(res, 400, { error: 'InvalidRequest', message: 'Invalid cursor' });
      if (cursor > this.head) return sendJson(res, 400, { error: 'FutureCursor', message: 'Cursor is ahead of the head' });
      outdated = cursor < this.oldest - 1;
      after = outdated ? this.oldest - 1 : cursor;
    } else {
      after = this.head;
    }

    const page = (): FakeSequencedFrame[] => {
      const out: FakeSequencedFrame[] = [];
      let bytes = 0;
      for (const frame of this.frames.filter((f) => f.seq > after).slice(0, limit)) {
        if (out.length > 0 && bytes + frame.bytes.length > this.maxPageBytes) break;
        out.push(frame);
        bytes += frame.bytes.length;
      }
      return out;
    };
    let selected = page();
    if (selected.length === 0 && wait > 0) {
      this.waiting += 1;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.waiters.delete(wake);
          resolve();
        }, wait);
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        this.waiters.add(wake);
        req.on('close', wake);
      });
      this.waiting -= 1;
      if (res.destroyed) return;
      selected = page();
    }

    res.writeHead(200, {
      'Content-Type': this.contentTypeOverride ?? 'application/vnd.atproto.frames',
      'Cache-Control': 'no-store',
      'Atproto-Seq-Head': String(this.head),
      ...(this.frames.length > 0 ? { 'Atproto-Seq-Oldest': String(this.frames[0]!.seq) } : {}),
      ...(outdated ? { 'Atproto-Outdated-Cursor': 'true' } : {}),
    });
    const parts: Uint8Array[] = [];
    for (const frame of selected) {
      const prefix = new Uint8Array(4);
      new DataView(prefix.buffer).setUint32(0, frame.bytes.length, false);
      parts.push(prefix, frame.bytes);
    }
    const all = Buffer.concat(parts);
    for (let offset = 0; offset < all.length; offset += this.chunkBytes) {
      if (res.destroyed) return;
      res.write(all.subarray(offset, offset + this.chunkBytes));
    }
    res.end();
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

/** A raw `events` answer body: frames with their 4-byte length prefixes (for hand-made protocol-error cases). */
export function framesBody(frames: Uint8Array[]): Buffer {
  const parts: Uint8Array[] = [];
  for (const bytes of frames) {
    const prefix = new Uint8Array(4);
    new DataView(prefix.buffer).setUint32(0, bytes.length, false);
    parts.push(prefix, bytes);
  }
  return Buffer.concat(parts);
}
