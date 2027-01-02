import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Remote media cache: media from other servers (ActivityPub instances and
 * other ATProto PDSes) that readers here see.
 *
 * Remote files go through the normal pipeline (SSRF-guarded fetch, size and
 * type caps, sniffed MIME, re-encode with metadata removed, thumbnails) and
 * are stored once per SHA-256 like any other asset. This module keeps the
 * source URL -> asset mapping and when each source was last viewed:
 *
 *   - a view refreshes the clock; a source not viewed for the retention
 *     period (REMOTE_MEDIA_RETENTION_DAYS, 45 by default) is dropped, and
 *     its bytes are deleted unless a local account also holds them;
 *   - when the files together exceed a limit (REMOTE_MEDIA_MAX_BYTES), those
 *     viewed longest ago are dropped sooner than that;
 *   - a dropped source is fetched again the next time someone views it;
 *   - a takedown (by source URL or by content hash) is checked before every
 *     serve, so a cached copy is never served after it is taken down.
 *
 * Mastodon's media cache, Akkoma's media proxy and Bluesky's image service
 * (also run by Blacksky) informed this; see
 * docs/architecture/canonical-media-asset.md.
 */

export interface RemoteCacheEntry {
  sourceUrl: string;
  sha256: string;
  mimeType: string;
  cachedAt: string;
}

/** The node-redis v4 calls this module uses. */
export interface RemoteCacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { NX?: boolean; EX?: number }): Promise<string | null>;
  del(keys: string | string[]): Promise<number>;
  zAdd(key: string, members: Array<{ score: number; value: string }>): Promise<number>;
  zRem(key: string, members: string | string[]): Promise<number>;
  zRangeByScore(key: string, min: number | string, max: number | string, options?: { LIMIT: { offset: number; count: number } }): Promise<string[]>;
  sAdd(key: string, members: string | string[]): Promise<number>;
  sRem(key: string, members: string | string[]): Promise<number>;
  sCard(key: string): Promise<number>;
  sMembers(key: string): Promise<string[]>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number, mode?: 'GT'): Promise<boolean | number>;
  hSetNX(key: string, field: string, value: string): Promise<boolean | number>;
  hGet(key: string, field: string): Promise<string | null | undefined>;
  hDel(key: string, field: string): Promise<number>;
  incrBy(key: string, by: number): Promise<number>;
}

export interface FetchAdmissionLimits {
  perHostPerMinute: number;
  perMinute: number;
}

export type FetchAdmission = 'ok' | 'host-rate' | 'global-rate' | 'recently-failed';

/** Deletes an asset's bytes and record if no local account holds it. Resolves to false when it has to be tried again. */
export type RemoteAssetRemover = (sha256: string) => Promise<boolean | void>;

export interface RemoteMediaCacheOptions {
  /** Whether the provider blocks this server (remote/federationBlocks.ts). */
  rejectsHost?: (hostname: string) => Promise<boolean>;
  retentionDays: number;
  keyPrefix?: string;
  now?: () => number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** A file viewed this recently may still be playing (audio may last four hours): it stays, also over the limit. */
const IN_USE_MS = 6 * 60 * 60 * 1000;
/** A trim goes a little below the limit, so that not every new file causes one. */
const TRIM_TO = 0.9;

export function normalizeRemoteUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('Unsupported media URL scheme');
  if (parsed.username || parsed.password) throw new Error('Userinfo is not permitted in media URLs');
  parsed.hash = '';
  return parsed.toString();
}

export function remoteSourceId(url: string): string {
  return createHash('sha256').update(normalizeRemoteUrl(url)).digest('hex');
}

/**
 * A remote account: an ActivityPub actor URI or an ATProto DID. Media links
 * carry the account that posted the media, so suspending the account can
 * stop all of it at once.
 */
export function normalizeRemoteAccount(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) throw new Error('Invalid account');
  if (/^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(raw)) return raw;
  return normalizeRemoteUrl(raw);
}

/** A holder of pinned media: one of our own posts, by its ActivityPub id or its AT-URI. */
export function holderKeyId(holder: string): string {
  if (typeof holder !== 'string' || holder.length === 0 || holder.length > 2048) throw new Error('Invalid holder');
  const normalized = /^at:\/\/did:[a-z]+:[A-Za-z0-9._:%-]+\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~:-]+$/.test(holder)
    ? holder
    : normalizeRemoteUrl(holder);
  return createHash('sha256').update(normalized).digest('hex');
}

export function remoteAccountId(account: string): string {
  return createHash('sha256').update(normalizeRemoteAccount(account)).digest('hex');
}

function hostOf(value: string): string | null {
  try {
    return new URL(value).hostname || null;
  } catch {
    return null;
  }
}

export class RemoteMediaCache {
  private readonly prefix: string;
  private readonly retentionMs: number;
  private readonly now: () => number;

  constructor(private readonly store: RemoteCacheStore, private readonly options: RemoteMediaCacheOptions) {
    this.prefix = options.keyPrefix ?? 'media:remote';
    this.retentionMs = Math.max(1, options.retentionDays) * DAY_MS;
    this.now = options.now ?? Date.now;
  }

  async lookup(sourceUrl: string): Promise<RemoteCacheEntry | null> {
    const raw = await this.store.get(this.key('src', remoteSourceId(sourceUrl)));
    if (!raw) return null;
    try {
      const entry = JSON.parse(raw) as RemoteCacheEntry;
      return typeof entry.sha256 === 'string' && /^[0-9a-f]{64}$/.test(entry.sha256) ? entry : null;
    } catch {
      return null;
    }
  }

  /**
   * Called when the pipeline has finished a remote file. A file whose URL,
   * content or account was taken down while it was being fetched is dropped
   * instead of cached (the takedown may have landed mid-fetch).
   */
  async record(sourceUrl: string, sha256: string, mimeType: string, remover?: RemoteAssetRemover, size = 0): Promise<void> {
    const id = remoteSourceId(sourceUrl);
    if (await this.isBlocked(sourceUrl, sha256)) {
      await this.store.del(this.key('fetching', id));
      if (remover && (await this.store.sCard(this.key('sources', sha256))) === 0) await this.remove(sha256, remover);
      return;
    }
    const previous = await this.lookup(sourceUrl);
    const entry: RemoteCacheEntry = { sourceUrl: normalizeRemoteUrl(sourceUrl), sha256, mimeType, cachedAt: new Date(this.now()).toISOString() };
    await this.store.set(this.key('src', id), JSON.stringify(entry));
    await this.store.sAdd(this.key('sources', sha256), id);
    await this.countBytes(sha256, size);
    await this.store.zAdd(this.key('viewed'), [{ score: this.now(), value: id }]);
    await this.store.del(this.key('fetching', id));
    // A re-fetch found new bytes at the same address (an avatar replaced in
    // place): the old copy is released, and removed once nothing else holds it.
    if (previous && previous.sha256 !== sha256) {
      await this.store.sRem(this.key('sources', previous.sha256), id);
      if (remover) await this.removeUnlessHeld(previous.sha256, remover);
    }
  }

  /** What the cached files take together, each counted once however many sources share it. */
  async totalBytes(): Promise<number> {
    return Number(await this.store.get(this.key('bytes'))) || 0;
  }

  /** Counts the files cached before sizes were kept. Runs once. */
  async countExisting(sizeOf: (sha256: string) => Promise<number>): Promise<void> {
    if ((await this.store.get(this.key('bytes-counted'))) !== null) return;
    for (const id of await this.store.zRangeByScore(this.key('viewed'), '-inf', '+inf')) {
      const sha256 = await this.hashOf(id);
      // One that can't be read is left out: it must not keep the others from being bounded.
      if (sha256) await this.countBytes(sha256, await sizeOf(sha256).catch(() => 0));
    }
    await this.store.set(this.key('bytes-counted'), '1');
  }

  /**
   * Over `maxBytes`, drops the sources viewed longest ago until the rest fits, whatever their retention. Pinned ones and
   * those viewed in the last six hours stay. Returns how many were dropped.
   */
  async evictOverLimit(maxBytes: number, remover: RemoteAssetRemover, batch = 100): Promise<number> {
    if (maxBytes <= 0 || (await this.totalBytes()) <= maxBytes) return 0;
    const target = Math.floor(maxBytes * TRIM_TO);
    let dropped = 0;
    let kept = 0;
    for (;;) {
      const oldest = await this.store.zRangeByScore(this.key('viewed'), '-inf', this.now() - IN_USE_MS, {
        LIMIT: { offset: kept, count: batch }
      });
      if (oldest.length === 0) return dropped;
      for (const id of oldest) {
        if ((await this.store.sCard(this.key('pinned', id))) > 0) {
          kept += 1;
          continue;
        }
        await this.drop(id, remover);
        dropped += 1;
        if ((await this.totalBytes()) <= target) return dropped;
      }
    }
  }

  private async countBytes(sha256: string, size: number): Promise<void> {
    if (!Number.isSafeInteger(size) || size <= 0) return;
    if (await this.store.hSetNX(this.key('sizes'), sha256, String(size))) await this.store.incrBy(this.key('bytes'), size);
  }

  /** Removes a file, and its size from the total, once no source holds it. */
  private async removeUnlessHeld(sha256: string, remover: RemoteAssetRemover): Promise<void> {
    if ((await this.store.sCard(this.key('sources', sha256))) > 0) return;
    const size = Number(await this.store.hGet(this.key('sizes'), sha256)) || 0;
    if ((await this.store.hDel(this.key('sizes'), sha256)) > 0 && size > 0) await this.store.incrBy(this.key('bytes'), -size);
    await this.remove(sha256, remover);
  }

  /**
   * Nothing points to these bytes any more, so a removal that doesn't go through (an upload of the same bytes holds
   * them, or storage didn't answer) is noted first, or they would stay in storage for good.
   */
  private async remove(sha256: string, remover: RemoteAssetRemover): Promise<void> {
    await this.store.zAdd(this.key('removals'), [{ score: this.now(), value: sha256 }]);
    if ((await remover(sha256)) !== false) await this.store.zRem(this.key('removals'), sha256);
  }

  /** Tries removals again that didn't go through. Returns how many are done. */
  async retryRemovals(remover: RemoteAssetRemover, limit = 100): Promise<number> {
    const due = await this.store.zRangeByScore(this.key('removals'), '-inf', this.now(), { LIMIT: { offset: 0, count: limit } });
    let done = 0;
    for (const sha256 of due) {
      // Someone viewed it since, and it was fetched again.
      if ((await this.store.sCard(this.key('sources', sha256))) > 0) {
        await this.store.zRem(this.key('removals'), sha256);
        continue;
      }
      // One that fails goes to the back, so that it can't hold up the others.
      if ((await remover(sha256).catch(() => false)) === false) {
        await this.store.zAdd(this.key('removals'), [{ score: this.now(), value: sha256 }]);
        continue;
      }
      await this.store.zRem(this.key('removals'), sha256);
      done += 1;
    }
    return done;
  }

  /** How long ago a cached copy was fetched, in ms (Infinity when the date is unreadable). */
  ageMs(entry: RemoteCacheEntry): number {
    const fetchedAt = Date.parse(entry.cachedAt);
    return Number.isFinite(fetchedAt) ? Math.max(0, this.now() - fetchedAt) : Number.POSITIVE_INFINITY;
  }

  /** A view: restarts the retention clock. */
  async touch(sourceUrl: string): Promise<void> {
    await this.store.zAdd(this.key('viewed'), [{ score: this.now(), value: remoteSourceId(sourceUrl) }]);
  }

  /** True at most once per source per `ttlSeconds`: one background re-check of a cached copy. */
  async claimRevalidation(sourceUrl: string, ttlSeconds = 3600): Promise<boolean> {
    const result = await this.store.set(this.key('revalidate', remoteSourceId(sourceUrl)), '1', { NX: true, EX: ttlSeconds });
    return result === 'OK';
  }

  /** True for the first caller only, so one view starts one fetch. */
  async claimFetch(sourceUrl: string, ttlSeconds = 600): Promise<boolean> {
    const result = await this.store.set(this.key('fetching', remoteSourceId(sourceUrl)), '1', { NX: true, EX: ttlSeconds });
    return result === 'OK';
  }

  /** Whether a fetch of it was started and hasn't ended. */
  async isFetching(sourceUrl: string): Promise<boolean> {
    return (await this.store.get(this.key('fetching', remoteSourceId(sourceUrl)))) !== null;
  }

  /** Somebody waits for it: it counts as wanted for at least `seconds` from now. */
  async keepWanted(sourceUrl: string, seconds: number): Promise<void> {
    const key = this.key('wanted', remoteSourceId(sourceUrl));
    if (await this.store.expire(key, seconds, 'GT')) return;
    if ((await this.store.set(key, '1', { NX: true, EX: seconds })) !== null) return;
    // It has a longer time already, or somebody else just made it, perhaps with a shorter one.
    await this.store.expire(key, seconds, 'GT');
  }

  /**
   * Gives up a fetch that nobody waits for any more, so that the next view starts a new one. False when somebody does
   * wait: then the caller goes on with it.
   */
  async giveUpUnwanted(sourceUrl: string): Promise<boolean> {
    if (await this.isWanted(sourceUrl)) return false;
    await this.store.del(this.key('fetching', remoteSourceId(sourceUrl)));
    // Somebody may have come just before the claim went, and so started no fetch of their own.
    return !(await this.isWanted(sourceUrl)) || !(await this.claimFetch(sourceUrl));
  }

  /** What a post of ours holds on to is wanted whether or not anybody is looking. */
  private async isWanted(sourceUrl: string): Promise<boolean> {
    return (await this.store.get(this.key('wanted', remoteSourceId(sourceUrl)))) !== null || (await this.isPinned(sourceUrl));
  }

  /** Keep a remote-source fetch claim through a durable retry cooldown.
   * Existing claims may only be lengthened (Redis/Valkey EXPIRE GT); a
   * concurrently acquired claim is never overwritten. */
  async deferFetch(sourceUrl: string, ttlSeconds: number): Promise<void> {
    const key = this.key('fetching', remoteSourceId(sourceUrl));
    const seconds = Math.max(60, Math.ceil(ttlSeconds));
    if (!await this.store.expire(key, seconds, 'GT')) {
      await this.store.set(key, '1', { NX: true, EX: seconds });
    }
  }

  /**
   * Records the SHA-256 of the bytes as fetched from the source. The cached
   * asset is keyed by the processed copy's hash, but takedowns name the
   * original's hash (or an ATProto blob CID, which is that same hash), so
   * both are checked.
   */
  async noteOrigin(sourceUrl: string, originSha256: string): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(originSha256)) return;
    const id = remoteSourceId(sourceUrl);
    await this.store.set(this.key('origin', id), originSha256);
    await this.store.sAdd(this.key('origin-sources', originSha256), id);
  }

  /**
   * Whether a view may start a fetch now. Views come from the public proxy,
   * so starting fetches is bounded per remote host (we must not hammer
   * another server on anyone's behalf) and overall, and a source that just
   * failed is not fetched again until its failure mark expires.
   */
  async admitFetch(sourceUrl: string, limits: FetchAdmissionLimits): Promise<FetchAdmission> {
    const id = remoteSourceId(sourceUrl);
    if ((await this.store.get(this.key('failed', id))) !== null) return 'recently-failed';
    const minute = Math.floor(this.now() / 60_000);
    const host = new URL(normalizeRemoteUrl(sourceUrl)).host;
    const hostKey = this.key('rate', 'host', createHash('sha256').update(host).digest('hex').slice(0, 32), String(minute));
    const hostCount = await this.store.incr(hostKey);
    if (hostCount === 1) await this.store.expire(hostKey, 120);
    if (hostCount > limits.perHostPerMinute) return 'host-rate';
    const allKey = this.key('rate', 'all', String(minute));
    const allCount = await this.store.incr(allKey);
    if (allCount === 1) await this.store.expire(allKey, 120);
    if (allCount > limits.perMinute) return 'global-rate';
    return 'ok';
  }

  /** A fetch that failed for good (too big, wrong type, refused): don't retry it on every view. */
  async markFailed(sourceUrl: string, seconds: number): Promise<void> {
    const id = remoteSourceId(sourceUrl);
    await this.store.set(this.key('failed', id), '1', { EX: Math.max(60, Math.floor(seconds)) });
    await this.store.del(this.key('fetching', id));
  }

  async recentlyFailed(sourceUrl: string): Promise<boolean> {
    return (await this.store.get(this.key('failed', remoteSourceId(sourceUrl)))) !== null;
  }

  /** Taken down by content hash alone (no source URL known). */
  async isBlockedHash(sha256: string): Promise<boolean> {
    return (await this.store.get(this.key('blocked', 'sha', sha256))) !== null;
  }

  /**
   * Taken down by URL, by content hash (processed or original), or through a suspended account that posted it; or on
   * a server the provider blocks, whose files saved before the block aren't shown either.
   */
  async isBlocked(sourceUrl: string, sha256?: string | null, account?: string | null): Promise<boolean> {
    for (const from of [sourceUrl, account]) {
      const host = from && this.options.rejectsHost ? hostOf(from) : null;
      if (host && (await this.options.rejectsHost!(host))) return true;
    }
    const id = remoteSourceId(sourceUrl);
    if ((await this.store.get(this.key('blocked', 'url', id))) !== null) return true;
    if (sha256 && (await this.store.get(this.key('blocked', 'sha', sha256))) !== null) return true;
    const origin = await this.store.get(this.key('origin', id));
    if (origin && origin !== sha256 && (await this.store.get(this.key('blocked', 'sha', origin))) !== null) return true;
    const accounts = new Set(await this.store.sMembers(this.key('source-accounts', id)));
    if (account) accounts.add(remoteAccountId(account));
    for (const accountId of accounts) {
      if ((await this.store.get(this.key('blocked', 'account', accountId))) !== null) return true;
    }
    return false;
  }

  /** Remembers which account's post a source belongs to (from the proxy link). */
  async linkAccount(sourceUrl: string, account: string): Promise<void> {
    const id = remoteSourceId(sourceUrl);
    const accountId = remoteAccountId(account);
    await this.store.sAdd(this.key('account-sources', accountId), id);
    await this.store.sAdd(this.key('source-accounts', id), accountId);
  }

  /** Suspension: every cached file of the account is dropped and none is served or fetched. */
  async blockAccount(account: string, reason: string, remover: RemoteAssetRemover): Promise<number> {
    const accountId = remoteAccountId(account);
    await this.store.set(this.key('blocked', 'account', accountId), reason.slice(0, 256));
    const ids = await this.store.sMembers(this.key('account-sources', accountId));
    for (const id of ids) await this.drop(id, remover);
    return ids.length;
  }

  async unblockAccount(account: string): Promise<void> {
    await this.store.del(this.key('blocked', 'account', remoteAccountId(account)));
  }

  /**
   * Takedown of remote media. Blocking by hash covers every source that
   * serves the same bytes. The cached copy is dropped at once.
   */
  async block(target: { sourceUrl?: string; sha256?: string }, reason: string, remover: RemoteAssetRemover): Promise<void> {
    if (target.sourceUrl) {
      await this.store.set(this.key('blocked', 'url', remoteSourceId(target.sourceUrl)), reason.slice(0, 256));
      const entry = await this.lookup(target.sourceUrl);
      if (entry) await this.drop(remoteSourceId(target.sourceUrl), remover);
    }
    if (target.sha256) {
      // Several takedowns can name the same bytes (a moderation takedown by
      // hash, an ATProto blob takedown); each adds its reason and the bytes
      // stay blocked until every one is revoked.
      await this.store.sAdd(this.key('blocked', 'sha-reasons', target.sha256), reason.slice(0, 256));
      await this.store.set(this.key('blocked', 'sha', target.sha256), reason.slice(0, 256));
      const ids = new Set([
        ...(await this.sourcesOf(target.sha256)),
        ...(await this.store.sMembers(this.key('origin-sources', target.sha256)))
      ]);
      for (const id of ids) await this.drop(id, remover);
    }
  }

  /**
   * Lifts one takedown. With a reason, only that takedown's hold on the bytes
   * is removed; without one (older callers), every hold is. Returns whether the
   * hash is no longer blocked at all.
   */
  async unblock(target: { sourceUrl?: string; sha256?: string }, reason?: string): Promise<{ shaLifted: boolean }> {
    if (target.sourceUrl) await this.store.del(this.key('blocked', 'url', remoteSourceId(target.sourceUrl)));
    if (!target.sha256) return { shaLifted: false };
    const reasonsKey = this.key('blocked', 'sha-reasons', target.sha256);
    if (reason) await this.store.sRem(reasonsKey, reason.slice(0, 256));
    else await this.store.del(reasonsKey);
    if ((await this.store.sCard(reasonsKey)) > 0) return { shaLifted: false };
    await this.store.del(this.key('blocked', 'sha', target.sha256));
    return { shaLifted: true };
  }

  /**
   * Keeps a source for as long as something here holds it: a link-card image
   * of one of our own posts (holder: the post's id). Pinned sources are not
   * evicted, however long nobody views them; takedowns still drop them.
   */
  /**
   * `pinnedAt` (epoch ms) is the pinning service's own clock, so a dated
   * release from that service compares two readings of one clock; it is
   * capped at a minute ahead of ours so a wrong clock can't hold a pin forever.
   */
  async pin(sourceUrl: string, holder: string, pinnedAt?: number): Promise<void> {
    const id = remoteSourceId(sourceUrl);
    const holderId = holderKeyId(holder);
    await this.store.sAdd(this.key('pinned', id), holderId);
    await this.store.sAdd(this.key('holder', holderId), id);
    // When the holder last pinned: a release made before then (a post id or
    // AT-URI reused after a delete whose release was retried) must not take
    // the new post's pin.
    const at = pinnedAt !== undefined && Number.isFinite(pinnedAt) ? Math.min(pinnedAt, this.now() + 60_000) : this.now();
    await this.store.set(this.key('holder-pinned-at', holderId), String(at));
  }

  /**
   * Releases everything a holder pinned (the post was deleted); returns how
   * many sources, or 'newer-pin' when `pinnedBefore` (epoch ms, when the
   * post was deleted) is older than the holder's latest pin, which is then kept.
   */
  async unpinHolder(holder: string, options: { pinnedBefore?: number } = {}): Promise<number | 'newer-pin'> {
    const holderId = holderKeyId(holder);
    if (options.pinnedBefore !== undefined) {
      const pinnedAt = Number(await this.store.get(this.key('holder-pinned-at', holderId)));
      if (Number.isFinite(pinnedAt) && pinnedAt > options.pinnedBefore) return 'newer-pin';
    }
    const ids = await this.store.sMembers(this.key('holder', holderId));
    for (const id of ids) {
      await this.store.sRem(this.key('pinned', id), holderId);
      // Its retention clock starts now, like a fresh view.
      await this.store.zAdd(this.key('viewed'), [{ score: this.now(), value: id }]);
    }
    await this.store.del([this.key('holder', holderId), this.key('holder-pinned-at', holderId)]);
    return ids.length;
  }

  async isPinned(sourceUrl: string): Promise<boolean> {
    return (await this.store.sCard(this.key('pinned', remoteSourceId(sourceUrl)))) > 0;
  }

  /** Drops sources not viewed within the retention period, pinned ones aside. Returns how many. */
  async evictUnviewed(remover: RemoteAssetRemover, limit = 500): Promise<number> {
    const due = await this.store.zRangeByScore(this.key('viewed'), '-inf', this.now() - this.retentionMs, {
      LIMIT: { offset: 0, count: limit }
    });
    let dropped = 0;
    for (const id of due) {
      if ((await this.store.sCard(this.key('pinned', id))) > 0) {
        // Kept; looked at again after another retention period.
        await this.store.zAdd(this.key('viewed'), [{ score: this.now(), value: id }]);
        continue;
      }
      await this.drop(id, remover);
      dropped += 1;
    }
    return dropped;
  }

  /** Drops one source now, unless a post pinned it: what it came with (a story) is over. */
  async forget(sourceUrl: string, remover: RemoteAssetRemover): Promise<boolean> {
    if (await this.isPinned(sourceUrl)) return false;
    await this.drop(remoteSourceId(sourceUrl), remover);
    return true;
  }

  private async drop(id: string, remover: RemoteAssetRemover): Promise<void> {
    const sha256 = await this.hashOf(id);
    await this.store.zRem(this.key('viewed'), id);
    await this.store.del(this.key('src', id));
    if (!sha256) return;
    await this.store.sRem(this.key('sources', sha256), id);
    await this.removeUnlessHeld(sha256, remover);
  }

  private async hashOf(id: string): Promise<string | null> {
    const raw = await this.store.get(this.key('src', id));
    if (!raw) return null;
    try {
      return (JSON.parse(raw) as RemoteCacheEntry).sha256 || null;
    } catch {
      return null;
    }
  }

  private async sourcesOf(sha256: string): Promise<string[]> {
    return this.store.sMembers(this.key('sources', sha256));
  }

  private key(...parts: string[]): string {
    return [this.prefix, ...parts].join(':');
  }
}

/**
 * Proxy links: /media/proxy/<sig>/<base64url(url)>[/<base64url(account)>].
 * The signature (over the URL and, when present, the account) stops the
 * proxy from being used to fetch arbitrary URLs and stops a link from being
 * re-attributed to another account to dodge a suspension: only links this
 * deployment signed are accepted.
 */
export interface VerifiedProxyLink {
  url: string;
  account?: string;
}

export function signRemoteProxyPath(sourceUrl: string, secret: string, account?: string): string {
  const url = normalizeRemoteUrl(sourceUrl);
  const encodedUrl = Buffer.from(url, 'utf-8').toString('base64url');
  if (!account) return `/media/proxy/${proxySignature(url, undefined, secret)}/${encodedUrl}`;
  const normalizedAccount = normalizeRemoteAccount(account);
  return `/media/proxy/${proxySignature(url, normalizedAccount, secret)}/${encodedUrl}/${Buffer.from(normalizedAccount, 'utf-8').toString('base64url')}`;
}

export function verifyRemoteProxyPath(pathname: string, secret: string): VerifiedProxyLink | null {
  if (!secret) return null;
  const match = /^\/media\/proxy\/([A-Za-z0-9_-]{43})\/([A-Za-z0-9_-]{1,4096})(?:\/([A-Za-z0-9_-]{1,4096}))?$/.exec(pathname);
  if (!match) return null;
  let url: string;
  let account: string | undefined;
  try {
    url = normalizeRemoteUrl(Buffer.from(match[2], 'base64url').toString('utf-8'));
    if (match[3] !== undefined) account = normalizeRemoteAccount(Buffer.from(match[3], 'base64url').toString('utf-8'));
  } catch {
    return null;
  }
  const expected = Buffer.from(proxySignature(url, account, secret));
  const provided = Buffer.from(match[1]);
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) return null;
  return account ? { url, account } : { url };
}

/**
 * Verification during a key rotation: links signed with the current key or
 * with the previous one are accepted, so links already in apps and feeds
 * keep working while new ones are signed with the new key.
 */
export function verifyRemoteProxyPathWithRotation(pathname: string, secrets: readonly string[]): VerifiedProxyLink | null {
  for (const secret of secrets) {
    const verified = verifyRemoteProxyPath(pathname, secret);
    if (verified) return verified;
  }
  return null;
}

function proxySignature(url: string, account: string | undefined, secret: string): string {
  const mac = createHmac('sha256', secret);
  if (account === undefined) return mac.update('media-proxy:v1:').update(url).digest('base64url');
  return mac.update('media-proxy:v2:').update(url).update('\n').update(account).digest('base64url');
}
