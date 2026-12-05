import { fileTypeFromBuffer } from 'file-type';

const ALLOWED_IMAGE_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif'
]);

const ALLOWED_VIDEO_MIME = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime'
]);

// Audio as file-type names it; aliases are folded to one name below.
const ALLOWED_AUDIO_MIME = new Set([
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/ogg',
  'audio/opus',
  'audio/wav',
  'audio/flac',
  'audio/aiff'
]);

const MIME_ALIASES: Record<string, string> = {
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-flac': 'audio/flac',
  'audio/x-wav': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/x-aiff': 'audio/aiff',
  'audio/mp3': 'audio/mpeg'
};

// One container, either kind: an MP4 or WebM signature says nothing about
// whether the file holds video. A sender may call an audio-only MP4 audio/mp4
// while its signature reads video/mp4 (and the other way round); the
// processing worker probes the streams and decides.
const SHARED_CONTAINERS: ReadonlyArray<ReadonlySet<string>> = [
  new Set(['audio/mp4', 'video/mp4']),
  new Set(['audio/webm', 'video/webm'])
];

function sameContainer(a: string, b: string): boolean {
  return SHARED_CONTAINERS.some((pair) => pair.has(a) && pair.has(b));
}

export interface ValidatedMedia {
  kind: 'image' | 'video' | 'audio';
  mimeType: string;
  extension?: string;
}

function normalizeMimeType(input?: string): string | undefined {
  if (!input) return undefined;
  const mime = input.split(';')[0]?.trim().toLowerCase() || undefined;
  return mime ? MIME_ALIASES[mime] ?? mime : undefined;
}

export async function validateMediaPayload(params: {
  buffer: Buffer;
  declaredMimeType?: string;
}): Promise<ValidatedMedia> {
  if (!params.buffer || params.buffer.byteLength === 0) {
    throw new Error('Media payload is empty');
  }

  const detected = await fileTypeFromBuffer(params.buffer);
  const detectedMime = normalizeMimeType(detected?.mime);
  const declaredMime = normalizeMimeType(params.declaredMimeType);
  // Only the bytes decide. A declared type alone is never trusted: SVG, HTML
  // and other text formats have no magic bytes and would pass as whatever
  // the sender claims. Every accepted format is recognised by its signature.
  if (!detectedMime) {
    throw new Error(
      declaredMime ? `Media bytes are not a recognised format (declared ${declaredMime})` : 'Unable to determine media type'
    );
  }
  const effectiveMime = detectedMime;

  if (declaredMime && detectedMime && declaredMime !== detectedMime) {
    const sameFamily = declaredMime.split('/')[0] === detectedMime.split('/')[0];
    if (!sameFamily && !sameContainer(declaredMime, detectedMime)) {
      throw new Error(`Declared media type ${declaredMime} does not match detected media type ${detectedMime}`);
    }
  }

  if (ALLOWED_IMAGE_MIME.has(effectiveMime)) {
    return {
      kind: 'image',
      mimeType: effectiveMime,
      extension: detected?.ext
    };
  }

  if (ALLOWED_VIDEO_MIME.has(effectiveMime)) {
    return {
      kind: 'video',
      mimeType: effectiveMime,
      extension: detected?.ext
    };
  }

  if (ALLOWED_AUDIO_MIME.has(effectiveMime)) {
    return {
      kind: 'audio',
      mimeType: effectiveMime,
      extension: detected?.ext
    };
  }

  throw new Error(`Unsupported media type: ${effectiveMime}`);
}
