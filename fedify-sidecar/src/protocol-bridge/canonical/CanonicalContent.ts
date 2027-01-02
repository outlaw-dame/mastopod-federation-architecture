import type { CanonicalActorRef } from "./CanonicalActorRef.js";

export type CanonicalContentKind =
  | "note"
  | "article"
  | "profile"
  | "reaction"
  | "follow"
  | "share";

export type CanonicalBlock =
  | { type: "paragraph"; text: string }
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: "blockquote"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "code"; language?: string | null; text: string }
  | { type: "media"; attachmentId: string }
  | { type: "embed"; url: string };

export type CanonicalFacet =
  | { type: "mention"; label: string; target: CanonicalActorRef; start: number; end: number }
  | { type: "tag"; tag: string; start: number; end: number; private?: boolean }
  | { type: "link"; url: string; start: number; end: number };

export type CanonicalAttachmentRole = "avatar" | "banner";

export interface CanonicalCustomEmoji {
  shortcode: string;
  emojiId?: string | null;
  iconUrl?: string | null;
  mediaType?: string | null;
  updatedAt?: string | null;
  alternateName?: string | null;
  domain?: string | null;
}

export interface CanonicalAttachment {
  attachmentId: string;
  mediaType: string;
  url?: string | null;
  /**
   * @deprecated Ambiguous: older intents used it for both ATProto blob CIDs and
   * IPFS CIDs. Read through canonical/CanonicalMedia.ts helpers; new code sets
   * `blobCid`, `ipfsCid` and `sha256` instead.
   */
  cid?: string | null;
  /** ATProto blob CID (CIDv1, raw, sha2-256) of the bytes published to ATProto. */
  blobCid?: string | null;
  /** IPFS CID of a pinned copy, for FEP-1311 `ipfs://` URLs only. */
  ipfsCid?: string | null;
  /** Hex SHA-256 of the canonical bytes: the shared media asset key. */
  sha256?: string | null;
  byteSize?: number | null;
  duration?: string | number | null;
  digestMultibase?: string | null;
  role?: CanonicalAttachmentRole | null;
  alt?: string | null;
  width?: number | null;
  height?: number | null;
  focalPoint?: [number, number] | null;
  blurhash?: string | null;
  /**
   * "gif": a short silent video to show like a GIF (autoplay, muted, looping,
   * no controls). Bluesky: app.bsky.embed.video `presentation: "gif"`.
   * ActivityPub: `presentation` (http://activitypods.org/ns/core#presentation)
   * on a video attachment; Mastodon shows any silent video as "gifv".
   */
  presentation?: "gif" | null;
  /**
   * Captions of a video or a transcript of a sound, as WebVTT files.
   * ActivityPub: PeerTube's `subtitleLanguage`. Bluesky: app.bsky.embed.video `captions`.
   */
  captions?: readonly CanonicalCaptions[] | null;
}

export interface CanonicalCaptions {
  /** BCP 47, e.g. "pt-BR". */
  language: string;
  url: string;
  /** Made by a machine and not checked by a person. */
  automatic?: boolean;
}

export interface CanonicalLinkPreview {
  /** Canonical URL of the linked page. */
  uri: string;
  /** Page title (from og:title / <title>). */
  title: string;
  /** Short description (from og:description). */
  description?: string | null;
  /** Preview thumbnail image URL (from og:image). */
  thumbUrl?: string | null;
  /** Deprecated Mastodon-style single-author compatibility fields. */
  authorName?: string | null;
  authorUrl?: string | null;
  /** Mastodon-compatible preview authors, enriched with ActivityPods verification state. */
  authors?: CanonicalLinkPreviewAuthor[] | null;
}

export interface CanonicalLinkPreviewAuthorAccount {
  acct: string;
  uri?: string | null;
  url?: string | null;
  displayName?: string | null;
  avatarUrl?: string | null;
  attributionDomains?: string[];
}

export interface CanonicalLinkPreviewAuthor {
  name: string;
  url: string;
  handle?: string | null;
  account?: CanonicalLinkPreviewAuthorAccount | null;
  verified?: boolean;
  verificationState?: "verified" | "claimed";
  verificationReason?: string | null;
}

export interface CanonicalPollOption {
  /** The label text of this poll option. MUST be unique within a poll. */
  name: string;
  /** Number of votes for this option (0 when unknown). */
  voteCount: number;
}

export interface CanonicalContent {
  kind: CanonicalContentKind;
  title?: string | null;
  summary?: string | null;
  plaintext: string;
  html?: string | null;
  language?: string | null;
  blocks: CanonicalBlock[];
  facets: CanonicalFacet[];
  customEmojis?: CanonicalCustomEmoji[];
  attachments: CanonicalAttachment[];
  externalUrl?: string | null;
  /** Pre-fetched OpenGraph link preview for the primary URL in this content. */
  linkPreview?: CanonicalLinkPreview | null;
  /**
   * What the author said about the post's safety, on either network: a sensitive
   * flag (ActivityPub `sensitive`), a content warning (ActivityPub `summary` on a
   * Note) and ATProto self-labels. Absent when the author said nothing. Not a
   * moderation decision: labelers' labels and viewer settings stay separate.
   */
  contentSafety?: CanonicalContentSafety | null;
}

export interface CanonicalContentSafety {
  /** The author marked the post (or its media) sensitive. */
  sensitive: boolean;
  /** The content warning / spoiler text the post is folded behind, plain text. */
  contentWarning: string | null;
  /** ATProto self-label values (com.atproto.label.defs#selfLabels), e.g. "nudity". */
  selfLabels: string[];
}

export function createParagraphBlocks(text: string): CanonicalBlock[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return [];
  }

  return normalized
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0)
    .map((paragraph) => ({ type: "paragraph" as const, text: paragraph }));
}
