/**
 * Permissioned spaces, authority side: telling the services that sync a space (registered through
 * com.atproto.space.authorizeSpaceSync) what changed, as the reference PDS does (pds/src/api/com/atproto/space/util.ts
 * forwardSpaceUpdate, pds/src/space-notifications.ts notifySyncers):
 *
 *  - Each change to the writer set (a member's newer repo state, a removal) goes to every active registration with
 *    com.atproto.space.notifySpaceUpdate, best effort, at most 50 at once: a syncer that misses one sees the gap in
 *    prevSpaceRev and catches up with listWriters.
 *  - A registration that lapsed since the last change is sent `registrationExpired` instead, once. That notice, and
 *    `spaceDeleted` when the space is deleted, are delivered reliably: a failure that may clear up is kept in Redis and
 *    retried after one minute, ten minutes, an hour, six hours and then every twelve hours, until a retry fails after
 *    72 hours, as the reference PDS's SYNCER_NOTICE_RETRY_WINDOW. A deletion notice replaces whatever is
 *    pending for that syncer; an expiry notice never replaces one.
 *  - Nothing is sent while the authority is taken down or deactivated: its spaces are suspended.
 *  - The endpoint is the syncer's choice, so it is fetched only at a public HTTPS address, never by redirect.
 */

import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { fetch as undiciFetch } from 'undici';
import { parsePublicHttpUrl, publicDispatcher } from '../../utils/safeHttp.js';
import { nextSyncerRetryAt } from './SpaceRepoNotifier.js';

const PENDING_KEY = 'at:space:syncer:pending';
const LEASE_KEY = 'at:space:syncer:lease';
/** How long a deletion or expiry notice is retried: a syncer offline for days still learns a space was deleted. */
export const SYNCER_NOTICE_RETRY_WINDOW_MS = 72 * 60 * 60_000;
const LEASE_MS = 30_000;
const RETRY_INTERVAL_MS = 10_000;
const RETRY_BATCH = 50;
const REQUEST_TIMEOUT_MS = 10_000;
export const SYNCER_NOTIFY_CONCURRENCY = 50;

/** A sequenced change to a space's writer set, as the Pod records it (data base64). */
export interface WriterSetUpdate {
  repo: string;
  spaceRev: string;
  prevSpaceRev?: string;
  repoRev?: string;
  data?: string;
  removed?: true;
}

export type SyncerNotice = { kind: 'registrationExpired'; spaceRev: string } | { kind: 'spaceDeleted' };

export interface SyncerRegistration {
  endpoint: string;
  token: string;
}

interface PendingNotice extends SyncerRegistration {
  space: string;
  notice: SyncerNotice;
  attempts: number;
  retryAt: number;
  expiresAt: number;
}

export interface SpaceSyncersOptions {
  redis: Pick<Redis, 'hdel' | 'hgetall' | 'hget' | 'hset' | 'set' | 'eval'>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

class DeliveryError extends Error {
  public constructor(
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
  }
}

const RENEW_LEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return 0
`;

/** The update as com.atproto.space.notifySpaceUpdate carries it. */
export function updateJson(update: WriterSetUpdate): Record<string, unknown> {
  const prev = update.prevSpaceRev ? { prevSpaceRev: update.prevSpaceRev } : {};
  if (update.removed) {
    return { $type: 'com.atproto.space.defs#repoRemoved', repo: update.repo, spaceRev: update.spaceRev, ...prev };
  }
  return {
    $type: 'com.atproto.space.defs#repoWrite',
    repo: update.repo,
    repoRev: update.repoRev,
    data: { $bytes: update.data },
    spaceRev: update.spaceRev,
    ...prev,
  };
}

function noticeJson(notice: SyncerNotice): Record<string, unknown> {
  return notice.kind === 'spaceDeleted'
    ? { $type: 'com.atproto.space.notifySpaceUpdate#spaceDeleted' }
    : { $type: 'com.atproto.space.notifySpaceUpdate#registrationExpired', spaceRev: notice.spaceRev };
}

export class SpaceSyncers {
  private readonly owner = randomUUID();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;

  public constructor(private readonly options: SpaceSyncersOptions) {
    this.fetchImpl = options.fetchImpl ?? (undiciFetch as unknown as typeof fetch);
    this.now = options.now ?? Date.now;
  }

  public start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.retryPending(), RETRY_INTERVAL_MS);
    this.timer.unref?.();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }

  /** Deliver a writer-set update to the active registrations (best effort), then the lapsed ones' expiry notices. */
  public async forward(
    space: string,
    update: WriterSetUpdate,
    targets: { active: SyncerRegistration[]; lapsed: SyncerRegistration[] },
  ): Promise<void> {
    const body = (token: string) => ({ space, token, update: updateJson(update) });
    await inBatches(targets.active, SYNCER_NOTIFY_CONCURRENCY, async (registration) => {
      try {
        await this.post(registration.endpoint, body(registration.token));
      } catch (error) {
        this.options.logger?.warn('Space update notice failed', {
          space,
          endpoint: registration.endpoint,
          reason: (error as Error).message,
        });
      }
    });
    if (targets.lapsed.length > 0) {
      await this.notifySyncers(space, targets.lapsed, { kind: 'registrationExpired', spaceRev: update.spaceRev });
    }
  }

  /** A notice delivered reliably: kept for retry when a failure may clear up. Never throws. */
  public async notifySyncers(space: string, registrations: SyncerRegistration[], notice: SyncerNotice): Promise<void> {
    await inBatches(registrations, SYNCER_NOTIFY_CONCURRENCY, async (registration) => {
      try {
        await this.post(registration.endpoint, { space, token: registration.token, update: noticeJson(notice) });
      } catch (error) {
        if (error instanceof DeliveryError && !error.retryable) {
          this.options.logger?.warn('Space syncer notice will not be retried', {
            space,
            endpoint: registration.endpoint,
            reason: error.message,
          });
          return;
        }
        await this.queue({ space, ...registration }, notice).catch((storeError: unknown) =>
          this.options.logger?.warn('Space syncer notice could not be kept for retry', {
            space,
            reason: (storeError as Error).message,
          }),
        );
      }
    });
  }

  private async queue(recipient: SyncerRegistration & { space: string }, notice: SyncerNotice): Promise<void> {
    const field = `${recipient.space} ${recipient.endpoint} ${recipient.token}`;
    const existing = await this.options.redis.hget(PENDING_KEY, field);
    // An expiry notice never replaces a pending notice, so a deletion notice is never lost.
    if (existing && notice.kind === 'registrationExpired') return;
    const now = this.now();
    const entry: PendingNotice = { ...recipient, notice, attempts: 1, retryAt: nextSyncerRetryAt(1, now), expiresAt: now + SYNCER_NOTICE_RETRY_WINDOW_MS };
    await this.options.redis.hset(PENDING_KEY, field, JSON.stringify(entry));
  }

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
      let sent = 0;
      for (const [field, raw] of Object.entries(all ?? {})) {
        if (this.stopped || sent >= RETRY_BATCH) break;
        let entry: PendingNotice;
        try {
          entry = JSON.parse(raw) as PendingNotice;
        } catch {
          await redis.hdel(PENDING_KEY, field);
          continue;
        }
        if (entry.retryAt > this.now()) continue;
        sent += 1;
        try {
          await this.post(entry.endpoint, { space: entry.space, token: entry.token, update: noticeJson(entry.notice) });
          await redis.hdel(PENDING_KEY, field);
        } catch (error) {
          const retryable = !(error instanceof DeliveryError) || error.retryable;
          if (!retryable || this.now() >= entry.expiresAt) {
            await redis.hdel(PENDING_KEY, field);
            continue;
          }
          const next = { ...entry, attempts: entry.attempts + 1, retryAt: nextSyncerRetryAt(entry.attempts + 1, this.now()) };
          await redis.hset(PENDING_KEY, field, JSON.stringify(next));
        }
      }
    } catch (error) {
      this.options.logger?.warn('Space syncer notice retry pass failed', { reason: (error as Error).message });
    }
  }

  /** POST com.atproto.space.notifySpaceUpdate to a syncer's endpoint (a public HTTPS service). */
  private async post(endpoint: string, body: Record<string, unknown>): Promise<void> {
    await postXrpc(this.fetchImpl, endpoint, 'com.atproto.space.notifySpaceUpdate', body, !!this.options.fetchImpl);
  }
}

/**
 * POST one XRPC procedure to an endpoint someone else chose: a public HTTPS address only, no redirects, ten seconds.
 * Answers the JSON body (or null). Throws a DeliveryError saying whether the failure may clear up.
 */
export async function postXrpc(
  fetchImpl: typeof fetch,
  endpoint: string,
  nsid: string,
  body: Record<string, unknown>,
  injectedFetch: boolean,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const base = parsePublicHttpUrl(endpoint);
  if (!base || base.protocol !== 'https:') throw new DeliveryError('The endpoint is not a public HTTPS address', false);
  const url = new URL(`/xrpc/${nsid}`, base);
  const privateAllowed = process.env['ALLOW_PRIVATE_PREVIEW_FETCHES'] === '1';
  let response: Response;
  try {
    response = (await fetchImpl(url.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(privateAllowed || injectedFetch ? {} : { dispatcher: publicDispatcher() }),
    } as RequestInit)) as Response;
  } catch {
    throw new DeliveryError('The endpoint did not answer', true);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new DeliveryError('The endpoint answered with a redirect', false);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new DeliveryError(`The endpoint answered ${response.status}`, response.status === 429 || response.status >= 500);
  }
  const text = await readCapped(response, 64 * 1024);
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function readCapped(response: Response, max: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new DeliveryError('The endpoint answered too much', false);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function inBatches<T>(items: T[], size: number, run: (item: T) => Promise<void>): Promise<void> {
  for (let index = 0; index < items.length; index += size) {
    await Promise.all(items.slice(index, index + size).map(run));
  }
}

export { DeliveryError };
