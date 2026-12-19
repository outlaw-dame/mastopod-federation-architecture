/**
 * Outbound HTTP signature format negotiation ("double-knock").
 *
 * Outbound requests are signed RFC 9421 (Signature-Input / Signature,
 * label sig1) first. When the remote answers 400, 401 or 403, the request is
 * sent once more signed draft-cavage, and the host is remembered as
 * cavage-only for CAVAGE_TTL_MS, after which RFC 9421 is tried again. A host
 * that accepted RFC 9421 is remembered too, so a later refusal from it is
 * taken as a real refusal and not knocked again. Hosts already known never
 * cost a second request.
 *
 * Memory: a bounded in-process LRU (MAX_ENTRIES hosts), backed by Redis when a
 * client is given (keys ap:delivery:sigformat:v1:<host>, with a TTL), so what
 * one sidecar process learns survives restarts and is shared with the others.
 * Redis is read only on an in-process miss, and written only when what is
 * remembered for a host changes. Redis errors never fail a delivery: the
 * request goes out as if nothing were remembered.
 *
 * Off switch: OUTBOUND_RFC9421_SIGNATURES=false signs everything draft-cavage.
 * The Pod has its own: ACTIVITYPODS_RFC9421_OUTBOUND=false makes the signer
 * answer draft-cavage, which the result says, so nothing is retried then.
 */

import { logger } from "../utils/logger.js";

export type HttpSignatureFormat = "rfc9421" | "cavage";

export const OUTBOUND_RFC9421_ENV = "OUTBOUND_RFC9421_SIGNATURES";
export const SIGNATURE_FORMAT_KEY_PREFIX = "ap:delivery:sigformat:v1:";
/** How long a host that refused RFC 9421 but took draft-cavage is sent draft-cavage only. */
export const CAVAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a host that took RFC 9421 is trusted to keep taking it. */
export const RFC9421_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * A host that refused both formats refused for another reason (a block, a
 * gone actor). Send it draft-cavage only, which every server still takes, for
 * a short while instead of knocking twice on every request.
 */
export const BOTH_REFUSED_TTL_MS = 60 * 60 * 1000;
/** How long an in-process "nothing in Redis" answer is kept, so Redis is not read per request. */
export const UNKNOWN_TTL_MS = 5 * 60 * 1000;
export const MAX_ENTRIES = 10_000;
const MAX_TTL_MS = Math.max(CAVAGE_TTL_MS, RFC9421_TTL_MS);
const MAX_HOST_LENGTH = 260;

/** On unless OUTBOUND_RFC9421_SIGNATURES=false. */
export function isOutboundRfc9421Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[OUTBOUND_RFC9421_ENV] !== "false";
}

/** The answers that plausibly mean "signature not understood". Not 404/410/429/5xx. */
export function isSignatureFormatRefusal(status: number | undefined): boolean {
  return status === 400 || status === 401 || status === 403;
}

function isSuccess(status: number | undefined): boolean {
  return typeof status === "number" && status >= 200 && status < 300;
}

/** The key under which a URL's host is remembered (lower-case host[:port]), or null. */
export function signatureFormatHostOf(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
  return host && host.length <= MAX_HOST_LENGTH ? host : null;
}

/** The parts of an ioredis client the memory uses. */
export interface SignatureFormatRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "PX", ttlMs: number): Promise<unknown>;
}

interface Entry {
  format: HttpSignatureFormat | null;
  expiresAt: number;
}

export interface SignatureFormatMemoryOptions {
  redis?: SignatureFormatRedis | null;
  maxEntries?: number;
  now?: () => number;
}

export class SignatureFormatMemory {
  private readonly entries = new Map<string, Entry>();
  private readonly redis: SignatureFormatRedis | null;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: SignatureFormatMemoryOptions = {}) {
    this.redis = options.redis ?? null;
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? MAX_ENTRIES));
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  /** What is remembered for a host, or null. */
  async get(host: string): Promise<HttpSignatureFormat | null> {
    const now = this.now();
    const hit = this.entries.get(host);
    if (hit && hit.expiresAt > now) {
      // Most recently used goes last; the first entry is the one evicted.
      this.entries.delete(host);
      this.entries.set(host, hit);
      return hit.format;
    }
    if (hit) this.entries.delete(host);
    if (!this.redis) return null;

    let format: HttpSignatureFormat | null = null;
    let ttlMs = UNKNOWN_TTL_MS;
    try {
      const stored = await this.redis.get(`${SIGNATURE_FORMAT_KEY_PREFIX}${host}`);
      if (stored) {
        const [value, until] = stored.split(":");
        const expiresAt = Number(until);
        if ((value === "rfc9421" || value === "cavage") && Number.isFinite(expiresAt) && expiresAt > now) {
          format = value;
          ttlMs = Math.min(expiresAt - now, MAX_TTL_MS);
        }
      }
    } catch (error) {
      logger.debug("Signature format memory: Redis read failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.put(host, format, now + ttlMs);
    return format;
  }

  /** Remember a host's format for ttlMs. */
  async remember(host: string, format: HttpSignatureFormat, ttlMs: number): Promise<void> {
    const expiresAt = this.now() + ttlMs;
    this.put(host, format, expiresAt);
    if (!this.redis) return;
    try {
      // The expiry travels with the value so a shorter TTL read back stays short.
      await this.redis.set(`${SIGNATURE_FORMAT_KEY_PREFIX}${host}`, `${format}:${expiresAt}`, "PX", ttlMs);
    } catch (error) {
      logger.debug("Signature format memory: Redis write failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private put(host: string, format: HttpSignatureFormat | null, expiresAt: number): void {
    this.entries.delete(host);
    this.entries.set(host, { format, expiresAt });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

let processMemory: SignatureFormatMemory | null = null;

/** The process-wide memory: in-process only until index.ts installs a Redis-backed one. */
export function defaultSignatureFormatMemory(): SignatureFormatMemory {
  processMemory ??= new SignatureFormatMemory();
  return processMemory;
}

export function setDefaultSignatureFormatMemory(memory: SignatureFormatMemory): void {
  processMemory = memory;
}

/** One signed send, as the negotiation sees it. */
export interface SignatureFormatAttempt<T> {
  result: T;
  /** The HTTP status the remote answered; undefined when nothing was answered (signing or network failure). */
  status?: number;
  /** The format the request actually carried (the signer may answer draft-cavage to an rfc9421 ask). */
  usedFormat: HttpSignatureFormat;
  /** Releases the response (drains its body) before a second knock. */
  discard?: () => Promise<void>;
  /**
   * The signer refused the RFC 9421 ask itself (nothing was sent): sign
   * draft-cavage instead, remembering nothing about the host.
   */
  signerRefusedFormat?: boolean;
}

export interface SignatureFormatNegotiationOptions<T> {
  url: string;
  send: (format: HttpSignatureFormat) => Promise<SignatureFormatAttempt<T>>;
  memory?: SignatureFormatMemory;
  enabled?: boolean;
}

/**
 * Send a request signed RFC 9421, or draft-cavage for a host known to need it,
 * and knock once more with draft-cavage when an RFC 9421 request is refused by
 * a host not known to take RFC 9421. At most two sends, never more.
 */
export async function sendWithSignatureFormatFallback<T>(
  options: SignatureFormatNegotiationOptions<T>,
): Promise<T> {
  const enabled = options.enabled ?? isOutboundRfc9421Enabled();
  const host = enabled ? signatureFormatHostOf(options.url) : null;
  if (!host) return (await options.send("cavage")).result;

  const memory = options.memory ?? defaultSignatureFormatMemory();
  const remembered = await memory.get(host);
  if (remembered === "cavage") return (await options.send("cavage")).result;

  const first = await options.send("rfc9421");
  if (first.signerRefusedFormat) return (await options.send("cavage")).result;
  if (first.usedFormat !== "rfc9421") return first.result;
  if (isSuccess(first.status)) {
    if (remembered !== "rfc9421") await memory.remember(host, "rfc9421", RFC9421_TTL_MS);
    return first.result;
  }
  if (!isSignatureFormatRefusal(first.status) || remembered === "rfc9421") return first.result;

  await first.discard?.().catch(() => undefined);
  const second = await options.send("cavage");
  if (isSuccess(second.status)) {
    await memory.remember(host, "cavage", CAVAGE_TTL_MS);
    logger.info("Remote host refused an RFC 9421 signature and took draft-cavage; remembering", { host });
  } else if (isSignatureFormatRefusal(second.status)) {
    await memory.remember(host, "cavage", BOTH_REFUSED_TTL_MS);
  }
  return second.result;
}
