/**
 * Where blobs may appear in records we write, and the lexicon limits on them.
 *
 * Values from the app.bsky lexicons (bluesky-social/bsky, the same in
 * @atproto/api 0.33.0, read 2026-12-03):
 *   app.bsky.embed.images   image     image/*                  2,000,000 bytes, up to 4
 *   app.bsky.embed.gallery  image     image/*                  2,000,000 bytes, up to 20 (apps: 10)
 *   app.bsky.embed.video    video     video/mp4              300,000,000 bytes
 *   app.bsky.embed.video    captions  text/vtt                    20,000 bytes, up to 20
 *   app.bsky.embed.external thumb     image/*                  1,000,000 bytes
 *   app.bsky.actor.profile  avatar    image/png, image/jpeg    1,000,000 bytes
 *   app.bsky.actor.profile  banner    image/png, image/jpeg    1,000,000 bytes
 *
 * The blob spec says generic limits apply at upload and lexicon limits when
 * the record is created (https://atproto.com/specs/blob), which is when these
 * are checked.
 */

export interface BlobConstraint {
  accept: readonly string[];
  maxSize: number;
}

export const AT_BLOB_LIMITS = {
  postImage: { accept: ['image/*'], maxSize: 2_000_000 },
  postVideo: { accept: ['video/mp4'], maxSize: 300_000_000 },
  videoCaption: { accept: ['text/vtt'], maxSize: 20_000 },
  externalThumb: { accept: ['image/*'], maxSize: 1_000_000 },
  profileImage: { accept: ['image/png', 'image/jpeg'], maxSize: 1_000_000 },
} as const satisfies Record<string, BlobConstraint>;

export interface BlobRefInRecord {
  /** JSON path for error messages, e.g. embed.images[0].image */
  path: string;
  cid: string;
  mimeType: string;
  size: number;
  constraint: BlobConstraint | null;
}

export interface BlobConstraintViolation {
  path: string;
  cid: string;
  reason: 'mime' | 'size';
  message: string;
}

/** Every blob ref in a record (any depth), with the lexicon constraint for its position when known. */
export function findBlobRefs(collection: string, record: unknown): BlobRefInRecord[] {
  const found: BlobRefInRecord[] = [];
  walk(record, '', (path, blob) => {
    found.push({ ...blob, path, constraint: constraintFor(collection, path) });
  });
  return found;
}

export function checkBlobConstraints(refs: readonly BlobRefInRecord[]): BlobConstraintViolation[] {
  const violations: BlobConstraintViolation[] = [];
  for (const ref of refs) {
    if (!ref.constraint) continue;
    if (!mimeAccepted(ref.mimeType, ref.constraint.accept)) {
      violations.push({
        path: ref.path,
        cid: ref.cid,
        reason: 'mime',
        message: `${ref.path} must be ${ref.constraint.accept.join(' or ')}, got ${ref.mimeType}`,
      });
    }
    if (ref.size > ref.constraint.maxSize) {
      violations.push({
        path: ref.path,
        cid: ref.cid,
        reason: 'size',
        message: `${ref.path} is ${ref.size} bytes; the limit is ${ref.constraint.maxSize}`,
      });
    }
  }
  return violations;
}

export function mimeAccepted(mimeType: string, accept: readonly string[]): boolean {
  const normalized = mimeType.trim().toLowerCase();
  return accept.some((pattern) => {
    if (pattern === '*/*' || pattern === normalized) return true;
    if (pattern.endsWith('/*')) return normalized.startsWith(pattern.slice(0, -1));
    return false;
  });
}

function constraintFor(collection: string, path: string): BlobConstraint | null {
  if (collection === 'app.bsky.actor.profile') {
    return path === 'avatar' || path === 'banner' ? AT_BLOB_LIMITS.profileImage : null;
  }
  // A list's avatar (starter packs show it) has the profile image limits: PNG or JPEG, up to 1,000,000 bytes.
  if (collection === 'app.bsky.graph.list') return path === 'avatar' ? AT_BLOB_LIMITS.profileImage : null;
  if (collection !== 'app.bsky.feed.post') return null;
  // recordWithMedia nests the media embed under embed.media.
  const embedPath = path.replace(/^embed\.media\./, 'embed.');
  if (/^embed\.(?:images|items)\[\d+\]\.image$/.test(embedPath)) return AT_BLOB_LIMITS.postImage;
  if (embedPath === 'embed.video') return AT_BLOB_LIMITS.postVideo;
  if (/^embed\.captions\[\d+\]\.file$/.test(embedPath)) return AT_BLOB_LIMITS.videoCaption;
  if (embedPath === 'embed.external.thumb') return AT_BLOB_LIMITS.externalThumb;
  return null;
}

function walk(
  value: unknown,
  path: string,
  visit: (path: string, blob: { cid: string; mimeType: string; size: number }) => void,
  depth = 0
): void {
  if (depth > 32 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => walk(item, `${path}[${index}]`, visit, depth + 1));
    return;
  }
  const object = value as Record<string, unknown>;
  if (object['$type'] === 'blob') {
    const ref = object['ref'] as Record<string, unknown> | undefined;
    const link = ref && typeof ref['$link'] === 'string' ? ref['$link'] : null;
    if (link && typeof object['mimeType'] === 'string' && typeof object['size'] === 'number') {
      visit(path, { cid: link, mimeType: object['mimeType'], size: object['size'] });
    }
    return;
  }
  for (const [key, child] of Object.entries(object)) {
    walk(child, path ? `${path}.${key}` : key, visit, depth + 1);
  }
}
