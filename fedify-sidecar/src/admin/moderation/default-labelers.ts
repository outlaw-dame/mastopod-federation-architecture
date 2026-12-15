import { isValidDid } from "../../at-adapter/identity/HandleResolutionReader.js";

/** Provider defaults, not mandatory hosting enforcement or signing identity.
 * Resolve the current DID document and service/key before consuming labels.
 * Bluesky: official API directory. Blacksky: moderation.blacksky.app.
 */
export const DEFAULT_AT_LABELER_DIDS = Object.freeze([
  "did:plc:ar7c4by46qjdydhdevvrndac",
  "did:plc:d2mkddsbmnrgr3domzg5qexf",
]);

export function resolveDefaultAtLabelers(raw: string | undefined): string[] {
  if (raw === undefined) return [...DEFAULT_AT_LABELER_DIDS];
  if (raw === "none") return [];
  const dids = raw.split(",").map(did => did.trim());
  if (!dids.length || dids.length > 100 || dids.some(did => !isValidDid(did)) ||
      new Set(dids).size !== dids.length) throw Error("Invalid AT_DEFAULT_LABELER_DIDS");
  return dids;
}
