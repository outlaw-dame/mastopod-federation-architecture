export interface VideoPlaybackVariant {
  label: string;
  url: string;
  mimeType: string;
  width?: number;
  height?: number;
  bitrateKbps?: number;
}

export interface VideoStreamingVariant {
  label: string;
  url: string;
  mimeType: string;
  width?: number;
  height?: number;
  bitrateKbps?: number;
}

export interface VideoStreamingManifest {
  protocol: 'hls' | 'dash';
  url: string;
  mimeType: string;
  defaultVariantLabel?: string;
  variants: VideoStreamingVariant[];
}

/**
 * The same picture or sound in another format, for clients that can use it
 * (our own apps pick by mimeType: AVIF beside WebP, Opus beside MP3).
 * Federation keeps the main URL.
 */
export interface MediaAlternate {
  url: string;
  mimeType: string;
  width?: number;
  height?: number;
}

export interface VisualReviewScores {
  /** Nudity or sex. */
  nsfw: number;
  /** Gore. */
  nsfl: number;
}

export interface AssetVariant {
  original: string;
  thumbnail?: string;
  preview?: string;
  /**
   * Progressive renditions. H.264/AAC MP4 come first and are what federation
   * gets; AV1/Opus WebM (mimeType video/webm with a codecs parameter) is for
   * our own apps, which offer it as a <source> the browser can decline.
   */
  playback?: VideoPlaybackVariant[];
  streaming?: VideoStreamingManifest[];
  alternates?: MediaAlternate[];
}

export interface CanonicalAsset {
  assetId: string;
  ownerId: string;
  ownerIds?: string[];
  sha256: string;
  cid?: string;
  digestMultibase?: string;
  mimeType: string;
  size: number;
  duration?: string | number;
  width?: number;
  height?: number;
  focalPoint?: [number, number];
  canonicalUrl: string;
  /**
   * "gif": an animated GIF published as a short silent video. Show it like a
   * GIF: autoplay, muted, looping, no controls. ActivityPub gets a plain
   * video/mp4 Document (Mastodon shows silent video as "gifv"); Bluesky gets a
   * video embed with presentation "gif".
   */
  presentation?: 'gif';
  /**
   * public: served from the public tier (CDN, immutable).
   * private: served only via the pod (no private store) or via signed links.
   * Records written before this field existed are public.
   */
  visibility?: 'public' | 'private';
  gatewayUrl?: string;
  sourceUrls?: string[];
  variants: AssetVariant;
  alt?: string;
  blurhash?: string;
  contentWarning?: string;
  isSensitive?: boolean;
  /**
   * What the local visual review found in a public picture or video, 0 to 1 each (the highest of its frames).
   * Evidence, not a decision: the sidecar says what it means. Absent when it wasn't reviewed.
   */
  visualReview?: VisualReviewScores;
  createdAt: string;
  firstSeenAt?: string;
  lastSeenAt?: string;
  ingestCount?: number;
}
