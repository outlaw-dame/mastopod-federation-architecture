import { config, type MediaVisibility } from '../config/config';
import { buildCanonicalMediaUrl } from './cdnUrlBuilder';
import { privateObjectName } from './mediaSigning';

/**
 * Object keys for one asset, by audience.
 *
 * Public keys are exactly the keys the pipeline has always used, so existing
 * public URLs and CDN caches stay valid:
 *   <sha>.webp, <sha>-preview.webp, <sha>-thumb.webp, <sha>.<ext>,
 *   <sha>-<label>.mp4, <sha>/<protocol>/...
 *
 * Private keys sit under one prefix per asset so a single signed link covers
 * every rendition, and the name is an HMAC of the hash rather than the hash:
 *   private/<name>/original.<ext>, private/<name>/preview.webp,
 *   private/<name>/thumb.webp, private/<name>/playback-<label>.mp4,
 *   private/<name>/<protocol>/...
 */
export interface MediaObjectLayout {
  visibility: MediaVisibility;
  original(extension: string): string;
  preview(): string;
  thumbnail(): string;
  playback(label: string, extension?: string): string;
  /** The same media in another format (AVIF, Opus). */
  alternate(name: string, extension: string): string;
  streamingBase(protocol: 'hls' | 'dash'): string;
}

export function normalizeVisibility(value: string | undefined): MediaVisibility {
  return value === 'public' ? 'public' : value === 'private' ? 'private' : config.mediaDefaultVisibility;
}

/** True when private media derivatives are uploaded somewhere (local or a private bucket). */
export function privateStoreEnabled(): boolean {
  return config.mediaPrivateStore !== 'none';
}

/** True when this asset's derivatives should be uploaded at all. */
export function shouldUploadDerivatives(visibility: MediaVisibility): boolean {
  return visibility === 'public' || privateStoreEnabled();
}

export function mediaObjectLayout(sha256: string, visibility: MediaVisibility): MediaObjectLayout {
  if (visibility === 'public') {
    return {
      visibility,
      original: (extension) => `${sha256}.${sanitizeExtension(extension)}`,
      preview: () => `${sha256}-preview.webp`,
      thumbnail: () => `${sha256}-thumb.webp`,
      playback: (label, extension = 'mp4') => `${sha256}-${sanitizeLabel(label)}.${sanitizeExtension(extension)}`,
      alternate: (name, extension) => `${sha256}-${sanitizeLabel(name)}.${sanitizeExtension(extension)}`,
      streamingBase: (protocol) => `${sha256}/${protocol}`
    };
  }

  const prefix = `private/${privateObjectName(sha256, config.mediaPrivateNameSecret)}`;
  return {
    visibility,
    original: (extension) => `${prefix}/original.${sanitizeExtension(extension)}`,
    preview: () => `${prefix}/preview.webp`,
    thumbnail: () => `${prefix}/thumb.webp`,
    playback: (label, extension = 'mp4') => `${prefix}/playback-${sanitizeLabel(label)}.${sanitizeExtension(extension)}`,
    alternate: (name, extension) => `${prefix}/${sanitizeLabel(name)}.${sanitizeExtension(extension)}`,
    streamingBase: (protocol) => `${prefix}/${protocol}`
  };
}

/**
 * URL a reader will use for an object. Private objects get an unsigned URL
 * under MEDIA_PRIVATE_BASE_URL; it is not fetchable until the pod signs it.
 */
export function buildMediaObjectUrl(key: string): string {
  if (key.startsWith('private/')) {
    const base = config.mediaPrivateBaseUrl || config.mediaObjectPublicBaseUrl;
    return `${base.replace(/\/$/, '')}/${key}`;
  }
  return buildCanonicalMediaUrl(key);
}

function sanitizeExtension(extension: string): string {
  const cleaned = extension.replace(/^\.+/, '').toLowerCase();
  if (!/^[a-z0-9]{1,8}$/.test(cleaned)) {
    throw new Error(`Unsupported media file extension: ${extension}`);
  }
  return cleaned;
}

function sanitizeLabel(label: string): string {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(label)) {
    throw new Error(`Unsupported rendition label: ${label}`);
  }
  return label;
}
