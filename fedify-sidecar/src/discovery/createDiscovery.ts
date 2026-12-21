/**
 * Builds the discovery service from the sidecar's own parts: the OpenSearch
 * reader, the remote fetch service (signed as the instance actor, with domain
 * blocks, rate limits and moderation rules), Valkey, and the public AppView.
 *
 * Settings (all optional; discovery is on by default):
 *   DISCOVERY_APPVIEW_URL     AppView for ATProto profiles (default: AT_THREAD_BACKFILL_APPVIEW_URL, then https://public.api.bsky.app)
 *   DISCOVERY_FEDIDB_POPULAR  false leaves FediDB's popular accounts out
 *   DISCOVERY_BUDGET_MS       time allowed for checking accounts per request (default 6000)
 */
import type { PackIndex } from "./PackIndex.js";
import { PackSuggestions } from "./PackSuggestions.js";
import { AccountConsentChecker, type ApReader, type AppViewGet, type DiscoveryCache } from "./AccountConsent.js";
import { AccountProfiles, type ProfileScreen } from "./AccountProfiles.js";
import { PopularAccounts } from "./PopularAccounts.js";
import { type ContentSearch, SuggestionService } from "./SuggestionService.js";

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 5000;

type Logger = { warn(message: string, meta?: Record<string, unknown>): void };

/** A GET that returns parsed JSON, refusing redirects, slow answers and bodies over 2 MB. Exported for tests. */
export async function getJson(url: string, userAgent: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const response = await fetchImpl(url, {
    headers: { accept: "application/json", "user-agent": userAgent },
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_JSON_BYTES) throw new Error("answer too large");
  const text = await response.text();
  if (text.length > MAX_JSON_BYTES) throw new Error("answer too large");
  return JSON.parse(text);
}

export function appViewGetter(baseUrl: string, userAgent: string, fetchImpl: typeof fetch = fetch): AppViewGet {
  const base = new URL(baseUrl);
  if (base.protocol !== "https:" || base.username || base.password) throw new Error("The discovery AppView must be an https address");
  return (method, params) => {
    const url = new URL(`/xrpc/${method}`, base);
    for (const [key, value] of Object.entries(params)) {
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, item);
    }
    return getJson(url.toString(), userAgent, fetchImpl);
  };
}

export function createDiscovery(options: {
  content: ContentSearch;
  ap: ApReader;
  cache: DiscoveryCache;
  userAgent: string;
  /** This server's moderation, applied to every profile answer (domain blocks, subject rules). */
  profileScreen?: ProfileScreen;
  /** Valkey for the pack index (PackIndex); without it there are no pack suggestions. */
  packIndex?: PackIndex | null;
  logger?: Logger;
  env?: NodeJS.ProcessEnv;
}): SuggestionService {
  const env = options.env ?? process.env;
  const appView = appViewGetter(
    env["DISCOVERY_APPVIEW_URL"] || env["AT_THREAD_BACKFILL_APPVIEW_URL"] || "https://public.api.bsky.app",
    options.userAgent,
  );
  const consent = new AccountConsentChecker({ ap: options.ap, appView, cache: options.cache, logger: options.logger });
  const profiles = new AccountProfiles({
    ap: options.ap,
    appView,
    cache: options.cache,
    ...(options.profileScreen ? { screen: options.profileScreen } : {}),
    logger: options.logger,
  });
  const popular = env["DISCOVERY_FEDIDB_POPULAR"] === "false"
    ? null
    : new PopularAccounts({ cache: options.cache, ap: options.ap, getJson: (url) => getJson(url, options.userAgent), logger: options.logger });
  const budget = Number.parseInt(env["DISCOVERY_BUDGET_MS"] ?? "", 10);
  const budgetMs = Number.isFinite(budget) && budget >= 500 ? Math.min(budget, 20_000) : 6000;
  const packs = options.packIndex
    ? new PackSuggestions({
      index: options.packIndex,
      appView,
      ap: options.ap,
      consent,
      cache: options.cache,
      ...(options.profileScreen ? { screen: options.profileScreen } : {}),
      budgetMs,
      logger: options.logger,
    })
    : null;
  return new SuggestionService({
    content: options.content,
    consent,
    profiles,
    popular,
    cache: options.cache,
    packs,
    budgetMs,
    logger: options.logger,
  });
}
