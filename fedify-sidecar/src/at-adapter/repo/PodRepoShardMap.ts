/**
 * Which repository shard owns a DID, and the internal HTTP address the sidecar calls it at.
 *
 * Mirrors activity-pods' `lib/atproto-repo/repo-router.mts` (the pod and the sidecar share one map, so the two must
 * agree on every DID):
 *
 *   ATPROTO_REPO_SHARDS = {"<shardId>": {"vshards": "00-7f,90", "url": "http://atproto-repo-0.railway.internal:3100"}}
 *
 * A DID's vshard is the first byte of sha256(did) as two lower-case hex characters. A vshard has at most one owner;
 * one with no owner, or an owner without a `url`, makes that DID's calls fail closed (503).
 *
 * The map is operator configuration, never request input: the DID only picks one of the configured shards. The bearer
 * token goes to every shard address, so an address must be https, or plain http to a private or internal host (no
 * public host gets the token in clear text), and may carry no credentials, query or fragment.
 */

import { createHash } from 'node:crypto';
import { isTrustedInternalHostname } from '../../utils/internalAuthority.js';

export const VSHARD_COUNT = 256;
const SHARD_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface PodRepoShard {
  shardId: string;
  vshards: string[];
  /** The shard's internal HTTP base address, without a trailing slash; null when the map gives none. */
  url: string | null;
}

export interface PodRepoShardMap {
  shards: PodRepoShard[];
  ownerOf(vshard: string): PodRepoShard | null;
}

/** First byte of sha256(did), as two lower-case hex characters. */
export function vshardOf(did: string): string {
  return createHash('sha256').update(did, 'utf8').digest('hex').slice(0, 2);
}

function hexByte(value: number): string {
  return value.toString(16).padStart(2, '0');
}

function parseRanges(spec: unknown, shardId: string): string[] {
  if (typeof spec !== 'string' || !spec.trim()) {
    throw new Error(`ATPROTO_REPO_SHARDS: shard ${shardId} needs a "vshards" string such as "00-ff"`);
  }
  const out = new Set<string>();
  for (const part of spec.split(',')) {
    const match = /^\s*([0-9a-f]{2})(?:-([0-9a-f]{2}))?\s*$/.exec(part);
    if (!match) throw new Error(`ATPROTO_REPO_SHARDS: shard ${shardId} has an invalid vshard range "${part}"`);
    const from = Number.parseInt(match[1]!, 16);
    const to = match[2] === undefined ? from : Number.parseInt(match[2], 16);
    if (to < from) throw new Error(`ATPROTO_REPO_SHARDS: shard ${shardId} has a reversed range "${part}"`);
    for (let value = from; value <= to; value += 1) out.add(hexByte(value));
  }
  return [...out].sort();
}

/** True for an address the bearer token may be sent to (see the module comment). */
export function isAllowedShardUrl(url: URL): boolean {
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  // Railway's private network (`*.railway.internal`) and other `.internal` / `.local` names never resolve publicly.
  return isTrustedInternalHostname(host) || host.endsWith('.internal') || host.endsWith('.local');
}

function parseUrl(value: unknown, shardId: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new Error(`ATPROTO_REPO_SHARDS: shard ${shardId} url must be a string`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`ATPROTO_REPO_SHARDS: shard ${shardId} url is not a URL`);
  }
  if (!isAllowedShardUrl(parsed)) {
    throw new Error(
      `ATPROTO_REPO_SHARDS: shard ${shardId} url must be https, or http to a private host, with no credentials or query`
    );
  }
  // Rebuilt from the parsed parts: a bare trailing `?` or `#` passes the check above but would break the paths built
  // on this base.
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/** Parse ATPROTO_REPO_SHARDS. Unset means one shard "0" owning every vshard, with no address. Throws on bad input. */
export function parsePodRepoShardMap(raw: string | undefined): PodRepoShardMap {
  let config: Record<string, unknown>;
  if (raw === undefined || raw.trim() === '') {
    config = { 0: { vshards: '00-ff' } };
  } else {
    try {
      config = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new Error('ATPROTO_REPO_SHARDS must be a JSON object');
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('ATPROTO_REPO_SHARDS must be a JSON object');
    }
  }
  const owners = new Map<string, PodRepoShard>();
  const shards: PodRepoShard[] = [];
  for (const [shardId, entry] of Object.entries(config)) {
    if (!SHARD_ID_RE.test(shardId)) throw new Error(`ATPROTO_REPO_SHARDS: invalid shard id "${shardId}"`);
    const spec = typeof entry === 'string' ? { vshards: entry } : (entry as { vshards?: unknown; url?: unknown });
    if (!spec || typeof spec !== 'object') throw new Error(`ATPROTO_REPO_SHARDS: shard ${shardId} must be an object`);
    const shard: PodRepoShard = {
      shardId,
      vshards: parseRanges(spec.vshards, shardId),
      url: parseUrl(spec.url, shardId),
    };
    for (const vshard of shard.vshards) {
      const other = owners.get(vshard);
      if (other) {
        throw new Error(`ATPROTO_REPO_SHARDS: vshard ${vshard} is owned by both ${other.shardId} and ${shardId}`);
      }
      owners.set(vshard, shard);
    }
    shards.push(shard);
  }
  if (owners.size > VSHARD_COUNT) throw new Error('ATPROTO_REPO_SHARDS: too many vshards');
  return { shards, ownerOf: (vshard) => owners.get(vshard) ?? null };
}
