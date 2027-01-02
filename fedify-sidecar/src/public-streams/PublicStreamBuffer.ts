/**
 * The short replay window for public streams: one Redis stream per public
 * stream, each entry holding one public record, compressed with Zstd (gzip
 * where this Node build lacks Zstd). Entries older than the window, or past
 * the per-stream cap, are trimmed, so the buffer's memory stays bounded.
 */
import zlib from "node:zlib";
import type { Redis } from "ioredis";
import type { PublicStreamName, PublicStreamRecord } from "./catalog.js";
import { isEntryId } from "./cursor.js";
import { logger } from "../utils/logger.js";

/** Set the watermark to the larger of the two entry ids; ids compare by ms, then sequence. */
const RAISE_WATERMARK = `
local cur = redis.call("GET", KEYS[1])
local function parts(id) local ms, seq = string.match(id, "^(%d+)-(%d+)$") return tonumber(ms), tonumber(seq) end
if cur then
  local cm, cs = parts(cur)
  local nm, ns = parts(ARGV[1])
  if cm and (cm > nm or (cm == nm and cs >= ns)) then redis.call("EXPIRE", KEYS[1], ARGV[2]) return 0 end
end
redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[2])
return 1
`;

export interface BufferedEntry {
  id: string;
  record: PublicStreamRecord;
}

/** An entry read live: its record is null when it could not be decoded, so the position still moves on. */
export interface ReadEntry {
  id: string;
  record: PublicStreamRecord | null;
}

type Codec = "zstd" | "gzip";

const zstdCompress = (zlib as unknown as { zstdCompressSync?: (b: Buffer, o?: unknown) => Buffer }).zstdCompressSync;
const zstdDecompress = (zlib as unknown as { zstdDecompressSync?: (b: Buffer, o?: { maxOutputLength?: number }) => Buffer }).zstdDecompressSync;

export function encodeRecord(record: PublicStreamRecord): { codec: Codec; data: Buffer } {
  const json = Buffer.from(JSON.stringify(record), "utf8");
  if (zstdCompress) {
    const params = (zlib.constants as unknown as Record<string, number>);
    const level = params["ZSTD_c_compressionLevel"];
    return { codec: "zstd", data: zstdCompress(json, level === undefined ? undefined : { params: { [level]: 3 } }) };
  }
  return { codec: "gzip", data: zlib.gzipSync(json, { level: 6 }) };
}

export function decodeRecord(codec: string, data: Buffer, maxBytes = 1_048_576): PublicStreamRecord | null {
  try {
    let json: Buffer;
    if (codec === "zstd") {
      if (!zstdDecompress) return null;
      json = zstdDecompress(data, { maxOutputLength: maxBytes });
    } else if (codec === "gzip") {
      json = zlib.gunzipSync(data, { maxOutputLength: maxBytes });
    } else {
      return null;
    }
    if (json.length > maxBytes) return null;
    const record = JSON.parse(json.toString("utf8")) as PublicStreamRecord;
    return record && typeof record.eventId === "string" && typeof record.schema === "string" ? record : null;
  } catch {
    return null;
  }
}

export interface PublicStreamBufferOptions {
  prefix?: string;
  /** How far back replay reaches. At most 72 hours. */
  windowMs: number;
  /** Most entries kept per stream, whatever their age. */
  maxEntries: number;
  /** Largest public record kept, compressed. Larger records are dropped. */
  maxRecordBytes?: number;
}

function fieldsToEntry(id: unknown, fields: unknown): BufferedEntry | null {
  const idText = Buffer.isBuffer(id) ? id.toString("utf8") : String(id);
  if (!isEntryId(idText) || !Array.isArray(fields)) return null;
  let codec = "";
  let data: Buffer | null = null;
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const key = Buffer.isBuffer(fields[i]) ? (fields[i] as Buffer).toString("utf8") : String(fields[i]);
    const value = fields[i + 1];
    if (key === "c") codec = Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
    if (key === "z") data = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "binary");
  }
  if (!data) return null;
  const record = decodeRecord(codec, data);
  return record ? { id: idText, record } : null;
}

export class PublicStreamBuffer {
  readonly windowMs: number;
  readonly maxEntries: number;
  private readonly prefix: string;
  private readonly maxRecordBytes: number;

  constructor(private readonly redis: Redis, options: PublicStreamBufferOptions) {
    this.prefix = options.prefix ?? "pubstream:v1";
    this.windowMs = Math.min(Math.max(options.windowMs, 60_000), 72 * 3_600_000);
    this.maxEntries = Math.min(Math.max(Math.floor(options.maxEntries), 100), 1_000_000);
    this.maxRecordBytes = Math.min(Math.max(options.maxRecordBytes ?? 262_144, 4_096), 1_048_576);
  }

  key(stream: PublicStreamName): string {
    return `${this.prefix}:stream:${stream}`;
  }

  private watermarkKey(stream: PublicStreamName): string {
    return `${this.prefix}:trimmed:${stream}`;
  }

  /** Add a record. Returns its entry id, or null when it was too large to keep. */
  async append(stream: PublicStreamName, record: PublicStreamRecord): Promise<string | null> {
    const { codec, data } = encodeRecord(record);
    if (data.length > this.maxRecordBytes) return null;
    // trim() keeps the stream to its window and cap; this looser cap is only a backstop.
    const id = await this.redis.xadd(this.key(stream), "MAXLEN", "~", String(this.maxEntries * 4), "*", "c", codec, "z", data);
    return typeof id === "string" ? id : null;
  }

  /**
   * Drop entries older than the window, and the oldest past the cap (by time,
   * at the stream's recent rate). The newest dropped id is recorded first, so
   * a reader can always tell whether a cursor missed anything.
   */
  async trim(stream: PublicStreamName, now = Date.now()): Promise<number> {
    const key = this.key(stream);
    let cutMs = Math.max(0, now - this.windowMs);
    const length = await this.redis.xlen(key);
    if (length > this.maxEntries) {
      const first = await this.oldestId(stream);
      const last = await this.newestId(stream);
      const firstMs = first ? Number(first.split("-")[0]) : 0;
      const lastMs = Number(last.split("-")[0]);
      const span = lastMs - firstMs;
      if (span > 0) cutMs = Math.max(cutMs, Math.floor(lastMs - (span * this.maxEntries) / length));
      if (length > this.maxEntries * 2) logger.warn({ stream, length }, "[PublicStreams] Replay buffer is well over its cap");
    }
    const cut = `${cutMs}-0`;
    const below = (await this.redis.xrevrange(key, `(${cut}`, "-", "COUNT", 1)) as Array<[string, string[]]>;
    const newestDropped = below[0]?.[0];
    if (!newestDropped) return 0;
    await this.redis.eval(RAISE_WATERMARK, 1, this.watermarkKey(stream), newestDropped, String(Math.ceil((this.windowMs * 2) / 1000)));
    return Number(await this.redis.xtrim(key, "MINID", cut));
  }

  /** The newest entry ever trimmed, or null when none was. A cursor older than it missed entries. */
  async maxTrimmedId(stream: PublicStreamName): Promise<string | null> {
    const id = await this.redis.get(this.watermarkKey(stream));
    return isEntryId(id) ? id : null;
  }

  /** The oldest entry id still kept, or null when the stream is empty. */
  async oldestId(stream: PublicStreamName): Promise<string | null> {
    const rows = (await this.redis.xrange(this.key(stream), "-", "+", "COUNT", 1)) as Array<[string, string[]]>;
    return rows[0]?.[0] ?? null;
  }

  /** The newest entry id, or "0-0" for an empty stream. */
  async newestId(stream: PublicStreamName): Promise<string> {
    const rows = (await this.redis.xrevrange(this.key(stream), "+", "-", "COUNT", 1)) as Array<[string, string[]]>;
    return rows[0]?.[0] ?? "0-0";
  }

  /** Entries after `afterId` (exclusive), or from `startId` (inclusive), oldest first. */
  async range(stream: PublicStreamName, from: { afterId: string } | { startId: string }, count: number): Promise<BufferedEntry[]> {
    const start = "afterId" in from ? `(${from.afterId}` : from.startId;
    const rows = (await this.redis.xrangeBuffer(this.key(stream), start, "+", "COUNT", String(Math.max(1, Math.min(count, 1_000))))) as unknown as Array<[Buffer, Buffer[]]>;
    const out: BufferedEntry[] = [];
    for (const [id, fields] of rows) {
      const entry = fieldsToEntry(id, fields);
      if (entry) out.push(entry);
    }
    return out;
  }

  /**
   * Wait up to `blockMs` for entries after each stream's position, on a
   * connection of its own (a blocking read holds the connection).
   */
  async read(blocking: Redis, positions: Map<PublicStreamName, string>, blockMs: number, count: number): Promise<Array<[PublicStreamName, ReadEntry[]]>> {
    if (positions.size === 0) return [];
    const names = [...positions.keys()];
    const args: string[] = ["COUNT", String(count), "BLOCK", String(blockMs), "STREAMS", ...names.map((n) => this.key(n)), ...names.map((n) => positions.get(n)!)];
    const result = (await (blocking as unknown as { xreadBuffer: (...a: string[]) => Promise<unknown> }).xreadBuffer(...args)) as Array<[Buffer, Array<[Buffer, Buffer[]]>]> | null;
    if (!result) return [];
    const byKey = new Map(names.map((n) => [this.key(n), n] as const));
    const out: Array<[PublicStreamName, ReadEntry[]]> = [];
    for (const [rawKey, rows] of result) {
      const name = byKey.get(rawKey.toString("utf8"));
      if (!name) continue;
      const entries: ReadEntry[] = [];
      for (const [id, fields] of rows) {
        const idText = id.toString("utf8");
        if (!isEntryId(idText)) continue;
        entries.push(fieldsToEntry(id, fields) ?? { id: idText, record: null });
      }
      out.push([name, entries]);
    }
    return out;
  }
}
