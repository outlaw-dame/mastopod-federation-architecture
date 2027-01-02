/**
 * A subscriber's position: the last delivered entry id for each stream it
 * reads, as base64url JSON. It is sent as each event's SSE id, so a client
 * that reconnects with Last-Event-ID resumes every stream where it stopped.
 */
import { isPublicStreamName, type PublicStreamName } from "./catalog.js";

export type StreamPositions = Partial<Record<PublicStreamName, string>>;

const ENTRY_ID = /^\d{1,16}-\d{1,16}$/;

export function isEntryId(value: unknown): value is string {
  return typeof value === "string" && ENTRY_ID.test(value);
}

export function encodeCursor(positions: StreamPositions): string {
  const p: Record<string, string> = {};
  for (const [name, id] of Object.entries(positions)) if (isEntryId(id)) p[name] = id;
  return Buffer.from(JSON.stringify({ v: 1, p }), "utf8").toString("base64url");
}

/** The positions in a cursor, or null when it is not one of ours. */
export function decodeCursor(raw: unknown): StreamPositions | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || (parsed as { v?: unknown }).v !== 1) return null;
    const p = (parsed as { p?: unknown }).p;
    if (!p || typeof p !== "object" || Array.isArray(p)) return null;
    const out: StreamPositions = {};
    for (const [name, id] of Object.entries(p as Record<string, unknown>)) {
      if (!isPublicStreamName(name) || !isEntryId(id)) return null;
      out[name] = id;
    }
    return out;
  } catch {
    return null;
  }
}

/** Compare two entry ids (ms-seq). */
export function compareEntryIds(a: string, b: string): number {
  const [am, as] = a.split("-").map((part) => BigInt(part));
  const [bm, bs] = b.split("-").map((part) => BigInt(part));
  if (am! !== bm!) return am! < bm! ? -1 : 1;
  if (as! !== bs!) return as! < bs! ? -1 : 1;
  return 0;
}
