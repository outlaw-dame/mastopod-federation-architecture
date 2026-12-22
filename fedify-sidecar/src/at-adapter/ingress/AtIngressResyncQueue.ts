/**
 * Background re-syncs of ATProto repos whose commit chain broke.
 *
 * Verification runs in batches, and a batch ends only with its slowest frame,
 * so a re-sync that waits on one account's PDS must not run inside it. The
 * verifier hands the repo over here instead: a job goes on a due list, and
 * the frame that asked for it, with every later frame of that repo, is parked
 * behind it. AtIngressResyncWorker re-anchors the repo and then replays the
 * parked frames in order, so each repo is still handled strictly in order
 * while the others keep moving.
 *
 * Everything lives in Redis because the frame's Kafka offset is committed as
 * soon as it is parked: a restart must find the frame again. A worker holds a
 * repo under a lease with an owner token; when it dies, the lease runs out
 * and the repo is due again. A frame leaves the list only after it was
 * handled, so a crash repeats a frame but never loses one.
 *
 * A job is either `parking` (frames wait for it) or in `backoff` (its PDS did
 * not answer; frames are handled as they come, and the re-sync is tried again
 * later). Parked frames are limited per repo and in total.
 */
import { randomUUID } from "node:crypto";
import type { AtFirehoseRawEnvelope } from "./AtIngressEvents.js";
import { withRedisFenceDeadline } from "./RedisFenceDeadline.js";

export interface AtResyncRedis {
  eval(script: string, numberOfKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

/**
 * parked: the frame waits for the re-sync and will be replayed.
 * overflow: this repo has too many frames waiting; the frame was not kept.
 */
export type AtResyncParkResult = "not_pending" | "parked" | "overflow";
/**
 * waiting: the last re-sync failed and the next one is scheduled; the frame
 * was not kept. full: no room for another repo; re-sync it in place.
 */
export type AtResyncOpenResult = "parked" | "overflow" | "waiting" | "full";

/** What the verifier needs: hand a repo over, and park frames behind it. */
export interface AtResyncIntake {
  park(did: string, envelope: AtFirehoseRawEnvelope): Promise<AtResyncParkResult>;
  open(did: string, envelope: AtFirehoseRawEnvelope): Promise<AtResyncOpenResult>;
}

export interface AtResyncClaim {
  did: string;
  token: string;
}

export interface AtResyncParkedFrame {
  envelope: AtFirehoseRawEnvelope;
  position: string;
}

export interface AtResyncJob {
  source: string;
  /** Attempts so far, this one included. */
  attempts: number;
  /** Milliseconds since the job was opened, and since frames began waiting. */
  ageMs: number;
  parkedForMs: number;
}

export interface AtResyncQueueLimits {
  /** Frames and bytes one repo may have waiting. */
  maxFramesPerRepo: number;
  maxBytesPerRepo: number;
  /** Bytes all repos together may have waiting. */
  maxTotalBytes: number;
  /** Repos waiting for a re-sync at once. */
  maxRepos: number;
  leaseMs: number;
  /** A new frame that needs a repo in backoff brings its next try forward to this long after the last one. */
  minRetryMs: number;
}

const DEFAULT_LIMITS: AtResyncQueueLimits = {
  maxFramesPerRepo: 500,
  maxBytesPerRepo: 8 * 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
  maxRepos: 20_000,
  leaseMs: 60_000,
  minRetryMs: 65_000,
};

/** Account and identity frames are small and must not be lost, so they get more room. */
const STATUS_FRAME_ROOM = 2;
const REDIS_DEADLINE_MS = 4_000;

// One hash tag: scripts touch several keys, which must share a cluster slot.
const BASE = "at:ingress:resync:v1:{resync}";
const DUE = `${BASE}:due`;
const OWNERS = `${BASE}:owners`;
const TOTAL_BYTES = `${BASE}:bytes`;
const jobKey = (did: string) => `${BASE}:job:${did}`;
const framesKey = (did: string) => `${BASE}:frames:${did}`;

const NOW = [
  "local t = redis.call('TIME')",
  "local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)",
].join("\n");

/** Appends to a parking job, or marks it as having missed a frame. */
const PARK_FRAME = [
  "local function park(jobKey, framesKey, totalKey, frame, maxFrames, maxBytes, maxTotal)",
  "  local size = #frame",
  "  local held = tonumber(redis.call('HGET', jobKey, 'bytes') or '0')",
  "  local total = tonumber(redis.call('GET', totalKey) or '0')",
  "  if redis.call('LLEN', framesKey) >= maxFrames or held + size > maxBytes or total + size > maxTotal then",
  "    redis.call('HSET', jobKey, 'missed', '1')",
  "    return 2",
  "  end",
  "  redis.call('RPUSH', framesKey, frame)",
  "  redis.call('HINCRBY', jobKey, 'bytes', size)",
  "  redis.call('INCRBY', totalKey, size)",
  "  return 1",
  "end",
].join("\n");

// KEYS: job frames total due owners. ARGV: did frame maxFrames maxBytes maxTotal urgent
const PARK = [
  PARK_FRAME,
  "if redis.call('HGET', KEYS[1], 'state') ~= 'parking' then return 0 end",
  "local parked = park(KEYS[1], KEYS[2], KEYS[3], ARGV[2], tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]))",
  // An account or identity change must not wait out a retry pause.
  "if ARGV[6] == '1' then",
  "  redis.call('HSET', KEYS[1], 'urgent', '1')",
  "  if redis.call('HEXISTS', KEYS[5], ARGV[1]) == 0 then",
  `    ${NOW.replaceAll("\n", "\n    ")}`,
  "    redis.call('ZADD', KEYS[4], 'LT', now, ARGV[1])",
  "  end",
  "end",
  "return parked",
].join("\n");

// KEYS: job frames total due owners. ARGV: did frame maxFrames maxBytes maxTotal source maxRepos minRetryMs
const OPEN = [
  PARK_FRAME,
  NOW,
  "local state = redis.call('HGET', KEYS[1], 'state')",
  "if state == 'parking' then",
  "  return park(KEYS[1], KEYS[2], KEYS[3], ARGV[2], tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]))",
  "end",
  "if state then",
  "  if redis.call('HEXISTS', KEYS[5], ARGV[1]) == 0 then",
  "    local last = tonumber(redis.call('HGET', KEYS[1], 'lastAttemptAt') or '0')",
  "    redis.call('ZADD', KEYS[4], 'LT', math.max(now, last + tonumber(ARGV[8])), ARGV[1])",
  "  end",
  "  return 3",
  "end",
  "local total = tonumber(redis.call('GET', KEYS[3]) or '0')",
  "if redis.call('ZCARD', KEYS[4]) >= tonumber(ARGV[7]) or #ARGV[2] > tonumber(ARGV[4]) or total + #ARGV[2] > tonumber(ARGV[5]) then",
  "  return 4",
  "end",
  "redis.call('HSET', KEYS[1], 'state', 'parking', 'source', ARGV[6], 'attempts', '0', 'openedAt', now, 'parkedAt', now, 'bytes', '0')",
  "redis.call('ZADD', KEYS[4], now, ARGV[1])",
  "return park(KEYS[1], KEYS[2], KEYS[3], ARGV[2], tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]))",
].join("\n");

// KEYS: due owners. ARGV: token leaseMs
const CLAIM = [
  NOW,
  "local dids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now, 'LIMIT', 0, 1)",
  "if #dids == 0 then return false end",
  "redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), dids[1])",
  "redis.call('HSET', KEYS[2], dids[1], ARGV[1])",
  "return dids[1]",
].join("\n");

const OWNED = "if redis.call('HGET', KEYS[1], ARGV[1]) ~= ARGV[2] then return -1 end";

// KEYS: owners due job. ARGV: did token
const BEGIN = [
  OWNED,
  NOW,
  "local state = redis.call('HGET', KEYS[3], 'state')",
  "if not state then",
  "  redis.call('ZREM', KEYS[2], ARGV[1])",
  "  redis.call('HDEL', KEYS[1], ARGV[1])",
  "  return -1",
  "end",
  "if state ~= 'parking' then redis.call('HSET', KEYS[3], 'state', 'parking', 'parkedAt', now) end",
  "redis.call('HSET', KEYS[3], 'lastAttemptAt', now)",
  "local attempts = redis.call('HINCRBY', KEYS[3], 'attempts', 1)",
  "local job = redis.call('HMGET', KEYS[3], 'source', 'openedAt', 'parkedAt')",
  "return {job[1] or '', attempts, now - tonumber(job[2] or now), now - tonumber(job[3] or now)}",
].join("\n");

// KEYS: owners due. ARGV: did token leaseMs
const RENEW = [
  OWNED,
  NOW,
  "redis.call('ZADD', KEYS[2], now + tonumber(ARGV[3]), ARGV[1])",
  "return 1",
].join("\n");

// KEYS: owners job. ARGV: did token
const BEGIN_REBUILD = [OWNED, "redis.call('HDEL', KEYS[2], 'missed')", "return 1"].join("\n");

// KEYS: owners frames job. ARGV: did token
const PEEK = [
  OWNED,
  "return {redis.call('LINDEX', KEYS[2], 0) or false, redis.call('HGET', KEYS[3], 'popped') or '0'}",
].join("\n");

// KEYS: owners frames job total. ARGV: did token position
// The client sends a command again when the connection drops before its
// answer, so the position makes sure that one pop never removes two frames.
const POP = [
  OWNED,
  "if (redis.call('HGET', KEYS[3], 'popped') or '0') ~= ARGV[3] then return 1 end",
  "local frame = redis.call('LPOP', KEYS[2])",
  "if frame then",
  "  redis.call('HINCRBY', KEYS[3], 'popped', 1)",
  "  redis.call('HINCRBY', KEYS[3], 'bytes', -#frame)",
  "  redis.call('DECRBY', KEYS[4], #frame)",
  "end",
  "return 1",
].join("\n");

// KEYS: owners due job frames. ARGV: did token
const FINISH = [
  OWNED,
  "if redis.call('LLEN', KEYS[4]) > 0 then return 0 end",
  "if redis.call('HGET', KEYS[3], 'missed') then return 2 end",
  "redis.call('DEL', KEYS[3])",
  "redis.call('ZREM', KEYS[2], ARGV[1])",
  "redis.call('HDEL', KEYS[1], ARGV[1])",
  "return 1",
].join("\n");

// KEYS: owners due job frames. ARGV: did token delayMs drop
const BACK_OFF = [
  OWNED,
  NOW,
  "if redis.call('LLEN', KEYS[4]) > 0 then return 0 end",
  "redis.call('HDEL', KEYS[1], ARGV[1])",
  "if ARGV[4] == '1' then",
  "  redis.call('DEL', KEYS[3])",
  "  redis.call('ZREM', KEYS[2], ARGV[1])",
  "else",
  "  redis.call('HSET', KEYS[3], 'state', 'backoff')",
  "  redis.call('HDEL', KEYS[3], 'urgent', 'missed')",
  "  redis.call('ZADD', KEYS[2], now + tonumber(ARGV[3]), ARGV[1])",
  "end",
  "return 1",
].join("\n");

// KEYS: owners due job. ARGV: did token delayMs interrupted
const RELEASE = [
  OWNED,
  NOW,
  "if ARGV[4] == '1' then",
  "  redis.call('HINCRBY', KEYS[3], 'attempts', -1)",
  "elseif redis.call('HGET', KEYS[3], 'urgent') then",
  "  return 0",
  "end",
  "redis.call('HDEL', KEYS[1], ARGV[1])",
  "redis.call('ZADD', KEYS[2], now + tonumber(ARGV[3]), ARGV[1])",
  "return 1",
].join("\n");

/** This worker no longer holds the repo: another one may be working on it. */
export class AtResyncLeaseLostError extends Error {
  constructor() {
    super("ATProto re-sync lease was lost");
    this.name = "AtResyncLeaseLostError";
  }
}

export class RedisAtIngressResyncQueue implements AtResyncIntake {
  readonly limits: AtResyncQueueLimits;
  private onOpen: (() => void) | null = null;

  constructor(private readonly redis: AtResyncRedis, limits: Partial<AtResyncQueueLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  /** Called when this process opened a job, so its worker need not wait for the next poll. */
  setOnOpen(listener: (() => void) | null): void {
    this.onOpen = listener;
  }

  async park(did: string, envelope: AtFirehoseRawEnvelope): Promise<AtResyncParkResult> {
    const status = envelope.eventType === "#account" || envelope.eventType === "#identity";
    const room = status ? STATUS_FRAME_ROOM : 1;
    const result = await this.run(PARK, [jobKey(did), framesKey(did), TOTAL_BYTES, DUE, OWNERS], [
      did,
      JSON.stringify(envelope),
      this.limits.maxFramesPerRepo * room,
      this.limits.maxBytesPerRepo * room,
      this.limits.maxTotalBytes * room,
      status ? "1" : "0",
    ]);
    if (result === 0) return "not_pending";
    if (status) this.onOpen?.();
    return result === 1 ? "parked" : "overflow";
  }

  async open(did: string, envelope: AtFirehoseRawEnvelope): Promise<AtResyncOpenResult> {
    const result = await this.run(OPEN, [jobKey(did), framesKey(did), TOTAL_BYTES, DUE, OWNERS], [
      did,
      JSON.stringify(envelope),
      this.limits.maxFramesPerRepo,
      this.limits.maxBytesPerRepo,
      this.limits.maxTotalBytes,
      envelope.source,
      this.limits.maxRepos,
      this.limits.minRetryMs,
    ]);
    if (result === 1) {
      this.onOpen?.();
      return "parked";
    }
    return result === 2 ? "overflow" : result === 3 ? "waiting" : "full";
  }

  /** The next repo that is due, or null. The caller holds it until the lease runs out. */
  async claim(): Promise<AtResyncClaim | null> {
    const token = randomUUID();
    const did = await this.run(CLAIM, [DUE, OWNERS], [token, this.limits.leaseMs]);
    return typeof did === "string" ? { did, token } : null;
  }

  /** Starts an attempt: from here on the repo's frames are parked. Null when there is no such job. */
  async begin(claim: AtResyncClaim): Promise<AtResyncJob | null> {
    const result = await this.run(BEGIN, [OWNERS, DUE, jobKey(claim.did)], [claim.did, claim.token]);
    if (!Array.isArray(result)) return null;
    return {
      source: String(result[0]),
      attempts: Number(result[1]),
      ageMs: Number(result[2]),
      parkedForMs: Number(result[3]),
    };
  }

  /** False when the repo is no longer ours. */
  async renew(claim: AtResyncClaim): Promise<boolean> {
    return (await this.run(RENEW, [OWNERS, DUE], [claim.did, claim.token, this.limits.leaseMs])) === 1;
  }

  /** The rebuild that starts now covers every frame that found no room so far. */
  async beginRebuild(claim: AtResyncClaim): Promise<void> {
    await this.owned(BEGIN_REBUILD, [OWNERS, jobKey(claim.did)], claim);
  }

  /** The oldest parked frame, left in place, or null. */
  async peek(claim: AtResyncClaim): Promise<AtResyncParkedFrame | null> {
    const result = await this.owned(PEEK, [OWNERS, framesKey(claim.did), jobKey(claim.did)], claim);
    if (!Array.isArray(result) || typeof result[0] !== "string") return null;
    return { envelope: JSON.parse(result[0]) as AtFirehoseRawEnvelope, position: String(result[1]) };
  }

  /** Removes the frame peek returned, once it was handled. */
  async pop(claim: AtResyncClaim, frame: AtResyncParkedFrame): Promise<void> {
    await this.owned(
      POP, [OWNERS, framesKey(claim.did), jobKey(claim.did), TOTAL_BYTES], claim, frame.position,
    );
  }

  /** Closes the job, unless frames arrived meanwhile or some found no room. */
  async finish(claim: AtResyncClaim): Promise<"done" | "more_frames" | "missed_frames"> {
    const result = await this.owned(FINISH, [OWNERS, DUE, jobKey(claim.did), framesKey(claim.did)], claim);
    return result === 1 ? "done" : result === 2 ? "missed_frames" : "more_frames";
  }

  /** Stops parking and tries again later, or drops the job. False when frames arrived meanwhile. */
  async backOff(claim: AtResyncClaim, delayMs: number, drop: boolean): Promise<boolean> {
    return (await this.owned(
      BACK_OFF, [OWNERS, DUE, jobKey(claim.did), framesKey(claim.did)], claim, Math.round(delayMs), drop ? "1" : "0",
    )) === 1;
  }

  /**
   * Gives the repo back with its frames still parked. An interrupted attempt
   * (shutdown, an outage here) doesn't count. After a failed one this returns
   * false when an account or identity change is waiting: that must not wait on.
   */
  async release(claim: AtResyncClaim, delayMs: number, interrupted: boolean): Promise<boolean> {
    return (await this.owned(
      RELEASE, [OWNERS, DUE, jobKey(claim.did)], claim, Math.round(delayMs), interrupted ? "1" : "0",
    )) === 1;
  }

  async stats(): Promise<{ repos: number; bytes: number }> {
    const result = await this.run(
      "return {redis.call('ZCARD', KEYS[1]), tonumber(redis.call('GET', KEYS[2]) or '0')}", [DUE, TOTAL_BYTES], [],
    );
    return Array.isArray(result) ? { repos: Number(result[0]), bytes: Number(result[1]) } : { repos: 0, bytes: 0 };
  }

  private async owned(
    script: string, keys: string[], claim: AtResyncClaim, ...args: (string | number)[]
  ): Promise<unknown> {
    const result = await this.run(script, keys, [claim.did, claim.token, ...args]);
    if (result === -1) throw new AtResyncLeaseLostError();
    return result;
  }

  /** Bounded: a connected but unresponsive Redis must not hang intake. */
  private run(script: string, keys: string[], args: (string | number)[]): Promise<unknown> {
    return withRedisFenceDeadline(this.redis.eval(script, keys.length, ...keys, ...args), REDIS_DEADLINE_MS);
  }
}
