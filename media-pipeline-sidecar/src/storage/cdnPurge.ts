import { config } from '../config/config';
import { logger } from '../logger';

/**
 * CDN purge on takedown and removal.
 *
 * Public objects are served with a long, immutable cache lifetime, so an edge
 * cache can keep serving an object after it is moved or deleted in the
 * bucket. When CDN_PURGE_URL is set, every removal of a public object posts
 * its URLs there:
 *
 *   POST $CDN_PURGE_URL
 *   Authorization: Bearer $CDN_PURGE_TOKEN
 *   {"files": ["https://cdn.example/<key>", ...]}
 *
 * That is Cloudflare's purge-by-URL request
 * (https://api.cloudflare.com/client/v4/zones/<zone>/purge_cache); for other
 * CDNs point it at a small adapter. Purging never blocks the takedown itself:
 * the result is returned so callers can record whether the edge was cleared.
 */

export interface CdnPurgeDeps {
  endpoint?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  batchSize?: number;
}

export type CdnPurgeResult = 'purged' | 'not-configured' | 'failed';

export async function purgeCdnUrls(urls: readonly string[], deps: CdnPurgeDeps = {}): Promise<CdnPurgeResult> {
  const endpoint = deps.endpoint ?? config.cdnPurgeUrl;
  const token = deps.token ?? config.cdnPurgeToken;
  if (!endpoint) return 'not-configured';
  const files = [...new Set(urls.filter((url) => /^https?:\/\//.test(url)))];
  if (files.length === 0) return 'purged';
  const fetchImpl = deps.fetchImpl ?? fetch;
  const batchSize = Math.max(1, deps.batchSize ?? 30); // Cloudflare's per-request limit on most plans
  let ok = true;
  for (let start = 0; start < files.length; start += batchSize) {
    const batch = files.slice(start, start + batchSize);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {})
          },
          body: JSON.stringify({ files: batch }),
          signal: AbortSignal.timeout(deps.timeoutMs ?? 10_000)
        });
        await response.body?.cancel().catch(() => undefined);
        if (response.ok) break;
        if (response.status < 500 && response.status !== 429) throw new Error(`purge rejected: ${response.status}`);
        throw Object.assign(new Error(`purge failed: ${response.status}`), { retry: true });
      } catch (error) {
        const retry = attempt < 3 && (error as { retry?: boolean }).retry !== false && !/rejected/.test(String(error));
        if (!retry) {
          ok = false;
          logger.warn({ count: batch.length, error: error instanceof Error ? error.message : String(error) }, 'cdn-purge-failed');
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
      }
    }
  }
  return ok ? 'purged' : 'failed';
}
