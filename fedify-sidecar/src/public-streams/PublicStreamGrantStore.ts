/**
 * Who may subscribe to which public streams.
 *
 * A grant is made by an admin for a server, or by a Pod for an app its user
 * approved. Its token is shown once, when it is made: only its SHA-256 hash is
 * kept, so the store never holds a usable token.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Redis } from "ioredis";
import { isPublicStreamName, type PublicStreamName } from "./catalog.js";

export const TOKEN_PREFIX = "pst_";
const MAX_GRANTS = 10_000;
const MAX_LABEL = 120;

export interface PublicStreamGrant {
  id: string;
  kind: "server" | "app";
  label: string;
  streams: PublicStreamName[];
  maxConnections: number;
  createdAt: string;
  expiresAt?: string;
  /** For an app grant, the Pod account that approved it and the app's id. */
  approvedBy?: string;
  appId?: string;
}

export interface NewGrant {
  kind: "server" | "app";
  label: string;
  streams: PublicStreamName[];
  maxConnections?: number;
  expiresInDays?: number;
  approvedBy?: string;
  appId?: string;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** A token's shape: pst_ and 43 base64url characters (32 random bytes). */
export function looksLikeToken(value: unknown): value is string {
  return typeof value === "string" && /^pst_[A-Za-z0-9_-]{43}$/.test(value);
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return text ? text.slice(0, max) : undefined;
}

export class PublicStreamGrantStore {
  private readonly prefix: string;

  constructor(private readonly redis: Redis, prefix = "pubstream:v1") {
    this.prefix = prefix;
  }

  private tokenKey(hash: string): string { return `${this.prefix}:token:${hash}`; }
  private get indexKey(): string { return `${this.prefix}:grants`; }

  /** Make a grant. Returns the grant and its token, which is not kept. */
  async create(input: NewGrant): Promise<{ grant: PublicStreamGrant; token: string }> {
    const streams = [...new Set(input.streams)].filter(isPublicStreamName);
    if (streams.length === 0) throw new Error("A grant needs at least one stream");
    if (input.kind !== "server" && input.kind !== "app") throw new Error("kind must be server or app");
    const label = cleanText(input.label, MAX_LABEL);
    if (!label) throw new Error("label is required");
    if (input.kind === "app" && (!cleanText(input.approvedBy, 2048) || !cleanText(input.appId, 2048))) {
      throw new Error("An app grant needs approvedBy and appId");
    }
    if ((await this.redis.hlen(this.indexKey)) >= MAX_GRANTS) throw new Error("Too many grants; revoke some first");
    const now = Date.now();
    let days: number | undefined;
    if (input.expiresInDays !== undefined && input.expiresInDays !== null) {
      const n = Number(input.expiresInDays);
      if (!Number.isInteger(n) || n < 1 || n > 3650) throw new Error("expiresInDays must be a whole number from 1 to 3650");
      days = n;
    }
    const grant: PublicStreamGrant = {
      id: randomBytes(9).toString("base64url"),
      kind: input.kind,
      label,
      streams,
      maxConnections: boundedInt(input.maxConnections, 2, 1, 10),
      createdAt: new Date(now).toISOString(),
      ...(days ? { expiresAt: new Date(now + days * 86_400_000).toISOString() } : {}),
      ...(input.kind === "app" ? { approvedBy: cleanText(input.approvedBy, 2048)!, appId: cleanText(input.appId, 2048)! } : {}),
    };
    const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
    const hash = hashToken(token);
    const ttlSec = grant.expiresAt ? Math.ceil((Date.parse(grant.expiresAt) - now) / 1000) : undefined;
    const multi = this.redis.multi();
    if (ttlSec) multi.set(this.tokenKey(hash), JSON.stringify(grant), "EX", ttlSec);
    else multi.set(this.tokenKey(hash), JSON.stringify(grant));
    multi.hset(this.indexKey, grant.id, hash);
    await multi.exec();
    return { grant, token };
  }

  /** The live grant a token stands for, or null. */
  async lookup(token: unknown): Promise<PublicStreamGrant | null> {
    if (!looksLikeToken(token)) return null;
    const raw = await this.redis.get(this.tokenKey(hashToken(token)));
    const grant = parseGrant(raw);
    if (!grant) return null;
    if (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now()) return null;
    return grant;
  }

  /** Whether the grant with this id still stands. */
  async isLive(id: string): Promise<boolean> {
    const hash = await this.redis.hget(this.indexKey, id);
    if (!hash) return false;
    const grant = parseGrant(await this.redis.get(this.tokenKey(hash)));
    return grant !== null && grant.id === id && (!grant.expiresAt || Date.parse(grant.expiresAt) > Date.now());
  }

  async list(): Promise<PublicStreamGrant[]> {
    const index = await this.redis.hgetall(this.indexKey);
    const out: PublicStreamGrant[] = [];
    const stale: string[] = [];
    for (const [id, hash] of Object.entries(index)) {
      const grant = parseGrant(await this.redis.get(this.tokenKey(hash)));
      if (grant && grant.id === id) out.push(grant);
      else stale.push(id);
    }
    if (stale.length) await this.redis.hdel(this.indexKey, ...stale);
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** Revoke a grant. With `onlyApp`, only an app grant approved by that account and for that app. */
  async revoke(id: string, onlyApp?: { approvedBy: string; appId?: string }): Promise<boolean> {
    const hash = await this.redis.hget(this.indexKey, id);
    if (!hash) return false;
    if (onlyApp) {
      const grant = parseGrant(await this.redis.get(this.tokenKey(hash)));
      if (!grant || grant.kind !== "app" || grant.approvedBy !== onlyApp.approvedBy ||
          (onlyApp.appId !== undefined && grant.appId !== onlyApp.appId)) return false;
    }
    await this.redis.multi().del(this.tokenKey(hash)).hdel(this.indexKey, id).exec();
    return true;
  }
}

function parseGrant(raw: string | null): PublicStreamGrant | null {
  if (!raw) return null;
  try {
    const grant = JSON.parse(raw) as PublicStreamGrant;
    if (!grant || typeof grant.id !== "string" || (grant.kind !== "server" && grant.kind !== "app") ||
        !Array.isArray(grant.streams) || !grant.streams.every(isPublicStreamName)) return null;
    return grant;
  } catch {
    return null;
  }
}
