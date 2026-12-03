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
}

/** Deletes an asset's bytes and record if no local account holds it. */
export type RemoteAssetRemover = (sha256: string) => Promise<void>;

export interface RemoteMediaCacheOptions {
  retentionDays: number;
  keyPrefix?: string;
  now?: () => number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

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

export function remoteAccountId(account: string): string {
  return createHash('sha256').update(normalizeRemoteAccount(account)).digest('hex');
}

export class RemoteMediaCache {
  private readonly prefix: string;
  private readonly retentionMs: number;
  private readonly now: () => number;

  constructor(private readonly store: RemoteCacheStore, options: RemoteMediaCacheOptions) {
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
  async record(sourceUrl: string, sha256: string, mimeType: string, remover?: RemoteAssetRemover): Promise<void> {
    const id = remoteSourceId(sourceUrl);
    if (await this.isBlocked(sourceUrl, sha256)) {
      await this.store.del(this.key('fetching', id));
      if (remover && (await this.store.sCard(this.key('sources', sha256))) === 0) await remover(sha256);
      return;
    }
    const entry: RemoteCacheEntry = { sourceUrl: normalizeRemoteUrl(sourceUrl), sha256, mimeType, cachedAt: new Date(this.now()).toISOString() };
    await this.store.set(this.key('src', id), JSON.stringify(entry));
    await this.store.sAdd(this.key('sources', sha256), id);
    await this.store.zAdd(this.key('viewed'), [{ score: this.now(), value: id }]);
    await this.store.del(this.key('fetching', id));
  }

  /** A view: restarts the retention clock. */
  async touch(sourceUrl: string): Promise<void> {
    await this.store.zAdd(this.key('viewed'), [{ score: this.now(), value: remoteSourceId(sourceUrl) }]);
  }

  /** True for the first caller only, so one view starts one fetch. */
  async claimFetch(sourceUrl: string, ttlSeconds = 600): Promise<boolean> {
    const result = await this.store.set(this.key('fetching', remoteSourceId(sourceUrl)), '1', { NX: true, EX: ttlSeconds });
    return result === 'OK';
  }

  /** Taken down by URL, by content hash, or through a suspended account that posted it. */
  async isBlocked(sourceUrl: string, sha256?: string | null, account?: string | null): Promise<boolean> {
    const id = remoteSourceId(sourceUrl);
    if ((await this.store.get(this.key('blocked', 'url', id))) !== null) return true;
    if (sha256 && (await this.store.get(this.key('blocked', 'sha', sha256))) !== null) return true;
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
      await this.store.set(this.key('blocked', 'sha', target.sha256), reason.slice(0, 256));
      const ids = await this.sourcesOf(target.sha256);
      for (const id of ids) await this.drop(id, remover);
    }
  }

  async unblock(target: { sourceUrl?: string; sha256?: string }): Promise<void> {
    if (target.sourceUrl) await this.store.del(this.key('blocked', 'url', remoteSourceId(target.sourceUrl)));
    if (target.sha256) await this.store.del(this.key('blocked', 'sha', target.sha256));
  }

  /** Drops sources not viewed within the retention period. Returns how many. */
  async evictUnviewed(remover: RemoteAssetRemover, limit = 500): Promise<number> {
    const due = await this.store.zRangeByScore(this.key('viewed'), '-inf', this.now() - this.retentionMs, {
      LIMIT: { offset: 0, count: limit }
    });
    for (const id of due) await this.drop(id, remover);
    return due.length;
  }

  private async drop(id: string, remover: RemoteAssetRemover): Promise<void> {
    const raw = await this.store.get(this.key('src', id));
    await this.store.zRem(this.key('viewed'), id);
    await this.store.del(this.key('src', id));
    if (!raw) return;
    let sha256: string | null = null;
    try {
      sha256 = (JSON.parse(raw) as RemoteCacheEntry).sha256;
    } catch {
      sha256 = null;
    }
    if (!sha256) return;
    await this.store.sRem(this.key('sources', sha256), id);
    if ((await this.store.sCard(this.key('sources', sha256))) === 0) await remover(sha256);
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

function proxySignature(url: string, account: string | undefined, secret: string): string {
  const mac = createHmac('sha256', secret);
  if (account === undefined) return mac.update('media-proxy:v1:').update(url).digest('base64url');
  return mac.update('media-proxy:v2:').update(url).update('\n').update(account).digest('base64url');
}
