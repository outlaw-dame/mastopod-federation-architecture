/**
 * POST /internal/admin/blob-holders   { "sha256": [...] }  (up to 1,000)
 *   -> { "holders": { "<sha256>": ["https://pod/alice"] } }
 *
 * The accounts that hold each uploaded file on this PDS, as their WebIDs, for the Pod dashboard's split of what the CDN
 * served (MRF admin token, bearer; private network only, like the other /internal/admin routes). A file's name on the CDN
 * starts with its SHA-256. Files no account here holds are left out.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AtBlobLifecycle } from "./AtBlobLifecycle.js";
import { rawBlobCidFromSha256Hex } from "./BlobCid.js";

const MAX_FILES = 1_000;
/** Redis reads at a time. */
const BATCH = 100;
const SHA256 = /^[0-9a-f]{64}$/;

export interface BlobHolderSource {
  lifecycle: Pick<AtBlobLifecycle, "holders">;
  /** The WebID of a DID hosted here. */
  webIdOf: (did: string) => Promise<string | null>;
}

export async function blobHolders(
  files: readonly string[],
  { lifecycle, webIdOf }: BlobHolderSource,
): Promise<Record<string, string[]>> {
  const webIds = new Map<string, Promise<string | null>>();
  const known = (did: string) => {
    const webId = webIds.get(did) ?? webIdOf(did);
    webIds.set(did, webId);
    return webId;
  };
  const holders: Record<string, string[]> = {};
  const unique = [...new Set(files)];
  for (let start = 0; start < unique.length; start += BATCH) {
    await Promise.all(unique.slice(start, start + BATCH).map(async (sha256) => {
      const dids = await lifecycle.holders(rawBlobCidFromSha256Hex(sha256));
      const found = (await Promise.all(dids.map(known))).filter((webId): webId is string => Boolean(webId));
      if (found.length > 0) holders[sha256] = [...new Set(found)].sort();
    }));
  }
  return holders;
}

export function registerBlobHolderAdminRoute(
  app: FastifyInstance,
  { source, isAuthorized }: { source: () => BlobHolderSource | null; isAuthorized: (request: FastifyRequest) => boolean },
): void {
  app.post("/internal/admin/blob-holders", { bodyLimit: 128 * 1024 }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!isAuthorized(request)) return reply.code(401).send({ error: "Unauthorized" });
    const files = (request.body as { sha256?: unknown } | null | undefined)?.sha256;
    if (!Array.isArray(files) || files.length > MAX_FILES || !files.every((id) => typeof id === "string" && SHA256.test(id))) {
      return reply.code(400).send({ error: "sha256 must be up to 1,000 SHA-256 digests in lower-case hex" });
    }
    const current = source();
    // Starting, or no PDS in this process: an empty answer would read as "nobody's".
    if (!current) return reply.code(503).send({ error: "This process doesn't know who holds uploads" });
    return { holders: await blobHolders(files as string[], current) };
  });
}
