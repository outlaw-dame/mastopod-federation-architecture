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
