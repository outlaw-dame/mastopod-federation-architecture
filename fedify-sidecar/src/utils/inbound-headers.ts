/**
 * Headers the sidecar uses to mark its own internal envelopes. A request from
 * the network must never carry them into the inbound queue: the inbound
 * worker gives envelopes so marked a different path (an origin
 * reconciliation Update/Delete is confirmed by re-reading the origin instead
 * of an HTTP signature).
 */
export const INTERNAL_ENVELOPE_HEADERS = new Set(["x-origin-reconciliation", "x-backfill-source", "x-sidecar-benchmark"]);

export function normalizeHeaders(headers: Record<string, any>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (INTERNAL_ENVELOPE_HEADERS.has(key.toLowerCase())) continue;
    if (typeof value === "string") {
      normalized[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      normalized[key.toLowerCase()] = value[0];
    }
  }
  return normalized;
}
