/** A position in one configured logical broker source, not an authenticated
 * resume token. Source aliases are not topic-generation or cluster identity.
 * The actual replay authority must bind those separately. */
export type BrokerObservationSource = "stream1" | "stream2" | "canonical" | "firehose";
export interface BrokerObservationPosition {
  v: 2;
  s: BrokerObservationSource;
  p: number;
  o: string;
}
const SOURCES = new Set<BrokerObservationSource>(["stream1", "stream2", "canonical", "firehose"]);
const MAX_OFFSET = "9223372036854775807";

export function encodeBrokerObservationPosition(
  source: BrokerObservationSource, partition: number, offset: string,
): string | null {
  if (!SOURCES.has(source) || !Number.isSafeInteger(partition) || partition < 0 || partition > 2147483647 ||
      typeof offset !== "string" || !/^(0|[1-9][0-9]{0,18})$/u.test(offset) ||
      (offset.length === 19 && offset > MAX_OFFSET)) return null;
  return Buffer.from(JSON.stringify({ v: 2, s: source, p: partition, o: offset }), "utf8").toString("base64url");
}

/** Strict decoder for internal observation diagnostics. No legacy inference,
 * numeric offset conversion, signature, viewer grant or replay capability. */
export function decodeBrokerObservationPosition(value: unknown): BrokerObservationPosition | null {
  if (typeof value !== "string" || value.length > 512 || !/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  try {
    const position = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!position || typeof position !== "object" || Array.isArray(position) || position.v !== 2) return null;
    if (encodeBrokerObservationPosition(position.s, position.p, position.o) !== value) return null;
    return position as BrokerObservationPosition;
  } catch { return null; }
}
