import { config } from '../config/config';

/**
 * Origins this pipeline publishes media on: the remote-media proxy itself and
 * the public and private bases our own users' media is served from. A link
 * request for a URL on one of these is answered with the URL unchanged, so a
 * proxy link is never wrapped in a second one and our own media is never
 * fetched back through the remote-media cache.
 */
export function ownMediaOrigins(source: Pick<typeof config,
  'remoteMediaProxyBaseUrl' | 'mediaObjectPublicBaseUrl' | 'mediaPrivateBaseUrl' | 'cloudflareMediaDomain' | 's3'
> = config): Set<string> {
  const origins = new Set<string>();
  const add = (value: string | undefined): void => {
    const trimmed = (value || '').trim();
    if (!trimmed) return;
    try {
      const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
      if (url.protocol === 'http:' || url.protocol === 'https:') origins.add(url.origin);
    } catch {
      // Not a URL: nothing to match against.
    }
  };
  add(source.remoteMediaProxyBaseUrl);
  add(source.mediaObjectPublicBaseUrl);
  add(source.mediaPrivateBaseUrl);
  add(source.cloudflareMediaDomain);
  add(source.s3?.publicBaseUrl);
  return origins;
}

export function isOwnMediaUrl(value: string, origins: Set<string>): boolean {
  try {
    return origins.has(new URL(value).origin);
  } catch {
    return false;
  }
}
