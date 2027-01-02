/**
 * Permissioned spaces, member side: after one of our accounts writes to its repo in a space, tell the space host
 * (com.atproto.space.notifyRepoUpdate), as the reference PDS does (pds/src/space-notifications.ts):
 *
 *  - The space host is the space authority's PDS: the `#atproto_pds` service of the authority's DID document
 *    (@atproto/space spaceHostAud). It is reached only at a public HTTPS address, never by redirect.
 *  - The call carries a 60-second service token for `<authority>#atproto_pds` and that one method, signed by the
 *    member's ATProto key in the Pod (the key never leaves it).
 *  - It is sent at once. A failure that may clear up (unreachable host, 5xx, 429) is kept in Redis, one entry per
 *    (repo, space) holding the newest rev only, and retried with doubling delays from one minute up to one hour for
 *    24 hours from the newest rev. One worker at a time, chosen by an expiring lease, sends the retries.
 *  - A space whose authority is hosted here is not notified over the network: the notice is handed to this host's
 *    own space authority (deliverLocal), with the same authorization a remote notice gets.
 */

import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { fetch as undiciFetch } from 'undici';
import { parsePublicHttpUrl, publicDispatcher } from '../../utils/safeHttp.js';

export const SPACE_NOTIFY_LXM = 'com.atproto.space.notifyRepoUpdate';

const PENDING_KEY = 'at:space:notify:pending';
const LEASE_KEY = 'at:space:notify:lease';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LEASE_MS = 30_000;
const RETRY_INTERVAL_MS = 10_000;
const RETRY_BATCH = 50;
const REQUEST_TIMEOUT_MS = 10_000;
const SPACE_RE = /^at:space\/(did:[a-z]+:[a-zA-Z0-9._:%-]{1,2000})\/[^/]+\/[^/]+$/;

export interface SpaceRepoUpdate {
  space: string;
  repo: string;
  repoRev: string;
  /** The state digest, base64. */
  data: string;
}

interface PendingEntry extends SpaceRepoUpdate {
  canonicalAccountId: string;
  attempts: number;
  retryAt: number;
  expiresAt: number;
}

export interface SpaceRepoNotifierOptions {
  redis: Pick<Redis, 'hdel' | 'hgetall' | 'set' | 'eval'>;
  /** The PDS endpoint of a DID (its #atproto_pds service), or null. */
  resolvePdsEndpoint(did: string): Promise<string | null>;
  /** Whether this host is the PDS of the DID (a space authority hosted here). */
  isLocalAccount(did: string): Promise<boolean>;
  signServiceAuth(req: { canonicalAccountId: string; did: string; aud: string; lxm: string }): Promise<{ token: string }>;
  /**
   * Where the writing account stands: a retry is held while it is taken down or deactivated, and dropped once it is
   * gone, as the reference PDS does. Omitted: every retry is sent.
   */
  accountStatus?(did: string): Promise<'active' | 'held' | 'gone'>;
  /** A notice for a space whose authority is hosted here; a 4xx-style refusal is final, anything else is retried. */
  deliverLocal?(update: SpaceRepoUpdate): Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: {
    info?(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

class NotifyError extends Error {
  public constructor(
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'NotifyError';
  }
}

function retryAfter(delay: number, now: number): number {
  // Jitter of 50 to 100 per cent, as the reference PDS.
  return now + Math.floor(delay * (0.5 + Math.random() / 2));
}

export function nextRetryAt(attempts: number, now: number): number {
  return retryAfter(Math.min(MINUTE * 2 ** Math.min(Math.max(attempts, 1) - 1, 6), HOUR), now);
}

/** A syncer's deletion or expiry notice: one minute, ten minutes, an hour, six hours, then every twelve hours. */
const SYNCER_NOTICE_RETRY_DELAYS = [MINUTE, 10 * MINUTE, HOUR, 6 * HOUR, 12 * HOUR];

/** As the reference PDS's nextSyncerRetryAt (pds/src/space-notifications.ts), with the same jitter. */
export function nextSyncerRetryAt(attempts: number, now: number): number {
  const index = Math.min(Math.max(attempts, 1), SYNCER_NOTICE_RETRY_DELAYS.length) - 1;
  return retryAfter(SYNCER_NOTICE_RETRY_DELAYS[index] as number, now);
}

// Keep the newest rev only: replace a stored entry only with a later rev (TIDs sort as strings).
const UPSERT_NEWER = `
local current = redis.call('HGET', KEYS[1], ARGV[1])
if current then
  local ok, decoded = pcall(cjson.decode, current)
  if ok and decoded['repoRev'] and decoded['repoRev'] >= ARGV[3] then return 0 end
end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
return 1
`;
// Remove an entry only while it still holds the rev that was delivered.
const DELETE_IF_REV = `
local current = redis.call('HGET', KEYS[1], ARGV[1])
if not current then return 0 end
local ok, decoded = pcall(cjson.decode, current)
if ok and decoded['repoRev'] and decoded['repoRev'] > ARGV[2] then return 0 end
redis.call('HDEL', KEYS[1], ARGV[1])
return 1
`;
// Write a new retry schedule only while the entry still holds the same rev.
const RESCHEDULE_IF_REV = `
local current = redis.call('HGET', KEYS[1], ARGV[1])
if not current then return 0 end
local ok, decoded = pcall(cjson.decode, current)
if not ok or decoded['repoRev'] ~= ARGV[3] then return 0 end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
return 1
`;
const RENEW_LEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return 0
`;

export class SpaceRepoNotifier {
  private readonly owner = randomUUID();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;

  public constructor(private readonly options: SpaceRepoNotifierOptions) {
    this.fetchImpl = options.fetchImpl ?? (undiciFetch as unknown as typeof fetch);
    this.now = options.now ?? Date.now;
  }

  public start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.retryPending(), RETRY_INTERVAL_MS);
    this.timer.unref?.();
    void this.retryPending();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }

  /** Send the update now; keep it for retry when the failure may clear up. Never throws. */
  public async notify(update: SpaceRepoUpdate, canonicalAccountId: string): Promise<'sent' | 'local' | 'queued' | 'dropped'> {
    const field = fieldOf(update);
    try {
      const outcome = await this.deliver(update, canonicalAccountId);
      await this.clear(field, update.repoRev);
      return outcome;
    } catch (error) {
      const retryable = !(error instanceof NotifyError) || error.retryable;
      if (!retryable) {
        await this.clear(field, update.repoRev);
        this.options.logger?.warn('Space notification will not be retried', {
          space: update.space,
          repo: update.repo,
          reason: (error as Error).message,
        });
        return 'dropped';
      }
      const now = this.now();
      const entry: PendingEntry = {
        ...update,
        canonicalAccountId,
        attempts: 1,
        retryAt: nextRetryAt(1, now),
        expiresAt: now + DAY,
      };
      await this.options.redis
        .eval(UPSERT_NEWER, 1, PENDING_KEY, field, JSON.stringify(entry), update.repoRev)
        .catch((storeError: unknown) =>
          this.options.logger?.warn('Space notification could not be kept for retry', {
            space: update.space,
            repo: update.repo,
            reason: (storeError as Error).message,
          }),
        );
      return 'queued';
    }
  }

  /** One pass over the kept notifications whose time has come, under the lease. */
  public async retryPending(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.retryPass().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async retryPass(): Promise<void> {
    const redis = this.options.redis;
    try {
      const held =
        (await redis.set(LEASE_KEY, this.owner, 'PX', LEASE_MS, 'NX')) === 'OK' ||
        Number(await redis.eval(RENEW_LEASE, 1, LEASE_KEY, this.owner, String(LEASE_MS))) === 1;
      if (!held) return;
      const all = await redis.hgetall(PENDING_KEY);
      const now = this.now();
      let sent = 0;
      for (const [field, raw] of Object.entries(all ?? {})) {
        if (this.stopped || sent >= RETRY_BATCH) break;
        let entry: PendingEntry;
        try {
          entry = JSON.parse(raw) as PendingEntry;
        } catch {
          await redis.hdel(PENDING_KEY, field);
          continue;
        }
        if (entry.retryAt > now) continue;
        const status = this.options.accountStatus ? await this.options.accountStatus(entry.repo).catch(() => 'active' as const) : 'active';
        if (status === 'gone') {
          await this.clear(field, entry.repoRev);
          continue;
        }
        if (status === 'held') {
          // Kept, not sent, until the account is back or the notice expires.
          if (this.now() >= entry.expiresAt) {
            await this.clear(field, entry.repoRev);
            continue;
          }
          const held: PendingEntry = { ...entry, retryAt: nextRetryAt(entry.attempts + 1, this.now()) };
          await redis.eval(RESCHEDULE_IF_REV, 1, PENDING_KEY, field, JSON.stringify(held), entry.repoRev).catch(() => undefined);
          continue;
        }
        sent += 1;
        try {
          await this.deliver(entry, entry.canonicalAccountId);
          await this.clear(field, entry.repoRev);
        } catch (error) {
          const retryable = !(error instanceof NotifyError) || error.retryable;
          if (!retryable || this.now() >= entry.expiresAt) {
            await this.clear(field, entry.repoRev);
            this.options.logger?.warn('Space notification given up', {
              space: entry.space,
              repo: entry.repo,
              attempts: entry.attempts,
              reason: (error as Error).message,
            });
            continue;
          }
          const next: PendingEntry = {
            ...entry,
            attempts: entry.attempts + 1,
            retryAt: nextRetryAt(entry.attempts + 1, this.now()),
          };
          // Only while no newer rev has replaced it meanwhile.
          await redis.eval(RESCHEDULE_IF_REV, 1, PENDING_KEY, field, JSON.stringify(next), entry.repoRev).catch(() => undefined);
        }
      }
    } catch (error) {
      this.options.logger?.warn('Space notification retry pass failed', { reason: (error as Error).message });
    }
  }

  private async clear(field: string, repoRev: string): Promise<void> {
    await this.options.redis.eval(DELETE_IF_REV, 1, PENDING_KEY, field, repoRev).catch(() => undefined);
  }

  private async deliver(update: SpaceRepoUpdate, canonicalAccountId: string): Promise<'sent' | 'local'> {
    const match = SPACE_RE.exec(update.space);
    if (!match) throw new NotifyError('Not a space reference', false);
    const authority = match[1] as string;
    if (await this.options.isLocalAccount(authority)) {
      if (this.options.deliverLocal) {
        try {
          await this.options.deliverLocal(update);
        } catch (error) {
          const status = (error as { status?: unknown }).status;
          const final = typeof status === 'number' && status >= 400 && status < 500 && status !== 429;
          throw new NotifyError(`The space authority here refused the notice: ${(error as Error).message}`, !final);
        }
      }
      return 'local';
    }
    const endpoint = await this.options.resolvePdsEndpoint(authority);
    if (!endpoint) throw new NotifyError('Could not resolve the space host', true);
    const base = parsePublicHttpUrl(endpoint);
    if (!base || base.protocol !== 'https:') throw new NotifyError('The space host is not a public HTTPS address', false);
    const url = new URL('/xrpc/com.atproto.space.notifyRepoUpdate', base);
    const aud = `${authority}#atproto_pds`;
    const { token } = await this.options.signServiceAuth({
      canonicalAccountId,
      did: update.repo,
      aud,
      lxm: SPACE_NOTIFY_LXM,
    });
    const privateAllowed = process.env['ALLOW_PRIVATE_PREVIEW_FETCHES'] === '1';
    let response: Response;
    try {
      response = (await this.fetchImpl(url.toString(), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          space: update.space,
          repo: update.repo,
          repoRev: update.repoRev,
          data: { $bytes: update.data },
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...(privateAllowed || this.options.fetchImpl ? {} : { dispatcher: publicDispatcher() }),
      } as RequestInit)) as Response;
    } catch {
      throw new NotifyError('The space host did not answer', true);
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return 'sent';
    if (response.status >= 300 && response.status < 400) throw new NotifyError('The space host answered with a redirect', false);
    const retryable = response.status === 429 || response.status >= 500;
    throw new NotifyError(`The space host answered ${response.status}`, retryable);
  }
}

function fieldOf(update: Pick<SpaceRepoUpdate, 'repo' | 'space'>): string {
  return `${update.repo} ${update.space}`;
}
