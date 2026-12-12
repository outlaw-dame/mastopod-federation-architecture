/**
 * Tier 2+3 integration, ATProto providers phase: list the active repos hosted
 * on each named PDS (com.atproto.sync.listRepos, public, read-only) and pin
 * them for the relevance policy, so every commit those accounts make is
 * verified whichever relay or PDS delivers it first.
 *
 * Writes a did -> PDS host map for the measurement script. Pins carry a TTL
 * so a long-lived Redis never keeps them past the test.
 *
 *   TIER23_PROVIDER_PDS   comma-separated PDS hosts (blacksky.app,eurosky.social,...)
 *   TIER23_PROVIDER_MAP   output JSON path
 *   TIER23_PIN_MAX        most repos pinned per host (default 50000)
 */
import { writeFile } from "node:fs/promises";
import { Redis } from "ioredis";

const hosts = (process.env["TIER23_PROVIDER_PDS"] ?? "blacksky.app,eurosky.social,northsky.social")
  .split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
const outputPath = process.env["TIER23_PROVIDER_MAP"] ?? "provider-repos.json";
const maxPerHost = Number(process.env["TIER23_PIN_MAX"] ?? 50_000);
const pinTtlSeconds = Number(process.env["TIER23_PIN_TTL_SECONDS"] ?? 6 * 3600);
const redis = new Redis(process.env["REDIS_URL"] ?? "redis://127.0.0.1:16379", { maxRetriesPerRequest: 3 });

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const DID = /^did:(plc:[a-z2-7]{24}|web:[a-zA-Z0-9.%-]+)$/;

async function getJson(url: string): Promise<any> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" } });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { final: true });
      return await res.json();
    } catch (error) {
      lastError = error;
      if ((error as { final?: boolean }).final) break;
      const delay = Math.min(15_000, 500 * 2 ** attempt) * (0.5 + Math.random());
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastError;
}

const map: Record<string, string> = {};
const perHost: Record<string, { listed: number; active: number; pinned: number; error?: string }> = {};
for (const host of hosts) {
  if (!HOST.test(host)) throw new Error(`not a host name: ${host}`);
  const stats = { listed: 0, active: 0, pinned: 0 } as (typeof perHost)[string];
  perHost[host] = stats;
  let cursor: string | undefined;
  try {
    do {
      const url = new URL(`https://${host}/xrpc/com.atproto.sync.listRepos`);
      url.searchParams.set("limit", "1000");
      if (cursor) url.searchParams.set("cursor", cursor);
      const page = await getJson(url.toString());
      const repos: Array<{ did?: unknown; active?: unknown }> = Array.isArray(page?.repos) ? page.repos : [];
      const pipeline = redis.pipeline();
      for (const repo of repos) {
        stats.listed++;
        if (typeof repo.did !== "string" || !DID.test(repo.did) || repo.active === false) continue;
        stats.active++;
        if (stats.pinned >= maxPerHost || map[repo.did]) continue;
        map[repo.did] = host;
        pipeline.set(`at:ingress:allowlist:did:${repo.did}`, "1", "EX", pinTtlSeconds);
        stats.pinned++;
      }
      await pipeline.exec();
      const next = typeof page?.cursor === "string" && page.cursor !== cursor ? page.cursor : undefined;
      cursor = repos.length > 0 && stats.pinned < maxPerHost ? next : undefined;
    } while (cursor);
  } catch (error) {
    // One provider being unreachable is a result to report, not a reason to
    // skip the others.
    stats.error = error instanceof Error ? error.message : String(error);
  }
  console.log(JSON.stringify({ host, ...stats }));
}

await writeFile(outputPath, `${JSON.stringify({ version: 1, perHost, didHost: map }, null, 0)}\n`);
await redis.quit();
const pinnedAny = Object.values(perHost).some((s) => s.pinned > 0);
process.exit(pinnedAny ? 0 : 1);
