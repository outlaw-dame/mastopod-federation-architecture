import { createHash } from "node:crypto";
import type { Dispatcher } from "undici";
import { secureActivityPubRequest, isUnsafeActivityPubTargetError } from "../security/activitypub-egress-policy.js";

/**
 * Remote reads for ActivityPods (Tier 1) through the sidecar (Tier 2).
 *
 * The pod used to dereference remote actors, objects and collections itself
 * (SemApps `signature.proxy.query` and `ldp.remote.get`): a plain fetch with
 * no SSRF guard, size cap, timeout, blocks or rate limit. Here every read:
 *
 *   1. is refused for blocked domains and subject-policy matches, before any
 *      network call and again for every redirect hop;
 *   2. is rate limited per remote domain (the limiter delivery uses);
 *   3. is signed by ActivityPods (keys never leave Tier 1): as the pod user
 *      when the pod asks for it, otherwise as the instance actor;
 *   4. goes through the egress policy: validated, DNS-pinned connection,
 *      no automatic redirects (each hop is re-checked here, at most 3);
 *   5. is read with a size cap and a timeout, and must be JSON (ActivityStreams);
 *   6. must come from the origin it claims: an object whose `id` is on
 *      another origin is fetched again from that `id`, as Mastodon does.
 *
 * Unsigned reads (instance actor) are cached briefly; reads signed as a user
 * never are, since the remote server may answer per reader.
 */

export type RemoteFetchRefusal =
  | "invalid-url"
  | "unsafe-target"
  | "domain-blocked"
  | "policy"
  | "rate-limited"
  | "signing-failed"
  | "remote-status"
  | "too-many-redirects"
  | "insecure-redirect"
  | "unsupported-type"
  | "too-large"
  | "invalid-json"
  | "origin-mismatch"
  | "timeout"
  | "network";

export type RemoteFetchResult =
  | { ok: true; status: 200; contentType: string; body: unknown; finalUrl: string; cached: boolean }
  | { ok: false; status: number; reason: RemoteFetchRefusal };

export interface RemoteFetchRequest {
  url: string;
  /** A local actor to sign as (the pod user). Omitted: the instance actor signs. */
  signAs?: string | null;
  accept?: string;
}

export interface RemoteFetchCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export interface RemoteFetchDeps {
  sign(actorUri: string, url: string): Promise<{ date: string; signature: string } | null>;
  isDomainBlocked(domain: string): Promise<boolean>;
  checkDomainRateLimit(domain: string): Promise<boolean>;
  /** Provider-managed subject rules; "filter" and "reject" both refuse the read. */
  subjectPolicy?(input: { url: string; originHost: string }): Promise<"accept" | "filter" | "reject">;
  cache?: RemoteFetchCache;
  instanceActorUri: string;
  userAgent: string;
  /** Defaults to the sidecar's egress policy; injectable for tests. */
  request?: (url: string, options: { method: "GET"; headers: Record<string, string>; headersTimeout: number; bodyTimeout: number }) => Promise<Dispatcher.ResponseData>;
  maxBytes?: number;
  timeoutMs?: number;
  cacheTtlSeconds?: number;
}

const ACCEPT_DEFAULT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams", application/json;q=0.5';
const JSON_TYPES = /^(application\/(activity\+json|ld\+json|json)|application\/[a-z0-9.+-]+\+json)$/;
const MAX_REDIRECTS = 3;

export class RemoteFetchService {
  private readonly maxBytes: number;
  private readonly timeoutMs: number;
  private readonly cacheTtlSeconds: number;

  constructor(private readonly deps: RemoteFetchDeps) {
    this.maxBytes = deps.maxBytes ?? 1024 * 1024;
    this.timeoutMs = deps.timeoutMs ?? 10_000;
    this.cacheTtlSeconds = deps.cacheTtlSeconds ?? 60;
  }

  async fetch(request: RemoteFetchRequest): Promise<RemoteFetchResult> {
    const accept = normalizeAccept(request.accept);
    const signer = request.signAs || this.deps.instanceActorUri;
    const cacheable = !request.signAs && Boolean(this.deps.cache);
    const cacheKey = `ap:remote-fetch:${createHash("sha256").update(`${accept}\n${request.url}`).digest("hex")}`;

    if (cacheable) {
      const hit = await this.deps.cache!.get(cacheKey).catch(() => null);
      if (hit) {
        try {
          const parsed = JSON.parse(hit) as { contentType: string; body: unknown; finalUrl: string };
          return { ok: true, status: 200, contentType: parsed.contentType, body: parsed.body, finalUrl: parsed.finalUrl, cached: true };
        } catch {
          // ignore a corrupt entry
        }
      }
    }

    const first = await this.fetchFollowingRedirects(request.url, signer, accept);
    if (!first.ok) return first;

    let result = first;
    const claimedId = idOf(first.body);
    if (claimedId && !sameOrigin(claimedId, first.finalUrl)) {
      // The object says it lives elsewhere: only believe its home server.
      const fromHome = await this.fetchFollowingRedirects(claimedId, signer, accept);
      if (!fromHome.ok) return fromHome.reason === "remote-status" ? { ok: false, status: 502, reason: "origin-mismatch" } : fromHome;
      const homeId = idOf(fromHome.body);
      if (homeId !== claimedId || !sameOrigin(homeId, fromHome.finalUrl)) {
        return { ok: false, status: 502, reason: "origin-mismatch" };
      }
      result = fromHome;
    }

    if (cacheable) {
      await this.deps.cache!
        .set(cacheKey, JSON.stringify({ contentType: result.contentType, body: result.body, finalUrl: result.finalUrl }), this.cacheTtlSeconds)
        .catch(() => undefined);
    }
    return result;
  }

  private async fetchFollowingRedirects(startUrl: string, signer: string, accept: string): Promise<RemoteFetchResult> {
    let current: URL;
    try {
      current = new URL(startUrl);
    } catch {
      return { ok: false, status: 400, reason: "invalid-url" };
    }
    if (current.hash) current.hash = "";

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const refused = await this.checkPolicy(current);
      if (refused) return refused;

      const signed = await this.deps.sign(signer, current.href).catch(() => null);
      if (!signed) return { ok: false, status: 502, reason: "signing-failed" };

      let response: Dispatcher.ResponseData;
      try {
        response = await (this.deps.request ?? defaultRequest)(current.href, {
          method: "GET",
          headers: {
            accept,
            date: signed.date,
            signature: signed.signature,
            "user-agent": this.deps.userAgent,
          },
          headersTimeout: this.timeoutMs,
          bodyTimeout: this.timeoutMs,
        });
      } catch (error) {
        if (isUnsafeActivityPubTargetError(error)) return { ok: false, status: 403, reason: "unsafe-target" };
        if (isTimeout(error)) return { ok: false, status: 504, reason: "timeout" };
        return { ok: false, status: 502, reason: "network" };
      }

      if (response.statusCode >= 300 && response.statusCode < 400 && response.statusCode !== 304) {
        await response.body.dump().catch(() => undefined);
        const location = headerValue(response.headers["location"]);
        if (!location) return { ok: false, status: 502, reason: "remote-status" };
        if (hop === MAX_REDIRECTS) return { ok: false, status: 502, reason: "too-many-redirects" };
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          return { ok: false, status: 502, reason: "remote-status" };
        }
        if (current.protocol === "https:" && next.protocol !== "https:") {
          return { ok: false, status: 502, reason: "insecure-redirect" };
        }
        next.hash = "";
        current = next;
        continue;
      }

      if (response.statusCode !== 200) {
        await response.body.dump().catch(() => undefined);
        // Pass through what the app can act on; anything else is a bad gateway.
        const status = [401, 403, 404, 410].includes(response.statusCode) ? response.statusCode : 502;
        return { ok: false, status, reason: "remote-status" };
      }

      const contentType = (headerValue(response.headers["content-type"]) ?? "").split(";")[0]!.trim().toLowerCase();
      if (!JSON_TYPES.test(contentType)) {
        await response.body.dump().catch(() => undefined);
        return { ok: false, status: 415, reason: "unsupported-type" };
      }

      const declared = Number(headerValue(response.headers["content-length"]));
      if (Number.isFinite(declared) && declared > this.maxBytes) {
        await response.body.dump().catch(() => undefined);
        return { ok: false, status: 413, reason: "too-large" };
      }

      let text: string;
      try {
        text = await readCapped(response.body, this.maxBytes);
      } catch (error) {
        if ((error as Error).message === "too-large") return { ok: false, status: 413, reason: "too-large" };
        if (isTimeout(error)) return { ok: false, status: 504, reason: "timeout" };
        return { ok: false, status: 502, reason: "network" };
      }

      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return { ok: false, status: 502, reason: "invalid-json" };
      }
      return { ok: true, status: 200, contentType, body, finalUrl: current.href, cached: false };
    }
    return { ok: false, status: 502, reason: "too-many-redirects" };
  }

  private async checkPolicy(url: URL): Promise<RemoteFetchResult | null> {
    if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, status: 400, reason: "invalid-url" };
    if (url.username || url.password) return { ok: false, status: 400, reason: "invalid-url" };
    const host = url.hostname.toLowerCase();
    if (await this.deps.isDomainBlocked(host)) return { ok: false, status: 403, reason: "domain-blocked" };
    if (this.deps.subjectPolicy) {
      const verdict = await this.deps.subjectPolicy({ url: url.href, originHost: host });
      if (verdict !== "accept") return { ok: false, status: 403, reason: "policy" };
    }
    if (!(await this.deps.checkDomainRateLimit(host))) return { ok: false, status: 429, reason: "rate-limited" };
    return null;
  }
}

function defaultRequest(
  url: string,
  options: { method: "GET"; headers: Record<string, string>; headersTimeout: number; bodyTimeout: number },
): Promise<Dispatcher.ResponseData> {
  return secureActivityPubRequest(url, options);
}

function normalizeAccept(value: string | undefined): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512 || /[\r\n]/.test(value)) return ACCEPT_DEFAULT;
  return value;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function idOf(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const id = (body as Record<string, unknown>)["id"] ?? (body as Record<string, unknown>)["@id"];
  return typeof id === "string" && /^https?:\/\//.test(id) ? id : null;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function isTimeout(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code ?? "";
  return /TIMEOUT/i.test(code) || (error as Error | null)?.name === "TimeoutError";
}

async function readCapped(body: Dispatcher.ResponseData["body"], maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.byteLength;
    if (total > maxBytes) {
      body.destroy();
      throw new Error("too-large");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
