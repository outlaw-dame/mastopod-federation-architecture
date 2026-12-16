import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import type { LabelerAuthority } from "./labeler-authority.js";
import { decodeVerifiedExternalLabelFrame, MAX_EXTERNAL_LABEL_FRAME_BYTES } from "./label-stream-frame.js";
import { labelerDidDocumentUrl } from "./labeler-did-resolution.js";

// Qualification journal only: a bounded, reconstructable receipt buffer on
// the existing Redis/Valkey store. No trimming, reset, or enforcement here.
// A production projection must establish retention and recovery first.
const MAX_BATCHES = 128;
const APPEND = `
local last = redis.call('XREVRANGE', KEYS[1], '+', '-', 'COUNT', 1)
local head = '0-0'
if #last > 0 then
  head = last[1][1]
  local fields = last[1][2]
  if fields[1] ~= 'authority' or fields[2] ~= ARGV[3] or fields[3] ~= 'digest' then
    return 'authority-changed'
  end
  if head == ARGV[2] then
    if #fields == 6 and fields[4] == ARGV[4] and fields[5] == 'frame' and fields[6] == ARGV[5] then return 'duplicate' end
    return 'conflict'
  end
end
if head ~= ARGV[1] then return 'stale' end
if redis.call('XLEN', KEYS[1]) >= tonumber(ARGV[6]) then return 'full' end
redis.call('XADD', KEYS[1], ARGV[2], 'authority', ARGV[3], 'digest', ARGV[4], 'frame', ARGV[5])
return 'appended'
`;
// A bounded, reconstructable projection. Receipts remain the authority.
// The index contains only subject hashes, receipt IDs and receipt digests.
const PROJECT = `
local authority = redis.call('HGET', KEYS[2], 'authority')
local cursor = redis.call('HGET', KEYS[2], 'cursor')
if (authority and not cursor) or (cursor and not authority) then return 'corrupt' end
if authority and authority ~= ARGV[2] then return 'authority-changed' end
local size = redis.call('HLEN', KEYS[2])
if not cursor and size ~= 0 then return 'corrupt' end
if (cursor or '0-0') ~= ARGV[1] then return 'stale' end
local count = tonumber(ARGV[3])
if not count or count < 1 or count > 8 or #ARGV ~= 3 + count * 3 then return 'corrupt' end
if cursor then
  local prior = redis.call('XRANGE', KEYS[1], cursor, cursor, 'COUNT', 1)
  if #prior ~= 1 or prior[1][2][2] ~= ARGV[2] or
      redis.call('HGET', KEYS[2], 'receipt:' .. cursor) ~= prior[1][2][4] then return 'corrupt' end
end
local rows = redis.call('XRANGE', KEYS[1], '(' .. ARGV[1], '+', 'COUNT', count)
if #rows ~= count then return 'stale' end
local updates = {'authority', ARGV[2], 'cursor', rows[count][1]}
for i = 1,count do
  local offset = 4 + (i-1)*3
  local id, fields = rows[i][1], rows[i][2]
  if id ~= ARGV[offset] or #fields ~= 6 or fields[1] ~= 'authority' or fields[2] ~= ARGV[2] or
      fields[3] ~= 'digest' or fields[4] ~= ARGV[offset+1] or fields[5] ~= 'frame' then return 'stale' end
  local receipt = 'receipt:' .. id
  if redis.call('HEXISTS', KEYS[2], receipt) == 1 then return 'corrupt' end
  updates[#updates+1] = receipt
  updates[#updates+1] = fields[4]
  local subjects = cjson.decode(ARGV[offset+2])
  if type(subjects) ~= 'table' or #subjects < 1 or #subjects > 128 then return 'corrupt' end
  for _, subject in ipairs(subjects) do
    if type(subject) ~= 'string' or #subject ~= 64 or not string.match(subject, '^[0-9a-f]+$') then return 'corrupt' end
    local entry = 'subject:' .. subject .. ':' .. id
    if redis.call('HEXISTS', KEYS[2], entry) == 1 then return 'corrupt' end
    updates[#updates+1] = entry
    updates[#updates+1] = fields[4]
  end
end
-- Bound the index by the retained journal's maximum receipts and labels.
if size + #updates/2 - (cursor and 2 or 0) > 16514 then return 'full' end
-- All checks precede this single atomic materialization.
redis.call('HSET', KEYS[2], unpack(updates))
return 'advanced'
`;
// No write or repair: check each expected receipt/subject reference against
// the same bounded journal page under an unchanged projection checkpoint.
const AUDIT_PROJECTED_PAGE = `
local current = redis.call('HGET', KEYS[2], 'cursor')
if not current or current ~= ARGV[1] or redis.call('HGET', KEYS[2], 'authority') ~= ARGV[2] then return 'stale' end
local count = tonumber(ARGV[5])
if not count or count < 1 or count > 8 or #ARGV ~= 5 + count * 3 then return 'corrupt' end
local rows = redis.call('XRANGE', KEYS[1], '(' .. ARGV[3], ARGV[4], 'COUNT', count)
if #rows ~= count then return 'corrupt' end
for i = 1,count do
  local offset = 6 + (i-1)*3
  local id, fields = rows[i][1], rows[i][2]
  if id ~= ARGV[offset] or #fields ~= 6 or fields[1] ~= 'authority' or fields[2] ~= ARGV[2] or
    fields[3] ~= 'digest' or fields[4] ~= ARGV[offset+1] or fields[5] ~= 'frame' or
    redis.call('HGET', KEYS[2], 'receipt:' .. id) ~= fields[4] then return 'corrupt' end
  local subjects = cjson.decode(ARGV[offset+2])
  if type(subjects) ~= 'table' or #subjects < 1 or #subjects > 128 then return 'corrupt' end
  for _, subject in ipairs(subjects) do
    if type(subject) ~= 'string' or #subject ~= 64 or not string.match(subject, '^[0-9a-f]+ string | Uint8Array) => createHash("sha256").update(value).digest("hex");

function authorityDigest(authority: Readonly<LabelerAuthority>): string {
  // Bind the journal to the resolved endpoint AND actual public key.
  return digest(JSON.stringify([authority.did, authority.endpoint,
      authority.publicKeyMultibase, authority.key.export({ type: "spki", format: "der" }).toString("base64")]));
}

export type ExternalLabelAppendResult = "appended" | "duplicate" | "conflict" | "stale" | "full" | "authority-changed";

/** One Redis append is both receipt and checkpoint. No separate cursor write
 * can skip a batch, and a lost response is reconciled by exact retry.
 * Remote sequences may contain gaps; neither receipt nor cursor establishes
 * complete history. Caller must supply freshly authenticated authority.
 * Restart/retention of the backing store remains a separate deployment gate.
 */
export class ExternalLabelReceiptJournal {
  constructor(private readonly redis: Pick<Redis, "eval" | "xrevrange" | "xrange">, private readonly prefix: string) {
    if (!/^[a-zA-Z0-9:_-]{1,128}$/u.test(prefix)) throw Error("Invalid external label journal prefix");
  }
  private key(did: string): string {
    labelerDidDocumentUrl(did);
    return this.prefix + ":external-label-receipts:{" + digest(did) + "}";
  }
  private projectionKey(did: string): string {
    labelerDidDocumentUrl(did);
    return this.prefix + ":external-label-projection:{" + digest(did) + "}";
  }

  /** An index checkpoint over retained receipts only, not complete history,
   * effective label state or disclosure permission. Verify on every resume. */
  async projectedCursor(authority: Readonly<LabelerAuthority>): Promise<number> {
    const key = this.projectionKey(authority.did);
    const state: unknown = await this.redis.eval(
      "local g=redis.call('HGET', KEYS[1], 'authority'); local c=redis.call('HGET', KEYS[1], 'cursor'); " +
      "if not g and not c and redis.call('HLEN', KEYS[1])==0 then return {} end; " +
      "if not g or not c then return 'corrupt' end; " +
      "return {g,c,redis.call('HGET', KEYS[1], 'receipt:'..c) or ''}", 1, key);
    if (Array.isArray(state) && state.length === 0) return 0;
    if (!Array.isArray(state) || state.length !== 3) throw Error("Corrupt projected label checkpoint");
    const [generation, id, recorded] = state as unknown[];
    if (generation !== authorityDigest(authority) || typeof id !== "string" || !/^[1-9][0-9]{0,15}-0$/u.test(id))
      throw Error("Invalid projected label checkpoint or authority");
    const rows = await this.redis.xrange(this.key(authority.did), id, id, "COUNT", 1);
    if (rows.length !== 1) throw Error("Missing projected label checkpoint receipt");
    const row = rows[0]!;
    const verified = this.verifyReceipt(row, authority);
    if (recorded !== row[1][3]) throw Error("Corrupt projected label checkpoint");
    return verified.seq;
  }

  /** Project one page to the existing store in the receipt's hash slot.
   * No trimming, egress, enforcement, or effective-state inference. */
  async projectPage(authority: Readonly<LabelerAuthority>, expected: number, through: number, limit = 8):
    Promise<{ status: "advanced" | "stale" | "empty"; cursor: number }> {
    if (!Number.isSafeInteger(expected) || expected < 0 || !Number.isSafeInteger(through) ||
        through < expected || !Number.isSafeInteger(limit) || limit < 1 || limit > 8)
      throw Error("Invalid external label projection page");
    const current = await this.projectedCursor(authority);
    if (current !== expected) return { status: "stale", cursor: current };
    const fence = await this.cursor(authority);
    if (through > fence || current > fence) throw Error("Invalid external label projection fence");
    if (through === expected) return { status: "empty", cursor: current };
    const rows = await this.redis.xrange(this.key(authority.did), "(" + expected + "-0", through + "-0", "COUNT", limit);
    if (rows.length > limit || !rows.length) throw Error("Invalid external label projection page");
    const args: string[] = [expected + "-0", authorityDigest(authority), String(rows.length)];
    let prior = expected;
    for (const row of rows) {
      const receipt = this.verifyReceipt(row, authority);
      if (receipt.seq <= prior || receipt.seq > through) throw Error("Invalid external label projection order");
      prior = receipt.seq;
      const subjects = [...new Set(receipt.labels.map(label => digest(label.uri)))].sort();
      args.push(row[0], row[1][3]!, JSON.stringify(subjects));
    }
    const result = await this.redis.eval(PROJECT, 2, this.key(authority.did), this.projectionKey(authority.did), ...args);
    if (result === "advanced") return { status: "advanced", cursor: prior };
    if (result === "stale") return { status: "stale", cursor: await this.projectedCursor(authority) };
    throw Error("External label projection halted: " + String(result));
  }

  /** Verify expected projection references for one retained signed page.
   * A successful audit proves neither absence of unrelated/orphan entries
   * nor complete source history, current label state or viewer permission.
   * Never automatically repair, trim, reset, or skip damaged references. */
  async auditProjectedPage(authority: Readonly<LabelerAuthority>, after: number, through: number, limit = 8):
    Promise<{ cursor: number; receipts: number; references: number }> {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(through) || through < after ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 8) throw Error("Invalid label projection audit page");
    const checkpoint = await this.projectedCursor(authority);
    if (through > checkpoint) throw Error("Invalid label projection audit fence");
    if (after === through) return { cursor: after, receipts: 0, references: 0 };
    const rows = await this.redis.xrange(this.key(authority.did), "(" + after + "-0", through + "-0", "COUNT", limit);
    if (!rows.length || rows.length > limit) throw Error("Invalid label projection audit page");
    const args = [checkpoint + "-0", authorityDigest(authority), after + "-0", through + "-0", String(rows.length)];
    let prior = after, references = 0;
    for (const row of rows) {
      const receipt = this.verifyReceipt(row, authority);
      if (receipt.seq <= prior || receipt.seq > through) throw Error("Invalid label projection audit order");
      prior = receipt.seq;
      const subjects = [...new Set(receipt.labels.map(label => digest(label.uri)))].sort();
      references += subjects.length;
      args.push(row[0], row[1][3]!, JSON.stringify(subjects));
    }
    const result = await this.redis.eval(AUDIT_PROJECTED_PAGE, 2, this.key(authority.did), this.projectionKey(authority.did), ...args);
    if (result !== "verified") throw Error("External label projection audit refused");
    return { cursor: prior, receipts: rows.length, references };
  }

  async cursor(authority: Readonly<LabelerAuthority>): Promise<number> {
    const rows = await this.redis.xrevrange(this.key(authority.did), "+", "-", "COUNT", 1);
    if (!rows.length) return 0;
    return this.verifyReceipt(rows[0]!, authority).seq;
  }

  /** Bounded replay for a future projection consumer. Remote sequences are
   * not contiguous; a page is evidence of these receipts only. Never infer
   * complete label history or permit disclosure from this result. */
  async readPage(authority: Readonly<LabelerAuthority>, after: number, through: number, limit = 8) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(through) ||
        through < after || !Number.isSafeInteger(limit) || limit < 1 || limit > 8)
      throw Error("Invalid external label receipt page");
    if (after === through) return [];
    const rows = await this.redis.xrange(this.key(authority.did), "(" + after + "-0", through + "-0", "COUNT", limit);
    if (rows.length > limit) throw Error("External label receipt page exceeds limit");
    let prior = after;
    return rows.map(row => {
      const receipt = this.verifyReceipt(row, authority);
      if (receipt.seq <= prior || receipt.seq > through) throw Error("Invalid external label receipt order");
      prior = receipt.seq;
      return receipt;
    });
  }

  private verifyReceipt(row: [string, string[]], authority: Readonly<LabelerAuthority>) {
    const [id, fields] = row;
    const encoded = fields[5];
    if (fields.length !== 6 || fields[0] !== "authority" || fields[1] !== authorityDigest(authority) ||
        fields[2] !== "digest" || fields[4] !== "frame" || !encoded ||
        encoded.length > 4 * Math.ceil(MAX_EXTERNAL_LABEL_FRAME_BYTES / 3)) {
      throw Error("Invalid external label receipt or changed authority");
    }
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded || fields[3] !== digest(bytes)) {
      throw Error("Corrupt external label receipt");
    }
    const decoded = decodeVerifiedExternalLabelFrame(bytes, authority);
    if (id !== decoded.seq + "-0") throw Error("Invalid external label receipt cursor");
    return decoded;
  }
  async append(expected: number, bytes: Uint8Array, authority: Readonly<LabelerAuthority>): Promise<ExternalLabelAppendResult> {
    return (await this.commit(expected, bytes, authority)).result;
  }

  /** Pull one frame at a time. A transport must honor cancellation and bound
   * messages before buffering. Never auto-reset a full or divergent stream. */
  async receive(
    authority: Readonly<LabelerAuthority>,
    open: (cursor: number, signal: AbortSignal) => AsyncIterable<Uint8Array>,
    signal: AbortSignal,
  ): Promise<number> {
    signal.throwIfAborted();
    let cursor = await this.cursor(authority);
    signal.throwIfAborted();
    let count = 0;
    for await (const bytes of open(cursor, signal)) {
      signal.throwIfAborted();
      const { result, seq } = await this.commit(cursor, bytes, authority);
      if (result !== "appended" && result !== "duplicate") {
        throw Error("External label receipt halted: " + result);
      }
      cursor = seq;
      signal.throwIfAborted();
      if (++count >= MAX_BATCHES) break;
    }
    signal.throwIfAborted();
    return cursor;
  }

  private async commit(expected: number, bytes: Uint8Array, authority: Readonly<LabelerAuthority>):
    Promise<{ result: ExternalLabelAppendResult; seq: number }> {
    if (!Number.isSafeInteger(expected) || expected < 0) throw Error("Invalid expected external label cursor");
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_EXTERNAL_LABEL_FRAME_BYTES)
      throw Error("External label receipt byte bound");
    const frame = Buffer.from(bytes);
    const { seq } = decodeVerifiedExternalLabelFrame(frame, authority);
    if (seq < expected) throw Error("External label sequence regressed");
    const generation = authorityDigest(authority);
    const result = await this.redis.eval(APPEND, 1, this.key(authority.did),
      expected + "-0", seq + "-0", generation, digest(frame), frame.toString("base64"), String(MAX_BATCHES));
    if (result !== "appended" && result !== "duplicate" && result !== "conflict" &&
        result !== "stale" && result !== "full" && result !== "authority-changed") throw Error("Invalid external label receipt result");
    return { result, seq };
  }
}
) or
      redis.call('HGET', KEYS[2], 'subject:' .. subject .. ':' .. id) ~= fields[4] then return 'corrupt' end
  end
end
return 'verified'
`;
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

function authorityDigest(authority: Readonly<LabelerAuthority>): string {
  // Bind the journal to the resolved endpoint AND actual public key.
  return digest(JSON.stringify([authority.did, authority.endpoint,
      authority.publicKeyMultibase, authority.key.export({ type: "spki", format: "der" }).toString("base64")]));
}

export type ExternalLabelAppendResult = "appended" | "duplicate" | "conflict" | "stale" | "full" | "authority-changed";

/** One Redis append is both receipt and checkpoint. No separate cursor write
 * can skip a batch, and a lost response is reconciled by exact retry.
 * Remote sequences may contain gaps; neither receipt nor cursor establishes
 * complete history. Caller must supply freshly authenticated authority.
 * Restart/retention of the backing store remains a separate deployment gate.
 */
export class ExternalLabelReceiptJournal {
  constructor(private readonly redis: Pick<Redis, "eval" | "xrevrange" | "xrange">, private readonly prefix: string) {
    if (!/^[a-zA-Z0-9:_-]{1,128}$/u.test(prefix)) throw Error("Invalid external label journal prefix");
  }
  private key(did: string): string {
    labelerDidDocumentUrl(did);
    return this.prefix + ":external-label-receipts:{" + digest(did) + "}";
  }
  private projectionKey(did: string): string {
    labelerDidDocumentUrl(did);
    return this.prefix + ":external-label-projection:{" + digest(did) + "}";
  }

  /** An index checkpoint over retained receipts only, not complete history,
   * effective label state or disclosure permission. Verify on every resume. */
  async projectedCursor(authority: Readonly<LabelerAuthority>): Promise<number> {
    const key = this.projectionKey(authority.did);
    const state: unknown = await this.redis.eval(
      "local g=redis.call('HGET', KEYS[1], 'authority'); local c=redis.call('HGET', KEYS[1], 'cursor'); " +
      "if not g and not c and redis.call('HLEN', KEYS[1])==0 then return {} end; " +
      "if not g or not c then return 'corrupt' end; " +
      "return {g,c,redis.call('HGET', KEYS[1], 'receipt:'..c) or ''}", 1, key);
    if (Array.isArray(state) && state.length === 0) return 0;
    if (!Array.isArray(state) || state.length !== 3) throw Error("Corrupt projected label checkpoint");
    const [generation, id, recorded] = state as unknown[];
    if (generation !== authorityDigest(authority) || typeof id !== "string" || !/^[1-9][0-9]{0,15}-0$/u.test(id))
      throw Error("Invalid projected label checkpoint or authority");
    const rows = await this.redis.xrange(this.key(authority.did), id, id, "COUNT", 1);
    if (rows.length !== 1) throw Error("Missing projected label checkpoint receipt");
    const row = rows[0]!;
    const verified = this.verifyReceipt(row, authority);
    if (recorded !== row[1][3]) throw Error("Corrupt projected label checkpoint");
    return verified.seq;
  }

  /** Project one page to the existing store in the receipt's hash slot.
   * No trimming, egress, enforcement, or effective-state inference. */
  async projectPage(authority: Readonly<LabelerAuthority>, expected: number, through: number, limit = 8):
    Promise<{ status: "advanced" | "stale" | "empty"; cursor: number }> {
    if (!Number.isSafeInteger(expected) || expected < 0 || !Number.isSafeInteger(through) ||
        through < expected || !Number.isSafeInteger(limit) || limit < 1 || limit > 8)
      throw Error("Invalid external label projection page");
    const current = await this.projectedCursor(authority);
    if (current !== expected) return { status: "stale", cursor: current };
    const fence = await this.cursor(authority);
    if (through > fence || current > fence) throw Error("Invalid external label projection fence");
    if (through === expected) return { status: "empty", cursor: current };
    const rows = await this.redis.xrange(this.key(authority.did), "(" + expected + "-0", through + "-0", "COUNT", limit);
    if (rows.length > limit || !rows.length) throw Error("Invalid external label projection page");
    const args: string[] = [expected + "-0", authorityDigest(authority), String(rows.length)];
    let prior = expected;
    for (const row of rows) {
      const receipt = this.verifyReceipt(row, authority);
      if (receipt.seq <= prior || receipt.seq > through) throw Error("Invalid external label projection order");
      prior = receipt.seq;
      const subjects = [...new Set(receipt.labels.map(label => digest(label.uri)))].sort();
      args.push(row[0], row[1][3]!, JSON.stringify(subjects));
    }
    const result = await this.redis.eval(PROJECT, 2, this.key(authority.did), this.projectionKey(authority.did), ...args);
    if (result === "advanced") return { status: "advanced", cursor: prior };
    if (result === "stale") return { status: "stale", cursor: await this.projectedCursor(authority) };
    throw Error("External label projection halted: " + String(result));
  }

  async cursor(authority: Readonly<LabelerAuthority>): Promise<number> {
    const rows = await this.redis.xrevrange(this.key(authority.did), "+", "-", "COUNT", 1);
    if (!rows.length) return 0;
    return this.verifyReceipt(rows[0]!, authority).seq;
  }

  /** Bounded replay for a future projection consumer. Remote sequences are
   * not contiguous; a page is evidence of these receipts only. Never infer
   * complete label history or permit disclosure from this result. */
  async readPage(authority: Readonly<LabelerAuthority>, after: number, through: number, limit = 8) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(through) ||
        through < after || !Number.isSafeInteger(limit) || limit < 1 || limit > 8)
      throw Error("Invalid external label receipt page");
    if (after === through) return [];
    const rows = await this.redis.xrange(this.key(authority.did), "(" + after + "-0", through + "-0", "COUNT", limit);
    if (rows.length > limit) throw Error("External label receipt page exceeds limit");
    let prior = after;
    return rows.map(row => {
      const receipt = this.verifyReceipt(row, authority);
      if (receipt.seq <= prior || receipt.seq > through) throw Error("Invalid external label receipt order");
      prior = receipt.seq;
      return receipt;
    });
  }

  private verifyReceipt(row: [string, string[]], authority: Readonly<LabelerAuthority>) {
    const [id, fields] = row;
    const encoded = fields[5];
    if (fields.length !== 6 || fields[0] !== "authority" || fields[1] !== authorityDigest(authority) ||
        fields[2] !== "digest" || fields[4] !== "frame" || !encoded ||
        encoded.length > 4 * Math.ceil(MAX_EXTERNAL_LABEL_FRAME_BYTES / 3)) {
      throw Error("Invalid external label receipt or changed authority");
    }
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded || fields[3] !== digest(bytes)) {
      throw Error("Corrupt external label receipt");
    }
    const decoded = decodeVerifiedExternalLabelFrame(bytes, authority);
    if (id !== decoded.seq + "-0") throw Error("Invalid external label receipt cursor");
    return decoded;
  }
  async append(expected: number, bytes: Uint8Array, authority: Readonly<LabelerAuthority>): Promise<ExternalLabelAppendResult> {
    return (await this.commit(expected, bytes, authority)).result;
  }

  /** Pull one frame at a time. A transport must honor cancellation and bound
   * messages before buffering. Never auto-reset a full or divergent stream. */
  async receive(
    authority: Readonly<LabelerAuthority>,
    open: (cursor: number, signal: AbortSignal) => AsyncIterable<Uint8Array>,
    signal: AbortSignal,
  ): Promise<number> {
    signal.throwIfAborted();
    let cursor = await this.cursor(authority);
    signal.throwIfAborted();
    let count = 0;
    for await (const bytes of open(cursor, signal)) {
      signal.throwIfAborted();
      const { result, seq } = await this.commit(cursor, bytes, authority);
      if (result !== "appended" && result !== "duplicate") {
        throw Error("External label receipt halted: " + result);
      }
      cursor = seq;
      signal.throwIfAborted();
      if (++count >= MAX_BATCHES) break;
    }
    signal.throwIfAborted();
    return cursor;
  }

  private async commit(expected: number, bytes: Uint8Array, authority: Readonly<LabelerAuthority>):
    Promise<{ result: ExternalLabelAppendResult; seq: number }> {
    if (!Number.isSafeInteger(expected) || expected < 0) throw Error("Invalid expected external label cursor");
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_EXTERNAL_LABEL_FRAME_BYTES)
      throw Error("External label receipt byte bound");
    const frame = Buffer.from(bytes);
    const { seq } = decodeVerifiedExternalLabelFrame(frame, authority);
    if (seq < expected) throw Error("External label sequence regressed");
    const generation = authorityDigest(authority);
    const result = await this.redis.eval(APPEND, 1, this.key(authority.did),
      expected + "-0", seq + "-0", generation, digest(frame), frame.toString("base64"), String(MAX_BATCHES));
    if (result !== "appended" && result !== "duplicate" && result !== "conflict" &&
        result !== "stale" && result !== "full" && result !== "authority-changed") throw Error("Invalid external label receipt result");
    return { result, seq };
  }
}
