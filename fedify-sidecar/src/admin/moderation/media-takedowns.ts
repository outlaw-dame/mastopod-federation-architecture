import { ulid } from "ulid";
import { assertAdminBearer } from "../mrf/auth.js";
import { badRequest, internal, notFound } from "../mrf/errors.js";
import { json } from "../mrf/utils.js";
import type { MRFPermission } from "../mrf/types.js";
import { sha256HexFromRawBlobCid } from "../../at-adapter/blob/BlobCid.js";

/**
 * Media takedowns from the moderation dashboard, for ActivityPub and ATProto
 * media alike.
 *
 * A takedown names one of:
 *   - sourceUrl: a remote file (fediverse attachment, avatar, another PDS's
 *     getBlob address);
 *   - sha256: the content itself, wherever it came from;
 *   - atDid + atCid: an ATProto blob.
 *
 * Effects:
 *   - the media pipeline blocks the source URL and/or the content hash: the
 *     cached processed copy is dropped at once and never served or fetched
 *     again through the proxy (feed and pod readers alike);
 *   - an ATProto blob is also blocked by its content hash (the CID carries
 *     the SHA-256), and when the account is hosted here the blob is taken
 *     down on this PDS too (getBlob refuses it, re-upload is refused, the
 *     bytes leave the public bucket).
 * Revoking restores what the takedown did.
 */

export interface MediaTakedownTarget {
  sourceUrl?: string;
  sha256?: string;
  atDid?: string;
  atCid?: string;
}

export interface MediaTakedownRecord {
  id: string;
  target: MediaTakedownTarget;
  reason?: string;
  appliedBy: string;
  appliedAt: string;
  effects: { pipelineBlocked: boolean; pdsBlobTakendown: boolean };
  revoked: boolean;
  revokedAt?: string;
  revokedBy?: string;
}

export interface MediaTakedownStore {
  put(record: MediaTakedownRecord): Promise<void>;
  get(id: string): Promise<MediaTakedownRecord | null>;
  list(limit: number): Promise<MediaTakedownRecord[]>;
}

export interface MediaTakedownDeps {
  adminToken: string;
  store: MediaTakedownStore;
  authorize(req: Request, permission: MRFPermission): void;
  actorFromRequest(req: Request): string;
  now(): string;
  /** Media pipeline internal API. */
  pipelineBaseUrl?: string;
  pipelineToken?: string;
  /** PDS-side blob takedown for accounts hosted here; returns false when the DID is not hosted here. */
  setLocalBlobTakedown?: (did: string, cid: string, ref: string | null) => Promise<boolean>;
  fetchImpl?: typeof fetch;
  /**
   * Waits between attempts of a pipeline call that failed in transit or with
   * 429/5xx (default 1 s then 3 s: three attempts). Block and unblock are
   * idempotent on the pipeline side, so a retry after a call that did apply
   * changes nothing.
   */
  retryDelaysMs?: number[];
}

const SHA256 = /^[0-9a-f]{64}$/;
const DID = /^did:[a-z]+:[A-Za-z0-9._:%-]{1,2048}$/;
const CID = /^b[a-z2-7]{20,200}$/;

export function parseMediaTakedownTarget(body: unknown): MediaTakedownTarget {
  if (!body || typeof body !== "object") throw badRequest("Body must be an object");
  const raw = (body as Record<string, unknown>)["target"];
  if (!raw || typeof raw !== "object") throw badRequest("target is required");
  const value = raw as Record<string, unknown>;
  const target: MediaTakedownTarget = {};
  if (value["sourceUrl"] !== undefined) {
    if (typeof value["sourceUrl"] !== "string" || value["sourceUrl"].length > 2048) throw badRequest("target.sourceUrl must be a URL");
    let parsed: URL;
    try {
      parsed = new URL(value["sourceUrl"]);
    } catch {
      throw badRequest("target.sourceUrl must be a URL");
    }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      throw badRequest("target.sourceUrl must be an http(s) URL without credentials");
    }
    target.sourceUrl = parsed.toString();
  }
  if (value["sha256"] !== undefined) {
    if (typeof value["sha256"] !== "string" || !SHA256.test(value["sha256"])) throw badRequest("target.sha256 must be 64 lowercase hex characters");
    target.sha256 = value["sha256"];
  }
  if (value["atDid"] !== undefined || value["atCid"] !== undefined) {
    if (typeof value["atDid"] !== "string" || !DID.test(value["atDid"])) throw badRequest("target.atDid must be a DID");
    if (typeof value["atCid"] !== "string" || !CID.test(value["atCid"])) throw badRequest("target.atCid must be a blob CID");
    target.atDid = value["atDid"];
    target.atCid = value["atCid"];
  }
  if (!target.sourceUrl && !target.sha256 && !target.atCid) throw badRequest("target needs sourceUrl, sha256 or atDid+atCid");
  return target;
}

async function callPipeline(deps: MediaTakedownDeps, action: "block" | "unblock", body: Record<string, unknown>): Promise<void> {
  if (!deps.pipelineBaseUrl || !deps.pipelineToken) throw internal("Media pipeline is not configured for takedowns");
  const delays = deps.retryDelaysMs ?? [1_000, 3_000];
  let lastError = "";
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, delays[attempt - 1]));
    let status: number;
    try {
      const response = await (deps.fetchImpl ?? fetch)(`${deps.pipelineBaseUrl.replace(/\/$/, "")}/internal/remote-media/${action}`, {
        method: "POST",
        headers: { authorization: `Bearer ${deps.pipelineToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        // A block can move every public object of a local video (segments included) into quarantine.
        signal: AbortSignal.timeout(action === "block" ? 60_000 : 30_000),
      });
      await response.arrayBuffer().catch(() => undefined);
      if (response.ok) return;
      status = response.status;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      continue;
    }
    lastError = `status ${status}`;
    // A refusal (4xx) will not change on a retry.
    if (status !== 429 && status < 500) break;
  }
  throw internal(`Media pipeline ${action} failed: ${lastError}`);
}

function pipelineTarget(target: MediaTakedownTarget): Record<string, string> {
  const sha256 = target.sha256 ?? (target.atCid ? sha256HexFromRawBlobCid(target.atCid) ?? undefined : undefined);
  return { ...(target.sourceUrl ? { sourceUrl: target.sourceUrl } : {}), ...(sha256 ? { sha256 } : {}) };
}

export async function handleCreateMediaTakedown(req: Request, deps: MediaTakedownDeps): Promise<Response> {
  assertAdminBearer(req.headers, deps.adminToken);
  deps.authorize(req, "provider:write");
  const body = await req.json().catch(() => null);
  const target = parseMediaTakedownTarget(body);
  const reasonRaw = (body as Record<string, unknown>)["reason"];
  const reason = typeof reasonRaw === "string" ? reasonRaw.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, 500) : undefined;
  const canTakeDownBlob = Boolean(target.atDid && target.atCid && deps.setLocalBlobTakedown);
  if (!(deps.pipelineBaseUrl && deps.pipelineToken) && !canTakeDownBlob) {
    // Nothing could enforce it: refuse instead of recording a takedown that did nothing.
    throw internal("Media pipeline is not configured for takedowns");
  }
  const id = ulid();
  const ref = `media-takedown:${id}`;

  const record: MediaTakedownRecord = {
    id,
    target,
    ...(reason ? { reason } : {}),
    appliedBy: deps.actorFromRequest(req),
    appliedAt: deps.now(),
    effects: { pipelineBlocked: false, pdsBlobTakendown: false },
    revoked: false,
  };

  // The record is saved before and after each effect, so a partial failure
  // still leaves a record of what was applied (and can be revoked).
  await deps.store.put(record);
  if (target.atDid && target.atCid && deps.setLocalBlobTakedown) {
    record.effects.pdsBlobTakendown = await deps.setLocalBlobTakedown(target.atDid, target.atCid, ref);
    await deps.store.put(record);
  }
  const forPipeline = pipelineTarget(target);
  const pipelineConfigured = Boolean(deps.pipelineBaseUrl && deps.pipelineToken);
  if (Object.keys(forPipeline).length > 0 && (pipelineConfigured || !record.effects.pdsBlobTakendown)) {
    // Marked before the call: a call that times out may still have been
    // applied, and revoking an unapplied hold is harmless (it lifts only this
    // takedown's own reason).
    record.effects.pipelineBlocked = true;
    await deps.store.put(record);
    await callPipeline(deps, "block", { ...forPipeline, reason: ref });
  }
  return json({ takedown: record }, 201);
}

export async function handleRevokeMediaTakedown(req: Request, deps: MediaTakedownDeps, id: string): Promise<Response> {
  assertAdminBearer(req.headers, deps.adminToken);
  deps.authorize(req, "provider:write");
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) throw badRequest("Invalid takedown id");
  const record = await deps.store.get(id);
  if (!record) throw notFound(`Media takedown ${id} not found`);
  if (record.revoked) return json({ takedown: record, ok: true, message: "Already revoked" });

  // Lifts this takedown's hold only: other takedowns of the same bytes stay in force.
  if (record.effects.pipelineBlocked) await callPipeline(deps, "unblock", { ...pipelineTarget(record.target), reason: `media-takedown:${record.id}` });
  if (record.effects.pdsBlobTakendown && record.target.atDid && record.target.atCid && deps.setLocalBlobTakedown) {
    await deps.setLocalBlobTakedown(record.target.atDid, record.target.atCid, null);
  }
  const revoked: MediaTakedownRecord = { ...record, revoked: true, revokedAt: deps.now(), revokedBy: deps.actorFromRequest(req) };
  await deps.store.put(revoked);
  return json({ takedown: revoked, ok: true });
}

export async function handleListMediaTakedowns(req: Request, deps: MediaTakedownDeps): Promise<Response> {
  assertAdminBearer(req.headers, deps.adminToken);
  deps.authorize(req, "provider:read");
  const limitParam = Number(new URL(req.url).searchParams.get("limit") ?? 50);
  const limit = Number.isInteger(limitParam) ? Math.max(1, Math.min(200, limitParam)) : 50;
  return json({ takedowns: await deps.store.list(limit) });
}

export class InMemoryMediaTakedownStore implements MediaTakedownStore {
  private readonly records = new Map<string, MediaTakedownRecord>();
  async put(record: MediaTakedownRecord): Promise<void> {
    this.records.set(record.id, structuredClone(record));
  }
  async get(id: string): Promise<MediaTakedownRecord | null> {
    const record = this.records.get(id);
    return record ? structuredClone(record) : null;
  }
  async list(limit: number): Promise<MediaTakedownRecord[]> {
    return [...this.records.values()].sort((a, b) => (a.id < b.id ? 1 : -1)).slice(0, limit).map((record) => structuredClone(record));
  }
}

type RedisLike = {
  set(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  zadd(key: string, score: number, member: string): Promise<unknown>;
  zrevrange(key: string, start: number, stop: number): Promise<string[]>;
};

export class RedisMediaTakedownStore implements MediaTakedownStore {
  constructor(private readonly redis: RedisLike, private readonly prefix = "moderation:media-takedown") {}
  async put(record: MediaTakedownRecord): Promise<void> {
    await this.redis.set(`${this.prefix}:${record.id}`, JSON.stringify(record));
    await this.redis.zadd(`${this.prefix}:index`, Date.parse(record.appliedAt) || Date.now(), record.id);
  }
  async get(id: string): Promise<MediaTakedownRecord | null> {
    const raw = await this.redis.get(`${this.prefix}:${id}`);
    return raw ? (JSON.parse(raw) as MediaTakedownRecord) : null;
  }
  async list(limit: number): Promise<MediaTakedownRecord[]> {
    const ids = await this.redis.zrevrange(`${this.prefix}:index`, 0, limit - 1);
    const records = await Promise.all(ids.map((id) => this.get(id)));
    return records.filter((record): record is MediaTakedownRecord => record !== null);
  }
}
