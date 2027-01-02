import { attachmentBlobCid, attachmentIpfsCid, attachmentSha256 } from "../../canonical/CanonicalMedia.js";
import { articleTeaserRkey, tidFromSeed } from "../../../at-adapter/repo/AtRkeyService.js";
import type {
  CanonicalInteractionPolicy,
  CanonicalPostCreateIntent,
  CanonicalPostDeleteIntent,
  CanonicalPostEditIntent,
  CanonicalPostInteractionPolicyUpdateIntent,
  CanonicalPollCreateIntent,
  CanonicalPollDeleteIntent,
  CanonicalPollEditIntent,
  CanonicalPollVoteAddIntent,
} from "../../canonical/CanonicalIntent.js";
import type {
  CanonicalAttachment,
  CanonicalFacet,
  CanonicalLinkPreview,
} from "../../canonical/CanonicalContent.js";
import type {
  AtAttachmentMediaHint,
  ProjectionCommandMetadata,
} from "../../ports/ProtocolBridgePorts.js";
import { canonicalFacetsToAtFacets, type AtFacet } from "../../text/CanonicalTextToAtFacets.js";
import {
  ACTIVITYPODS_CONTENT_WARNING_FIELD,
  AT_POST_MAX_BYTES,
  AT_POST_MAX_GRAPHEMES,
  boundAtContentWarningField,
  atSelfLabelsField,
  chooseAtSelfLabels,
  contentSafetyTranslationEnabled,
  prependAtContentWarning,
} from "../../canonical/CanonicalContentSafety.js";

type CanonicalPostIntent =
  | CanonicalPostCreateIntent
  | CanonicalPostEditIntent
  | CanonicalPostDeleteIntent
  | CanonicalPostInteractionPolicyUpdateIntent
  | CanonicalPollCreateIntent
  | CanonicalPollEditIntent
  | CanonicalPollDeleteIntent
  | CanonicalPollVoteAddIntent;

type CanonicalPostWriteIntent = CanonicalPostCreateIntent | CanonicalPostEditIntent;

export interface PreferredAtMediaSelection {
  kind: "video" | "images" | null;
  attachments: CanonicalAttachment[];
  videoCount: number;
  imageCount: number;
  droppedCount: number;
}

export function buildPostMetadata(intent: CanonicalPostIntent): ProjectionCommandMetadata {
  return {
    canonicalIntentId: intent.canonicalIntentId,
    sourceProtocol: intent.sourceProtocol,
    provenance: intent.provenance,
  };
}

export function articleTeaserCanonicalRefId(canonicalObjectId: string): string {
  return `${canonicalObjectId}::teaser`;
}

/**
 * The record key of a post (or article) made on the other network: a TID, as app.bsky.feed.post's lexicon asks,
 * derived from the intent so a retry writes the same record. Bluesky's index leaves out posts under any other key.
 */
export function deriveProjectedPostRkey(intent: CanonicalPostCreateIntent, suffix: string): string {
  return tidFromSeed(`${intent.canonicalIntentId}:${suffix}`);
}

export function deriveArticleTeaserRkey(articleRkey: string): string {
  return articleTeaserRkey(articleRkey);
}

export function buildArticleTeaser(intent: CanonicalPostWriteIntent): string {
  const parts = [intent.content.title, intent.content.summary]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  const lead = parts.length > 0 ? parts.join(" — ") : intent.content.plaintext;
  const url = intent.content.linkPreview?.uri ?? intent.content.externalUrl ?? intent.object.canonicalUrl;
  // The address stays whole, and the two together within what Bluesky shows.
  const room = url ? AT_POST_MAX_GRAPHEMES - 2 - Array.from(url).length : AT_POST_MAX_GRAPHEMES;
  const teaser = normalizeAtText(lead, Math.max(1, Math.min(260, room)));
  return url ? normalizeAtText(`${teaser}\n\n${url}`) : teaser;
}

export function buildTeaserAtFacets(
  teaserText: string,
  facets: readonly CanonicalFacet[],
  primaryUrl: string | null | undefined,
): AtFacet[] {
  const canonicalFacets = [...facets];
  const normalizedUrl = normalizeHttpUrl(primaryUrl);
  if (normalizedUrl) {
    const start = teaserText.lastIndexOf(normalizedUrl);
    const end = start >= 0 ? start + normalizedUrl.length : -1;
    const hasMatchingLink = canonicalFacets.some(
      (facet) =>
        facet.type === "link" &&
        facet.url === normalizedUrl &&
        facet.start === start &&
        facet.end === end,
    );
    if (start >= 0 && end > start && !hasMatchingLink) {
      canonicalFacets.push({
        type: "link",
        url: normalizedUrl,
        start,
        end,
      });
    }
  }

  return canonicalFacetsToAtFacets(teaserText, canonicalFacets);
}

export function buildExternalLinkEmbed(
  linkPreview: CanonicalLinkPreview | null | undefined,
): Record<string, unknown> | null {
  const uri = normalizeHttpUrl(linkPreview?.uri);
  const title = typeof linkPreview?.title === "string" ? linkPreview.title.trim().slice(0, 300) : "";
  if (!uri || !title) {
    return null;
  }

  return {
    $type: "app.bsky.embed.external",
    external: {
      uri,
      title,
      description: typeof linkPreview?.description === "string"
        ? linkPreview.description.trim().slice(0, 1000)
        : "",
    },
  };
}

/** GIF libraries, whose terms (Klipy's, for one) want their files loaded from them and never copied. */
const GIF_LIBRARIES = /(?:^|\.)(?:klipy\.com|tenor\.com|giphy\.com)$/i;

/**
 * The embed for a GIF picked from a library: a link to it, which is how Bluesky's own app posts one and plays it. A
 * video beside it goes out instead; pictures beside it are left out, because a post has one embed.
 */
export function linkedGifEmbed(attachments: readonly CanonicalAttachment[]): Record<string, unknown> | null {
  if (attachments.some((attachment) => attachment.mediaType.toLowerCase().startsWith("video/"))) return null;
  for (const attachment of attachments) {
    if (attachment.mediaType.toLowerCase() !== "image/gif" || !attachment.url) continue;
    const url = normalizeHttpUrl(attachment.url);
    if (!url || !url.startsWith("https://")) continue;
    const link = new URL(url);
    if (!GIF_LIBRARIES.test(link.hostname) || !/\.gif$/i.test(link.pathname)) continue;
    // Its shape, in the parameters the app's own picker writes.
    if (attachment.width && attachment.height) {
      link.searchParams.set("hh", String(Math.floor(attachment.height)));
      link.searchParams.set("ww", String(Math.floor(attachment.width)));
    }
    const alt = normalizeAltText(attachment.alt);
    return {
      $type: "app.bsky.embed.external",
      external: { uri: link.href, title: alt.slice(0, 300) || "GIF", description: alt ? `Alt: ${alt}` : "" },
    };
  }
  return null;
}

/** Bluesky's own app takes this many pictures in a post (the gallery lexicon's advice to clients; its ceiling is 20). */
export const AT_MAX_PICTURES = 10;
/** app.bsky.embed.images holds up to four; more go in a gallery. */
export const AT_MAX_IMAGES_EMBED = 4;
/** Bluesky's app takes this much alt text for a picture; the lexicon sets no limit. */
export const AT_IMAGE_ALT_MAX = 2000;

/**
 * The embed for a post's pictures: `images` for up to four, a `gallery` for more. A gallery needs the size of every
 * picture, so when one is unknown the first four go out as they always did.
 */
export function picturesEmbed(entries: readonly Record<string, unknown>[]): Record<string, unknown> | null {
  if (entries.length === 0) return null;
  if (entries.length <= AT_MAX_IMAGES_EMBED || entries.some((entry) => !entry["aspectRatio"])) {
    return { $type: "app.bsky.embed.images", images: entries.slice(0, AT_MAX_IMAGES_EMBED) };
  }
  return {
    $type: "app.bsky.embed.gallery",
    items: entries.slice(0, AT_MAX_PICTURES).map((entry) => ({ $type: "app.bsky.embed.gallery#image", ...entry })),
  };
}

/** The pictures of an `images` or `gallery` embed, and where the embed keeps them; null for any other embed. */
export function picturesOfEmbed(embed: unknown): { key: "images" | "items"; entries: Record<string, unknown>[] } | null {
  const value = embed && typeof embed === "object" ? embed as Record<string, unknown> : null;
  const key = value?.["$type"] === "app.bsky.embed.images" ? "images" : value?.["$type"] === "app.bsky.embed.gallery" ? "items" : null;
  const list = key && value ? value[key] : null;
  if (!key || !Array.isArray(list)) return null;
  return { key, entries: list.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry)) };
}

export function selectPreferredAtMediaAttachments(
  attachments: readonly CanonicalAttachment[],
): PreferredAtMediaSelection {
  const videoAttachments = attachments.filter((attachment) =>
    attachment.mediaType.toLowerCase().startsWith("video/"));
  if (videoAttachments.length > 0) {
    return {
      kind: "video",
      attachments: videoAttachments.slice(0, 1),
      videoCount: videoAttachments.length,
      imageCount: attachments.filter((attachment) =>
        attachment.mediaType.toLowerCase().startsWith("image/")).length,
      droppedCount: Math.max(0, videoAttachments.length - 1),
    };
  }

  const imageAttachments = attachments.filter((attachment) =>
    attachment.mediaType.toLowerCase().startsWith("image/"));
  if (imageAttachments.length > 0) {
    return {
      kind: "images",
      attachments: imageAttachments.slice(0, AT_MAX_PICTURES),
      videoCount: 0,
      imageCount: imageAttachments.length,
      droppedCount: Math.max(0, imageAttachments.length - AT_MAX_PICTURES),
    };
  }

  return {
    kind: null,
    attachments: [],
    videoCount: 0,
    imageCount: 0,
    droppedCount: 0,
  };
}

export function buildImageEmbedFromAttachments(
  attachments: readonly CanonicalAttachment[],
): Record<string, unknown> | null {
  const imageEntries = attachments
    .filter((attachment) => attachment.mediaType.toLowerCase().startsWith("image/"))
    .map((attachment) => {
      const blobCid = attachmentBlobCid(attachment);
      if (!blobCid || attachment.byteSize == null || attachment.byteSize < 0) {
        return null;
      }

      const imageEntry: Record<string, unknown> = {
        alt: normalizeAltText(attachment.alt, AT_IMAGE_ALT_MAX),
        image: {
          $type: "blob",
          ref: {
            $link: blobCid,
          },
          mimeType: attachment.mediaType,
          size: Math.floor(attachment.byteSize),
        },
      };

      if (
        Number.isFinite(attachment.width)
        && Number.isFinite(attachment.height)
        && (attachment.width ?? 0) > 0
        && (attachment.height ?? 0) > 0
      ) {
        imageEntry["aspectRatio"] = {
          width: Math.floor(attachment.width!),
          height: Math.floor(attachment.height!),
        };
      }

      return imageEntry;
    })
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .slice(0, AT_MAX_PICTURES);

  return picturesEmbed(imageEntries);
}

export function buildVideoEmbedFromAttachments(
  attachments: readonly CanonicalAttachment[],
): Record<string, unknown> | null {
  const attachment = attachments.find((candidate) =>
    candidate.mediaType.toLowerCase().startsWith("video/"));
  const blobCid = attachment ? attachmentBlobCid(attachment) : null;
  if (!attachment || !blobCid || attachment.byteSize == null || attachment.byteSize < 0) {
    return null;
  }

  const embed: Record<string, unknown> = {
    $type: "app.bsky.embed.video",
    video: {
      $type: "blob",
      ref: {
        $link: blobCid,
      },
      mimeType: attachment.mediaType,
      size: Math.floor(attachment.byteSize),
    },
  };

  const alt = normalizeAltText(attachment.alt);
  if (alt) {
    embed["alt"] = alt;
  }

  if (attachment.presentation === "gif") {
    embed["presentation"] = "gif";
  }

  if (
    Number.isFinite(attachment.width)
    && Number.isFinite(attachment.height)
    && (attachment.width ?? 0) > 0
    && (attachment.height ?? 0) > 0
  ) {
    embed["aspectRatio"] = {
      width: Math.floor(attachment.width!),
      height: Math.floor(attachment.height!),
    };
  }

  return embed;
}

export function toAttachmentMediaHints(
  attachments: readonly CanonicalAttachment[],
): AtAttachmentMediaHint[] {
  return attachments.map((attachment) => ({
    attachmentId: attachment.attachmentId,
    mediaType: attachment.mediaType,
    url: attachment.url ?? null,
    blobCid: attachmentBlobCid(attachment),
    ipfsCid: attachmentIpfsCid(attachment),
    sha256: attachmentSha256(attachment),
    byteSize: attachment.byteSize ?? null,
    duration: attachment.duration ?? null,
    digestMultibase: attachment.digestMultibase ?? null,
    alt: attachment.alt ?? null,
    width: attachment.width ?? null,
    height: attachment.height ?? null,
    focalPoint: attachment.focalPoint ?? null,
    blurhash: attachment.blurhash ?? null,
    presentation: attachment.presentation === "gif" ? "gif" : null,
    captions: attachment.captions ?? null,
  }));
}

export function normalizeAtText(value: string, limit = 3000): string {
  const normalized = value.replace(/\r\n/g, "\n").trim();
  const characters = Array.from(normalized);
  if (characters.length <= limit) {
    return normalized;
  }
  return `${characters.slice(0, Math.max(0, limit - 1)).join("")}…`;
}

const graphemeSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
/** How far back a cut may go to end between two words. */
const WORD_CUT_REACH = 40;

/**
 * A note's text within what app.bsky.feed.post allows: 300 graphemes and 3000 bytes. A longer record is stored, but
 * Bluesky never shows it. Longer text ends between two words with "…", and only the facets still whole are kept.
 */
export function fitAtPostText(
  value: string,
  facets: readonly CanonicalFacet[],
  warnings: CanonicalPostWriteIntent["warnings"],
): { text: string; facets: CanonicalFacet[] } {
  const text = normalizeAtText(value);
  // Every grapheme is at least one UTF-16 unit, and every unit at most three bytes.
  if (text.length <= AT_POST_MAX_GRAPHEMES) return { text, facets: [...facets] };
  const parts = Array.from(graphemeSegmenter.segment(text), (part) => part.segment);
  if (parts.length <= AT_POST_MAX_GRAPHEMES && Buffer.byteLength(text, "utf8") <= AT_POST_MAX_BYTES) {
    return { text, facets: [...facets] };
  }
  const ellipsis = "…";
  let kept = "";
  let bytes = Buffer.byteLength(ellipsis, "utf8");
  for (const part of parts.slice(0, AT_POST_MAX_GRAPHEMES - 1)) {
    bytes += Buffer.byteLength(part, "utf8");
    if (bytes > AT_POST_MAX_BYTES) break;
    kept += part;
  }
  if (!/^\s/u.test(text.slice(kept.length))) {
    const space = kept.search(/\s\S*$/u);
    if (space > 0 && kept.length - space <= WORD_CUT_REACH) kept = kept.slice(0, space);
  }
  // A link or mention that the cut runs through goes as a whole: half an address leads nowhere.
  const through = facets.filter((facet) => facet.start < kept.length && facet.end > kept.length).map((facet) => facet.start);
  if (through.length > 0 && Math.min(...through) > 0) kept = kept.slice(0, Math.min(...through));
  kept = kept.trimEnd();
  warnings.push({
    code: "AT_TEXT_TRUNCATED",
    message: "The text is longer than the 300 graphemes a Bluesky post can have, so it was shortened there.",
    lossiness: "minor",
  });
  return { text: `${kept}${ellipsis}`, facets: facets.filter((facet) => facet.end <= kept.length) };
}

export function parseAtUri(
  atUri: string | null | undefined,
  expectedDid: string,
): { collection: string; rkey: string } | null {
  if (!atUri) {
    return null;
  }

  const match = atUri.match(/^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/);
  if (!match || match[1] !== expectedDid) {
    return null;
  }

  return {
    collection: match[2]!,
    rkey: match[3]!,
  };
}

// ---------------------------------------------------------------------------
// ATProto gate record builders
// ---------------------------------------------------------------------------

/**
 * Build an `app.bsky.feed.threadgate` record that encodes the canonical reply
 * policy.  Returns `null` when the policy is default ("everyone"), so callers
 * can skip emitting the companion record.
 *
 * Lexicon:
 *   allow: []                                          → nobody
 *   allow: [followerRule, mentionRule]                 → followers
 *   allow: [followingRule, mentionRule]                → following
 *   allow: [mentionRule]                               → mentioned
 *
 * ActivityPub's reply limits always let in the people a post mentions (FEP-5624, GoToSocial), so the two
 * audience rules carry mentionRule with them: the same people can reply on both networks.
 */
export function buildThreadgateRecord(
  policy: CanonicalInteractionPolicy | null | undefined,
  postAtUri: string,
  createdAt: string,
): Record<string, unknown> | null {
  const canReply = policy?.canReply ?? "everyone";
  if (canReply === "everyone") {
    return null; // no gate needed for the default
  }

  let allow: Array<Record<string, unknown>>;
  switch (canReply) {
    case "followers":
      allow = [
        { $type: "app.bsky.feed.threadgate#followerRule" },
        { $type: "app.bsky.feed.threadgate#mentionRule" },
      ];
      break;
    case "following":
      allow = [
        { $type: "app.bsky.feed.threadgate#followingRule" },
        { $type: "app.bsky.feed.threadgate#mentionRule" },
      ];
      break;
    case "mentioned":
      allow = [{ $type: "app.bsky.feed.threadgate#mentionRule" }];
      break;
    case "nobody":
      allow = [];
      break;
  }

  return {
    $type: "app.bsky.feed.threadgate",
    post: postAtUri,
    allow,
    createdAt,
  };
}

/**
 * Build an `app.bsky.feed.postgate` record that encodes the canonical quote
 * policy.  Returns `null` when the policy is default ("everyone"), so callers
 * can skip emitting the companion record.
 *
 * Lexicon:
 *   embeddingRules: [{$type: "app.bsky.feed.postgate#disableRule"}] → nobody can quote
 */
export function buildPostgateRecord(
  policy: CanonicalInteractionPolicy | null | undefined,
  postAtUri: string,
  createdAt: string,
): Record<string, unknown> | null {
  const canQuote = policy?.canQuote ?? "everyone";
  if (canQuote === "everyone") {
    return null; // no gate needed for the default
  }

  return {
    $type: "app.bsky.feed.postgate",
    post: postAtUri,
    embeddingRules: [{ $type: "app.bsky.feed.postgate#disableRule" }],
    createdAt,
  };
}

function normalizeHttpUrl(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  return parsed.toString();
}

/** Alt text as a record takes it: a video's is limited to 1,000 characters, a picture's to AT_IMAGE_ALT_MAX. */
export function normalizeAltText(value: string | null | undefined, max = 1000): string {
  const normalized = (value ?? "").trim();
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

// ---------------------------------------------------------------------------
// app.bsky.feed.post#replyRef
// ---------------------------------------------------------------------------

interface ReplyTargetRef {
  canonicalObjectId: string;
  atUri?: string | null;
  cid?: string | null;
  activityPubObjectId?: string | null;
  canonicalUrl?: string | null;
}

export type AtReplyRefResult =
  | { kind: "none" }
  | { kind: "ref"; ref: { root: { uri: string; cid: string }; parent: { uri: string; cid: string } } }
  | { kind: "unresolved"; reason: string };

/**
 * Builds the ATProto reply reference for a post.
 *
 * `parent` is the post being answered; `root` is the first post of the
 * thread. Bluesky files a reply under `root` when it builds a thread, so a
 * reply to a reply must name the real root, not its parent.
 *
 * A reply whose parent has no ATProto copy cannot be placed in any ATProto
 * thread. It returns `unresolved` so the caller sends nothing to ATProto,
 * rather than publishing what would read there as a new top-level post.
 */
export function buildAtReplyRef(
  intent: { inReplyTo?: ReplyTargetRef | null; replyRoot?: ReplyTargetRef | null },
  warnings: CanonicalPostCreateIntent["warnings"],
): AtReplyRefResult {
  const parent = intent.inReplyTo;
  if (!parent) {
    return { kind: "none" };
  }
  if (!parent.atUri || !parent.cid) {
    return {
      kind: "unresolved",
      reason: "The post being replied to has no ATProto copy with a URI and CID, so the reply cannot join its thread there.",
    };
  }

  const parentRef = { uri: parent.atUri, cid: parent.cid };
  const root = intent.replyRoot;
  if (!root || sameReplyTarget(root, parent)) {
    return { kind: "ref", ref: { root: parentRef, parent: parentRef } };
  }
  if (root.atUri && root.cid) {
    return { kind: "ref", ref: { root: { uri: root.atUri, cid: root.cid }, parent: parentRef } };
  }

  warnings.push({
    code: "AT_REPLY_ROOT_UNRESOLVED",
    message: "The thread's first post has no ATProto copy; the reply names its parent as the thread root.",
    lossiness: "minor",
  });
  return { kind: "ref", ref: { root: parentRef, parent: parentRef } };
}

function sameReplyTarget(a: ReplyTargetRef, b: ReplyTargetRef): boolean {
  if (a.atUri && b.atUri) return a.atUri === b.atUri;
  const aId = a.activityPubObjectId ?? a.canonicalObjectId;
  const bId = b.activityPubObjectId ?? b.canonicalObjectId;
  return aId === bId;
}

// ---------------------------------------------------------------------------
// Content safety (author-stated): self-labels and a note's content warning
// ---------------------------------------------------------------------------

/**
 * Writes the post's own safety statement into an app.bsky.feed.post record: self-labels
 * (see chooseAtSelfLabels for which), and on a note a content warning in front of the text
 * in the fixed form "CW: <warning>" + blank line, facets moved to stay on the same words,
 * the whole within 300 graphemes. ATProto has no warning field, so the text is the only
 * place every Bluesky client shows it; the warning is also kept in our own record field so
 * our translator lifts it back exactly. Articles keep their teaser text as it is.
 */
export function applyAtContentSafety(
  record: Record<string, unknown>,
  intent: CanonicalPostWriteIntent,
  hasMedia: boolean,
  warnings: CanonicalPostWriteIntent["warnings"],
): void {
  if (!contentSafetyTranslationEnabled()) return;
  const safety = intent.content.contentSafety;
  if (!safety) return;
  if (intent.content.kind === "note" && safety.contentWarning && typeof record["text"] === "string") {
    const facets = Array.isArray(record["facets"]) ? (record["facets"] as AtFacet[]) : [];
    const result = prependAtContentWarning(record["text"], facets, safety.contentWarning);
    record["text"] = result.text;
    if (result.facets.length > 0) record["facets"] = result.facets;
    else delete record["facets"];
    // Bounded by UTF-16 length and bytes, as the inbound record schema reads it.
    const fieldWarning = boundAtContentWarningField(safety.contentWarning);
    if (fieldWarning) record[ACTIVITYPODS_CONTENT_WARNING_FIELD] = fieldWarning;
    if (result.truncated) {
      warnings.push({
        code: "AT_TEXT_TRUNCATED_FOR_CONTENT_WARNING",
        message: "The content warning and post text exceeded 300 graphemes; the post text was shortened.",
        lossiness: "minor",
      });
    }
  }
  const labels = atSelfLabelsField(chooseAtSelfLabels(safety, hasMedia));
  if (labels) record["labels"] = labels;
}
