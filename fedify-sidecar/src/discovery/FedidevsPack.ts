/** The form of a pack on Fedidevs (Fedidevs.ts says what they are and why they are believed). */
import { asArray, record, type ApReader } from "./AccountConsent.js";

export const FEDIDEVS = "https://fedidevs.com";
const PACK = /^https:\/\/fedidevs\.com\/s\/[A-Za-z0-9_-]{1,255}\/$/u;

export const isFedidevsPack = (uri: unknown): uri is string => typeof uri === "string" && PACK.test(uri);

/** What Fedidevs answers for a pack, in the form other servers give theirs. Anything else is returned as it is. */
export function asCollection(document: unknown): unknown {
  const pack = record(document);
  if (!pack || !isFedidevsPack(pack["id"]) || !asArray(pack["type"]).includes("Collection")) return document;
  return { ...pack, type: "FeaturedCollection", discoverable: true };
}

/** Whether its maker still lists a pack publicly, which only the JSON answer says; null when it can't be told now. */
export async function isListed(ap: ApReader, uri: string): Promise<boolean | null> {
  const answer = await ap.fetch({ url: uri, accept: "application/json" });
  if (!answer.ok) return answer.status === 404 || answer.status === 410 ? false : null;
  return typeof record(answer.body)?.["published_at"] === "string";
}
