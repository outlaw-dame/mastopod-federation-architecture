/**
 * Accounts Bluesky suggests to anyone (app.bsky.actor.getSuggestions, asked
 * without an account), as leads only: each passes the same consent check as any
 * other suggestion. An extra beside FediDB's popular accounts on the fediverse
 * side; when it doesn't answer, suggestions go on without it.
 * The list is read at most every six hours.
 */
import { asArray, DID_PATTERN, record, type AppViewGet, type DiscoveryCache } from "./AccountConsent.js";

const KEY = "discovery:network-suggestions:bluesky:v1";
const TTL_SECONDS = 6 * 60 * 60;

export class NetworkSuggestions {
  constructor(private readonly deps: {
    cache: DiscoveryCache;
    appView: AppViewGet;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  async leads(): Promise<string[]> {
    try {
      const hit = await this.deps.cache.get(KEY);
      if (hit) return JSON.parse(hit) as string[];
    } catch {
      // Read it again.
    }
    try {
      const body = record(await this.deps.appView("app.bsky.actor.getSuggestions", { limit: "30" }));
      const dids = [...new Set(asArray(body?.["actors"]).map((actor) => record(actor)?.["did"])
        .filter((did): did is string => typeof did === "string" && DID_PATTERN.test(did)))];
      if (dids.length) await this.deps.cache.set(KEY, JSON.stringify(dids), "EX", TTL_SECONDS).catch(() => undefined);
      return dids;
    } catch (error) {
      this.deps.logger?.warn("discovery: Bluesky suggestions unavailable", { error: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }
}
