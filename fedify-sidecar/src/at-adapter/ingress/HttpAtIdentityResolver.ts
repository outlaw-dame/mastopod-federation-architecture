import { resolveTxt as defaultResolveTxt } from "node:dns/promises";
import type { AtIdentityResolver } from "./AtIngressVerifier.js";
import { AtIngressHttpClient, AtIngressHttpError } from "./AtIngressHttpClient.js";
import { isValidDid, isValidHandle } from "../identity/HandleResolutionReader.js";

/** Minimal Redis interface accepted by the DID document L2 cache. Compatible with ioredis. */
export interface DidDocRedisCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, exFlag: "EX", ttlSeconds: number): Promise<unknown>;
  del?(...keys: string[]): Promise<unknown>;
}

export interface HttpAtIdentityResolverOptions {
  fetchImpl?: typeof fetch;
  resolveTxtImpl?: typeof defaultResolveTxt;
  timeoutMs?: number;
  maxAttempts?: number;
  maxJsonBytes?: number;
  didDocumentCacheTtlMs?: number;
  didDocumentCacheMaxEntries?: number;
  failedResolutionCacheTtlMs?: number;
  /** Optional Redis client for a persistent L2 DID document cache (survives process restarts). */
  redisCache?: DidDocRedisCache;
  /** TTL for Redis DID document cache entries in seconds. Defaults to 300 (5 min). */
  redisCacheTtlSeconds?: number;
}

export interface ResolvedAtDidDocument {
  did: string;
  didDocument: Record<string, unknown>;
  pdsEndpoint: string | null;
}

export interface ResolvedAtIdentityDocument extends ResolvedAtDidDocument {
  handle: string | null;
}

type TimedCache<T> = Map<string, { resolved: T; expiresAt: number }>;

interface LoadedDocument {
  document: ResolvedAtDidDocument;
  /** The last good document, because the authority could not be reached. */
  fallback: boolean;
}

/** How long the last good document stands in before the authority is asked again. */
const FALLBACK_TTL_MS = 30_000;
/**
 * All attempts at a document together. A commit waits for this, and its whole
 * batch with it. The PLC directory gets longer than a did:web host, which can
 * be anybody's server. A followed repo's commit lost to a longer outage is
 * recovered by the sync rebuild its next commit asks for.
 */
const PLC_TOTAL_TIMEOUT_MS = 20_000;
const DID_WEB_TOTAL_TIMEOUT_MS = 10_000;
/**
 * Limits for checking a handle. Its DNS and web servers belong to whoever owns
 * the name; without a limit, dead ones took over half a minute to give up on.
 */
const HANDLE_DNS_TIMEOUT_MS = 4_000;
const HANDLE_WELL_KNOWN_TOTAL_TIMEOUT_MS = 6_000;

export class HttpAtIdentityResolver implements AtIdentityResolver {
  private readonly httpClient: AtIngressHttpClient;
  private readonly resolveTxtImpl: typeof defaultResolveTxt;
  private readonly maxJsonBytes: number;
  private readonly didDocumentCacheTtlMs: number;
  private readonly didDocumentCacheMaxEntries: number;
  private readonly didDocumentCache: TimedCache<ResolvedAtIdentityDocument> = new Map();
  /** Documents whose handle has not been checked (see resolveDocumentOnly). */
  private readonly documentOnlyCache: TimedCache<ResolvedAtDidDocument> = new Map();
  private readonly failedResolutionCacheTtlMs: number;
  private readonly failedResolutionCache = new Map<string, {
    reason: string;
    expiresAt: number;
  }>();
  private readonly inFlightResolutions = new Map<string, Promise<ResolvedAtIdentityDocument>>();
  private readonly inFlightDocuments = new Map<string, Promise<LoadedDocument>>();
  /**
   * DIDs whose cached document was set aside by invalidate(): the next
   * lookup asks the authority, and falls back to the set-aside document if
   * the authority can't be reached, so an outage never costs a working key.
   */
  private readonly setAside = new Map<string, ResolvedAtDidDocument | null>();
  /** Which invalidate() call last hit each DID, to notice one during a lookup. */
  private readonly invalidatedAt = new Map<string, number>();
  private invalidations = 0;
  private readonly redisCache: DidDocRedisCache | null;
  private readonly redisCacheTtlSeconds: number;

  private _fetchAttempts = 0;
  private _positiveCacheHits = 0;
  private _negativeCacheHits = 0;
  private _inFlightDedup = 0;
  private _redisCacheHits = 0;

  public constructor(options: HttpAtIdentityResolverOptions = {}) {
    this.httpClient = new AtIngressHttpClient({
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      maxAttempts: options.maxAttempts,
    });
    this.resolveTxtImpl = options.resolveTxtImpl ?? defaultResolveTxt;
    this.maxJsonBytes = clampInteger(options.maxJsonBytes ?? 256_000, 8_192, 2_000_000);
    this.didDocumentCacheTtlMs = clampInteger(options.didDocumentCacheTtlMs ?? 30_000, 0, 15 * 60_000);
    this.didDocumentCacheMaxEntries = clampInteger(options.didDocumentCacheMaxEntries ?? 2_000, 1, 50_000);
    this.failedResolutionCacheTtlMs = clampInteger(options.failedResolutionCacheTtlMs ?? 15_000, 0, 5 * 60_000);
    this.redisCache = options.redisCache ?? null;
    this.redisCacheTtlSeconds = clampInteger(options.redisCacheTtlSeconds ?? 300, 30, 3_600);
  }

  public getMetrics(): {
    fetchAttempts: number;
    positiveCacheHits: number;
    negativeCacheHits: number;
    inFlightDedup: number;
    redisCacheHits: number;
  } {
    return {
      fetchAttempts: this._fetchAttempts,
      positiveCacheHits: this._positiveCacheHits,
      negativeCacheHits: this._negativeCacheHits,
      inFlightDedup: this._inFlightDedup,
      redisCacheHits: this._redisCacheHits,
    };
  }

  public async resolveIdentity(did: string): Promise<{
    success: boolean;
    handle?: string;
    didDocument?: Record<string, unknown>;
    reason?: string;
  }> {
    try {
      const resolved = await this.resolveDocument(did);
      return {
        success: true,
        handle: resolved.handle ?? undefined,
        didDocument: resolved.didDocument,
      };
    } catch (error) {
      return {
        success: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * The DID document alone, for callers that need the signing key or the PDS:
   * neither depends on the handle. Checking a handle means asking servers its
   * owner runs, and one that never answers must not hold up a signature check.
   */
  public async resolveDidDocument(did: string): Promise<{
    success: boolean;
    didDocument?: Record<string, unknown>;
    reason?: string;
  }> {
    try {
      return { success: true, didDocument: (await this.resolveDocumentOnly(did)).didDocument };
    } catch (error) {
      return { success: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /** resolveDocument() without the handle; throws when the document can't be had. */
  public async resolveDocumentOnly(did: string): Promise<ResolvedAtDidDocument> {
    return (await this.loadDocument(did)).document;
  }

  public async invalidate(did: string): Promise<void> {
    const previous = this.didDocumentCache.get(did)?.resolved
      ?? this.documentOnlyCache.get(did)?.resolved
      ?? this.setAside.get(did)
      ?? null;
    setBounded(this.setAside, did, previous, this.didDocumentCacheMaxEntries);
    this.didDocumentCache.delete(did);
    this.documentOnlyCache.delete(did);
    this.failedResolutionCache.delete(did);
    // A lookup already under way may return the old document; don't let it
    // be cached or shared with callers that asked after this point.
    this.inFlightResolutions.delete(did);
    this.inFlightDocuments.delete(did);
    this.invalidations += 1;
    setBounded(this.invalidatedAt, did, this.invalidations, this.didDocumentCacheMaxEntries);
  }

  public async resolveDocument(did: string): Promise<ResolvedAtIdentityDocument> {
    if (!isValidDid(did)) {
      throw new Error(`Unsupported or invalid DID: ${did}`);
    }

    const cached = readFresh(this.didDocumentCache, did);
    if (cached) {
      this._positiveCacheHits += 1;
      return cached;
    }
    this.throwIfRecentlyFailed(did);

    const inflight = this.inFlightResolutions.get(did);
    if (inflight) {
      this._inFlightDedup += 1;
      return inflight;
    }
    return trackInFlight(this.inFlightResolutions, did, this.resolveDocumentInner(did));
  }

  private async resolveDocumentInner(did: string): Promise<ResolvedAtIdentityDocument> {
    const invalidatedAt = this.invalidatedAt.get(did);
    const shared = await this.readRedis<ResolvedAtIdentityDocument>(redisIdentityKey(did), did);
    if (shared) {
      if (this.invalidatedAt.get(did) === invalidatedAt) {
        this.cacheLocally(this.didDocumentCache, did, shared);
      }
      return shared;
    }

    const { document, fallback } = await this.loadDocument(did);
    if (fallback && "handle" in document) {
      const resolved = document as ResolvedAtIdentityDocument;
      this.didDocumentCache.set(did, { resolved, expiresAt: Date.now() + FALLBACK_TTL_MS });
      return resolved;
    }

    const handle = await this.resolvePrimaryHandle(document.didDocument, did);
    const resolved: ResolvedAtIdentityDocument = {
      did,
      didDocument: document.didDocument,
      handle,
      pdsEndpoint: document.pdsEndpoint,
    };
    // Not when the document was set aside meanwhile, or stands in for one
    // the authority could not give.
    if (!fallback && this.invalidatedAt.get(did) === invalidatedAt) {
      this.cacheLocally(this.didDocumentCache, did, resolved);
      this.writeRedis(redisIdentityKey(did), resolved);
    }
    return resolved;
  }

  private async loadDocument(did: string): Promise<LoadedDocument> {
    if (!isValidDid(did)) {
      throw new Error(`Unsupported or invalid DID: ${did}`);
    }

    const cached = readFresh(this.documentOnlyCache, did) ?? readFresh(this.didDocumentCache, did);
    if (cached) {
      this._positiveCacheHits += 1;
      return { document: cached, fallback: this.setAside.has(did) };
    }
    this.throwIfRecentlyFailed(did);

    const inflight = this.inFlightDocuments.get(did);
    if (inflight) {
      this._inFlightDedup += 1;
      return inflight;
    }
    return trackInFlight(this.inFlightDocuments, did, this.loadDocumentInner(did));
  }

  private async loadDocumentInner(did: string): Promise<LoadedDocument> {
    const invalidatedAt = this.invalidatedAt.get(did);
    const shared = await this.readRedis<ResolvedAtDidDocument>(redisDocumentKey(did), did);
    if (shared) {
      if (this.invalidatedAt.get(did) === invalidatedAt) {
        this.cacheLocally(this.documentOnlyCache, did, shared);
      }
      return { document: shared, fallback: false };
    }

    this._fetchAttempts += 1;
    let didDocument: Record<string, unknown>;
    try {
      didDocument = await this.httpClient.requestJson(buildDidResolutionUrl(did), {
        accept: "application/json, application/did+ld+json, application/did+json",
        maxBytes: this.maxJsonBytes,
        totalTimeoutMs: did.startsWith("did:web:") ? DID_WEB_TOTAL_TIMEOUT_MS : PLC_TOTAL_TIMEOUT_MS,
      });
    } catch (error) {
      const fallback = this.setAside.get(did);
      if (fallback) {
        // Keep using the last good document for a short while and ask the
        // authority again after that.
        this.documentOnlyCache.set(did, { resolved: fallback, expiresAt: Date.now() + FALLBACK_TTL_MS });
        return { document: fallback, fallback: true };
      }
      if (this.failedResolutionCacheTtlMs > 0) {
        this.failedResolutionCache.set(did, {
          reason: error instanceof Error ? error.message : String(error),
          expiresAt: Date.now() + this.failedResolutionCacheTtlMs,
        });
      }
      throw error;
    }

    if (didDocument["id"] !== did) {
      throw new Error(`Resolved DID document did not match ${did}`);
    }

    const document: ResolvedAtDidDocument = {
      did,
      didDocument,
      pdsEndpoint: extractPdsEndpoint(didDocument),
    };
    if (this.invalidatedAt.get(did) === invalidatedAt) {
      if (this.setAside.delete(did)) {
        // The shared copy with the handle still holds the document that was
        // in doubt, and would be read again now that nothing is set aside.
        this.redisCache?.del?.(redisIdentityKey(did))?.catch(() => { /* expires on its own */ });
      }
      this.cacheLocally(this.documentOnlyCache, did, document);
      this.writeRedis(redisDocumentKey(did), document);
    }
    return { document, fallback: false };
  }

  private throwIfRecentlyFailed(did: string): void {
    const failed = this.failedResolutionCache.get(did);
    if (!failed) return;
    if (failed.expiresAt > Date.now()) {
      this._negativeCacheHits += 1;
      throw new Error(failed.reason);
    }
    this.failedResolutionCache.delete(did);
  }

  private async resolvePrimaryHandle(
    didDocument: Record<string, unknown>,
    did: string,
  ): Promise<string | null> {
    const handle = extractPrimaryHandle(didDocument);
    if (!handle) {
      return null;
    }

    try {
      const resolvedDid = await this.resolveHandle(handle);
      return resolvedDid === did ? handle : "handle.invalid";
    } catch {
      return "handle.invalid";
    }
  }

  /**
   * The DID a handle claims (DNS TXT, then /.well-known/atproto-did), or null.
   * One direction only: callers that act on the DID must check that the DID
   * document names the handle back (resolveDocument(did).handle === handle).
   */
  public async resolveHandleToDid(handle: string): Promise<string | null> {
    return this.resolveHandle(handle.trim().toLowerCase());
  }

  private async resolveHandle(handle: string): Promise<string | null> {
    if (!isValidHandle(handle) || handle === "handle.invalid") {
      return null;
    }

    const dnsDid = await this.resolveHandleViaDns(handle);
    if (dnsDid) {
      return dnsDid;
    }

    const wellKnownUrl = buildHandleWellKnownUrl(handle);
    try {
      const body = await this.httpClient.requestText(wellKnownUrl, {
        accept: "text/plain",
        maxBytes: 4_096,
        totalTimeoutMs: HANDLE_WELL_KNOWN_TOTAL_TIMEOUT_MS,
      });
      const candidate = body.trim();
      return isValidDid(candidate) ? candidate : null;
    } catch (error) {
      if (error instanceof AtIngressHttpError && !error.retryable) {
        return null;
      }
      return null;
    }
  }

  private async resolveHandleViaDns(handle: string): Promise<string | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const records = await Promise.race([
        this.resolveTxtImpl(`_atproto.${handle}`),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Handle DNS lookup timed out")), HANDLE_DNS_TIMEOUT_MS);
        }),
      ]);
      for (const record of records) {
        const joined = record.join("");
        const did = extractDidFromTxtRecord(joined);
        if (did) {
          return did;
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private cacheLocally<T>(cache: TimedCache<T>, did: string, resolved: T): void {
    if (this.didDocumentCacheTtlMs <= 0) return;
    setBounded(
      cache,
      did,
      { resolved, expiresAt: Date.now() + this.didDocumentCacheTtlMs },
      this.didDocumentCacheMaxEntries,
    );
  }

  private async readRedis<T>(key: string, did: string): Promise<T | null> {
    // After invalidate() the shared Redis copy is what is in doubt too.
    if (!this.redisCache || this.setAside.has(did)) return null;
    try {
      const raw = await this.redisCache.get(key);
      if (!raw) return null;
      const resolved = JSON.parse(raw) as T;
      this._redisCacheHits += 1;
      return resolved;
    } catch {
      // Redis unavailable: fall through to HTTP resolution.
      return null;
    }
  }

  private writeRedis(key: string, value: unknown): void {
    this.redisCache
      ?.set(key, JSON.stringify(value), "EX", this.redisCacheTtlSeconds)
      .catch(() => { /* Redis write failure is non-fatal */ });
  }
}

function redisIdentityKey(did: string): string {
  return `at:did:doc:${did}`;
}

function redisDocumentKey(did: string): string {
  return `at:did:doc-only:${did}`;
}

function readFresh<T>(cache: TimedCache<T>, did: string): T | null {
  const entry = cache.get(did);
  if (!entry) return null;
  if (entry.expiresAt > Date.now()) return entry.resolved;
  cache.delete(did);
  return null;
}

/** Set a key as the newest entry, dropping the oldest ones beyond maxEntries. */
function setBounded<T>(map: Map<string, T>, key: string, value: T, maxEntries: number): void {
  map.delete(key);
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

/** Share one lookup between callers. invalidate() may have replaced it by the time it ends. */
function trackInFlight<T>(inFlight: Map<string, Promise<T>>, did: string, lookup: Promise<T>): Promise<T> {
  const tracked = lookup.finally(() => {
    if (inFlight.get(did) === tracked) inFlight.delete(did);
  });
  inFlight.set(did, tracked);
  return tracked;
}

function buildDidResolutionUrl(did: string): string {
  if (did.startsWith("did:plc:")) {
    return `https://plc.directory/${encodeURIComponent(did)}`;
  }

  if (!did.startsWith("did:web:")) {
    throw new Error(`Unsupported DID method for ${did}`);
  }

  const target = parseDidWebTarget(did);
  const protocol = target.hostname === "localhost" ? "http:" : "https:";
  const url = new URL(`${protocol}//${target.authority}`);

  if (target.pathSegments.length === 0) {
    url.pathname = "/.well-known/did.json";
  } else {
    url.pathname = `/${target.pathSegments.map((segment) => encodeURIComponent(segment)).join("/")}/did.json`;
  }

  url.search = "";
  url.hash = "";
  return url.toString();
}

function buildHandleWellKnownUrl(handle: string): string {
  const protocol = handle === "localhost" || handle.startsWith("localhost:")
    ? "http:"
    : "https:";
  return new URL("/.well-known/atproto-did", `${protocol}//${handle}`).toString();
}

function parseDidWebTarget(did: string): {
  hostname: string;
  authority: string;
  pathSegments: string[];
} {
  const encodedIdentifier = did.slice("did:web:".length);
  const encodedParts = encodedIdentifier.split(":");
  const encodedAuthority = encodedParts[0] ?? "";
  const encodedPathSegments = encodedParts.slice(1);
  const authority = decodeURIComponent(encodedAuthority);
  const pathSegments = encodedPathSegments.map((segment) => decodeURIComponent(segment));

  if (!authority || authority.includes("/") || authority.includes("?") || authority.includes("#")) {
    throw new Error(`Unsupported did:web identifier: ${did}`);
  }

  if (pathSegments.some((segment) => !segment || segment.includes("/") || segment.includes("?") || segment.includes("#"))) {
    throw new Error(`Unsupported did:web path segments: ${did}`);
  }

  const probe = authority.includes(":")
    ? new URL(`http://${authority}`)
    : new URL(`https://${authority}`);

  if (probe.username || probe.password) {
    throw new Error(`did:web authority must not contain credentials: ${did}`);
  }

  if (probe.hostname !== "localhost" && probe.protocol !== "https:") {
    throw new Error(`did:web authority must resolve to HTTPS: ${did}`);
  }

  if (probe.pathname !== "/" || probe.search || probe.hash) {
    throw new Error(`did:web authority must not contain a path or query: ${did}`);
  }

  if (probe.hostname !== "localhost" && probe.port) {
    throw new Error(`did:web ports are only supported for localhost: ${did}`);
  }

  return {
    hostname: probe.hostname,
    authority: probe.port ? `${probe.hostname}:${probe.port}` : probe.hostname,
    pathSegments,
  };
}

function extractPrimaryHandle(didDocument: Record<string, unknown>): string | null {
  const aliases = didDocument["alsoKnownAs"];
  if (!Array.isArray(aliases)) {
    return null;
  }

  for (const alias of aliases) {
    if (typeof alias !== "string" || !alias.startsWith("at://")) {
      continue;
    }

    const candidate = alias.slice("at://".length).trim().toLowerCase();
    if (candidate && isValidHandle(candidate)) {
      return candidate;
    }
  }

  return null;
}

function extractPdsEndpoint(didDocument: Record<string, unknown>): string | null {
  const services = didDocument["service"];
  if (!Array.isArray(services)) {
    return null;
  }

  for (const service of services) {
    if (!service || typeof service !== "object" || Array.isArray(service)) {
      continue;
    }

    const record = service as Record<string, unknown>;
    const id = typeof record["id"] === "string" ? record["id"] : "";
    const type = typeof record["type"] === "string" ? record["type"] : "";
    if (!id.endsWith("#atproto_pds") || type !== "AtprotoPersonalDataServer") {
      continue;
    }

    const endpoint = typeof record["serviceEndpoint"] === "string"
      ? normalizePdsEndpoint(record["serviceEndpoint"])
      : null;
    if (endpoint) {
      return endpoint;
    }
  }

  return null;
}

function normalizePdsEndpoint(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }

  const localhostHttp = parsed.protocol === "http:" && parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !localhostHttp) {
    return null;
  }

  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return null;
  }

  return parsed.origin;
}

function extractDidFromTxtRecord(record: string): string | null {
  const trimmed = record.trim().replace(/^"+|"+$/g, "");
  const directMatch = trimmed.match(/(?:^|;)did=(did:[a-z]+:[A-Za-z0-9._:-]+)(?:;|$)/);
  if (directMatch?.[1] && isValidDid(directMatch[1])) {
    return directMatch[1];
  }

  const legacyMatch = trimmed.match(/(?:^|;)v=atproto;t=did;v=(did:[a-z]+:[A-Za-z0-9._:-]+)(?:;|$)/);
  if (legacyMatch?.[1] && isValidDid(legacyMatch[1])) {
    return legacyMatch[1];
  }

  return null;
}

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
