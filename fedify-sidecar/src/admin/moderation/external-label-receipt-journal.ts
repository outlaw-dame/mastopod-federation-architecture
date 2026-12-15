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
    if fields[4] == ARGV[4] then return 'duplicate' end
    return 'conflict'
  end
end
if head ~= ARGV[1] then return 'stale' end
if redis.call('XLEN', KEYS[1]) >= tonumber(ARGV[6]) then return 'full' end
redis.call('XADD', KEYS[1], ARGV[2], 'authority', ARGV[3], 'digest', ARGV[4], 'frame', ARGV[5])
return 'appended'
`;
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

export type ExternalLabelAppendResult = "appended" | "duplicate" | "conflict" | "stale" | "full" | "authority-changed";

/** One Redis append is both receipt and checkpoint. No separate cursor write
 * can skip a batch, and a lost response is reconciled by exact retry.
 * Remote sequences may contain gaps; neither receipt nor cursor establishes
 * complete history. Caller must supply freshly authenticated authority.
 * Restart/retention of the backing store remains a separate deployment gate.
 */
export class ExternalLabelReceiptJournal {
  constructor(private readonly redis: Pick<Redis, "eval" | "xrevrange">, private readonly prefix: string) {
    if (!/^[a-zA-Z0-9:_-]{1,128}$/u.test(prefix)) throw Error("Invalid external label journal prefix");
  }
  private key(did: string): string {
    labelerDidDocumentUrl(did);
    return this.prefix + ":external-label-receipts:{" + digest(did) + "}";
  }
  async cursor(did: string): Promise<number> {
    const rows = await this.redis.xrevrange(this.key(did), "+", "-", "COUNT", 1);
    if (!rows.length) return 0;
    const id = rows[0]?.[0] ?? "";
    if (!/^[1-9]\d*-0$/u.test(id)) throw Error("Invalid external label receipt cursor");
    const seq = Number(id.slice(0, -2));
    if (!Number.isSafeInteger(seq)) throw Error("Invalid external label receipt cursor");
    return seq;
  }
  async append(expected: number, bytes: Uint8Array, authority: Readonly<LabelerAuthority>): Promise<ExternalLabelAppendResult> {
    if (!Number.isSafeInteger(expected) || expected < 0) throw Error("Invalid expected external label cursor");
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_EXTERNAL_LABEL_FRAME_BYTES)
      throw Error("External label receipt byte bound");
    const frame = Buffer.from(bytes);
    const { seq } = decodeVerifiedExternalLabelFrame(frame, authority);
    if (seq < expected) throw Error("External label sequence regressed");
    // Bind the journal to the resolved endpoint AND actual public key.
    const generation = digest(JSON.stringify([authority.did, authority.endpoint,
      authority.publicKeyMultibase, authority.key.export({ type: "spki", format: "der" }).toString("base64")]));
    const result = await this.redis.eval(APPEND, 1, this.key(authority.did),
      expected + "-0", seq + "-0", generation, digest(frame), frame.toString("base64"), String(MAX_BATCHES));
    if (result !== "appended" && result !== "duplicate" && result !== "conflict" &&
        result !== "stale" && result !== "full" && result !== "authority-changed") throw Error("Invalid external label receipt result");
    return result;
  }
}
