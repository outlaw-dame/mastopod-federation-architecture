/**
 * Removes a deleted account's blobs.
 *
 * When a Pod deletes its account, the Pod's repository service deletes the ATProto repository and sequences
 * `#account {active: false, status: "deleted"}` (activity-pods `outbox-drainer.mts`). The repository's records are
 * gone at that point, but the blob lifecycle still lists the account's blobs as linked, so their bytes would stay in
 * the media bucket for good. This loop reads the sequencer's frames, and for every such event drops the account's
 * blob references (AtBlobLifecycle.dropAccount), which deletes the bytes nothing else uses.
 *
 * It follows the reference PDS (atproto #6173: account deletion is durable, and a sweep removes the account's blobs,
 * retrying until it succeeds):
 *   - Its place in the sequencer is kept in Redis, so a deletion sequenced while the sidecar restarts is still seen.
 *     A first run starts from the oldest retained frame (ATPROTO_SEQUENCER_RETENTION_HOURS, 72 by default).
 *   - Dropping an account is idempotent, so re-reading frames after a crash, or from the start after a sequencer
 *     reset, only repeats work that is already done. The place moves past a deletion only once its drop succeeded.
 *   - One replica at a time runs it, under a Redis lease.
 *
 * AT_BLOB_ACCOUNT_DELETION_SWEEP=false turns it off.
 */

import { randomUUID } from 'node:crypto';
import { DefaultAtFirehoseDecoder, type AtFirehoseDecoder } from '../ingress/AtFirehoseDecoder.js';
import {
  abortableSleep,
  FutureCursorError,
  SEQUENCER_MAX_LIMIT,
  SEQUENCER_MAX_WAIT_MS,
  type SequencerEventSource,
} from '../firehose/PodSequencerClient.js';

export interface AccountDeletionBlobDropper {
  dropAccount(did: string): Promise<void>;
}

/** Where the sweep keeps its place and its lease. */
export interface AccountDeletionSweepState {
  getCursor(): Promise<number | null>;
  setCursor(seq: number): Promise<void>;
  /** Take the lease, or renew it when this owner holds it. Answers whether this owner holds it now. */
  holdLease(owner: string, ttlMs: number): Promise<boolean>;
  releaseLease(owner: string): Promise<void>;
}

export interface AccountDeletionSweepLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface AccountDeletionBlobSweeperOptions {
  source: SequencerEventSource;
  lifecycle: AccountDeletionBlobDropper;
  state: AccountDeletionSweepState;
  logger?: AccountDeletionSweepLogger;
  decoder?: AtFirehoseDecoder;
  /** Long-poll wait (ms). Default the sequencer's maximum, 25 s. */
  waitMs?: number;
  /** Frames per request. Default 1000. */
  limit?: number;
  /** Lease length (ms); renewed before every request. Default 90 s. */
  leaseTtlMs?: number;
  /** How long a replica without the lease waits before trying again (ms). Default 30 s. */
  standbyMs?: number;
  /** Pause after an empty answer that came back without waiting (ms). Default 5 s. */
  idleMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const NOOP_LOGGER: AccountDeletionSweepLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** A frame's `#account` body says the account was deleted. */
export function isAccountDeletedBody(body: unknown): body is { did: string } {
  if (!body || typeof body !== 'object') return false;
  const record = body as Record<string, unknown>;
  return (
    record['active'] === false &&
    record['status'] === 'deleted' &&
    typeof record['did'] === 'string' &&
    record['did'].startsWith('did:')
  );
}

export class AccountDeletionBlobSweeper {
  private readonly logger: AccountDeletionSweepLogger;
  private readonly decoder: AtFirehoseDecoder;
  private readonly waitMs: number;
  private readonly limit: number;
  private readonly leaseTtlMs: number;
  private readonly standbyMs: number;
  private readonly idleMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly owner = randomUUID();
  private controller: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private failures = 0;
  private dropped = 0;

  public constructor(private readonly options: AccountDeletionBlobSweeperOptions) {
    this.logger = options.logger ?? NOOP_LOGGER;
    this.decoder = options.decoder ?? new DefaultAtFirehoseDecoder();
    this.waitMs = clampInt(options.waitMs ?? SEQUENCER_MAX_WAIT_MS, 0, SEQUENCER_MAX_WAIT_MS);
    this.limit = clampInt(options.limit ?? SEQUENCER_MAX_LIMIT, 1, SEQUENCER_MAX_LIMIT);
    this.leaseTtlMs = Math.max(this.waitMs + 30_000, options.leaseTtlMs ?? 90_000);
    this.standbyMs = options.standbyMs ?? 30_000;
    this.idleMs = options.idleMs ?? 5_000;
    this.backoffBaseMs = options.backoffBaseMs ?? 1_000;
    this.backoffMaxMs = options.backoffMaxMs ?? 60_000;
    this.sleep = options.sleep ?? abortableSleep;
  }

  /** Accounts whose blobs this process dropped since it started. */
  public get droppedAccounts(): number {
    return this.dropped;
  }

  public start(): void {
    if (this.loop) return;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.loop = this.run(signal).catch((error: unknown) => {
      this.logger.error('Deleted-account blob sweep stopped unexpectedly', { error: errorMessage(error) });
    });
  }

  public async stop(): Promise<void> {
    this.controller?.abort();
    const loop = this.loop;
    this.loop = null;
    this.controller = null;
    await loop;
    await this.options.state.releaseLease(this.owner).catch(() => undefined);
  }

  /** One pass: read what the sequencer has after the kept place, without waiting. For tests and manual runs. */
  public async runOnce(signal: AbortSignal = new AbortController().signal): Promise<void> {
    await this.pollOnce(signal, 0);
  }

  private async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        if (!(await this.options.state.holdLease(this.owner, this.leaseTtlMs))) {
          await this.sleep(this.standbyMs, signal).catch(() => undefined);
          continue;
        }
        const startedAt = Date.now();
        const frames = await this.pollOnce(signal, this.waitMs);
        // An empty answer that came back at once (no long-poll): pause, so the loop never spins.
        if (frames === 0 && Date.now() - startedAt < this.idleMs) {
          await this.sleep(this.idleMs, signal).catch(() => undefined);
        }
        if (this.failures > 0) {
          this.logger.info('Deleted-account blob sweep recovered', { afterFailures: this.failures });
        }
        this.failures = 0;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof FutureCursorError) {
          // The sequencer was reset or restored from an older copy: our place means nothing there now. Read it again
          // from its oldest frame; dropping an account twice changes nothing.
          this.logger.warn('ATProto sequencer is behind the deleted-account sweep; reading it again from its oldest');
          await this.options.state.setCursor(0).catch(() => undefined);
          await this.backoff(signal);
          continue;
        }
        this.failures += 1;
        if (this.failures === 1 || this.failures % 10 === 0) {
          this.logger.warn('Deleted-account blob sweep failed; retrying', {
            failures: this.failures,
            error: errorMessage(error),
          });
        }
        await this.backoff(signal);
      }
    }
  }

  /** Reads one page; answers how many frames it held. */
  private async pollOnce(signal: AbortSignal, waitMs: number): Promise<number> {
    const kept = await this.options.state.getCursor();
    // No place yet: start from the oldest retained frame (cursor 0), so deletions from before the first run count.
    const cursor = kept ?? 0;
    const page = await this.options.source.openEvents({ cursor, limit: this.limit, waitMs, signal });
    try {
      if (kept !== null && kept > 0 && page.outdated) {
        this.logger.warn('Deleted-account blob sweep fell behind the sequencer window; deletions in the gap are missed', {
          position: kept,
          oldest: page.oldest,
        });
      }
      let position = cursor;
      let count = 0;
      for await (const frame of page.frames()) {
        count += 1;
        const did = this.deletedAccount(frame.bytes);
        if (did) {
          // Keep the place before this frame until the drop succeeded, so a failure retries it.
          if (position !== cursor) await this.options.state.setCursor(position);
          await this.options.lifecycle.dropAccount(did);
          this.dropped += 1;
          this.logger.info('Removed the blobs of a deleted account', { did, seq: frame.seq });
        }
        position = frame.seq;
      }
      if (position !== cursor) await this.options.state.setCursor(position);
      return count;
    } finally {
      page.cancel();
    }
  }

  private deletedAccount(bytes: Uint8Array): string | null {
    let header;
    try {
      header = this.decoder.decodeHeader(bytes);
    } catch {
      // The firehose fan-out reports bad frames; this sweep only skips them.
      return null;
    }
    if (header.eventType !== '#account') return null;
    try {
      const decoded = this.decoder.decodeFull(bytes) as { body?: unknown };
      return isAccountDeletedBody(decoded.body) ? decoded.body.did : null;
    } catch {
      return null;
    }
  }

  private async backoff(signal: AbortSignal): Promise<void> {
    const attempt = Math.max(1, this.failures);
    const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(attempt - 1, 16));
    const jittered = Math.round(delay * (0.8 + Math.random() * 0.4));
    await this.sleep(jittered, signal).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Redis state
// ---------------------------------------------------------------------------

export interface AccountDeletionSweepRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

// Take the lease when it is free, or renew it when this owner holds it.
const HOLD_LEASE = `
local current = redis.call('GET', KEYS[1])
if current == false or current == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 1
end
return 0`;

const RELEASE_LEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

export class RedisAccountDeletionSweepState implements AccountDeletionSweepState {
  private readonly cursorKey: string;
  private readonly leaseKey: string;

  /** One place per sequencer shard: a different shard numbers its frames on its own. */
  public constructor(private readonly redis: AccountDeletionSweepRedis, shardId: string) {
    this.cursorKey = `at:blob:account-deletion-sweep:${shardId}:cursor`;
    this.leaseKey = `at:blob:account-deletion-sweep:${shardId}:lease`;
  }

  public async getCursor(): Promise<number | null> {
    const raw = await this.redis.get(this.cursorKey);
    if (raw === null || !/^\d{1,16}$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : null;
  }

  public async setCursor(seq: number): Promise<void> {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError('cursor must be a non-negative integer');
    await this.redis.set(this.cursorKey, String(seq));
  }

  public async holdLease(owner: string, ttlMs: number): Promise<boolean> {
    return Number(await this.redis.eval(HOLD_LEASE, 1, this.leaseKey, owner, Math.max(1_000, Math.trunc(ttlMs)))) === 1;
  }

  public async releaseLease(owner: string): Promise<void> {
    await this.redis.eval(RELEASE_LEASE, 1, this.leaseKey, owner);
  }
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
