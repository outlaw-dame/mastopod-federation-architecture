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
  CanonicalQuotePolicy,
  CanonicalReplyPolicy,
} from "../../canonical/CanonicalIntent.js";
import type { CanonicalFacet, CanonicalLinkPreview } from "../../canonical/CanonicalContent.js";
import type { CanonicalObjectRef } from "../../canonical/CanonicalObjectRef.js";
import type { ActivityPubProjectionCommand } from "../../ports/ProtocolBridgePorts.js";
import { ACTIVITYSTREAMS_CONTEXT, LITEPUB_EMOJI_REACT_CONTEXT, MASTODON_EMOJI_CONTEXT } from "../../../utils/apCustomEmojis.js";
import type { CanonicalContentSafety } from "../../canonical/CanonicalContent.js";
import {
  apSensitiveFromSafety,
  apSummaryFromSafety,
  contentSafetyTranslationEnabled,
} from "../../canonical/CanonicalContentSafety.js";

export const PUBLIC_AUDIENCE = "https://www.w3.org/ns/activitystreams#Public";

const FEP1311_ATTACHMENT_CONTEXT = {
  digestMultibase: "https://w3id.org/security#digestMultibase",
  focalPoint: {
    "@id": "https://joinmastodon.org/ns#focalPoint",
    "@container": "@list",
  },
  blurhash: "http://joinmastodon.org/ns#blurhash",
  // A video to show like a GIF (autoplay, muted, looping). Mastodon ignores it
  // and shows any silent video as "gifv"; our own apps and the Bluesky side read it.
  presentation: "http://activitypods.org/ns/core#presentation",
  // Captions, spelled as PeerTube does.
  subtitleLanguage: "http://schema.org/subtitleLanguage",
  identifier: "http://schema.org/identifier",
  automaticallyGenerated: "https://joinpeertube.org/ns#automaticallyGenerated",
};

/**
 * FEP-044f: Consent-respecting quote posts.
 * FEP-dd4b: Quote posts via Announce with commentary.
 *
 * Includes the primary FEP-044f `quote` property, compatibility aliases
 * (quoteUrl, quoteUri, _misskey_quote), the QuoteAuthorization/QuoteRequest
 * type declarations, and the GoToSocial interaction policy vocabulary for
 * advertising `canQuote` policies on all published objects.
 */
/**
 * FEP-f228: Conversation context history.
 *
 * `contextHistory` is the ordered activity-history collection parallel to the
 * FEP-2931 context posts collection.  It is not defined in the ActivityStreams
 * vocabulary, so we declare it here as a JSON-LD term so that processors can
 * expand it to the canonical IRI.
 */
const FEP_F228_CONTEXT_HISTORY_CONTEXT: Record<string, unknown> = {
  contextHistory: {
    "@id": "https://w3id.org/fep/f228#contextHistory",
    "@type": "@id",
  },
};

/**
 * FEP-044f: Consent-respecting quote posts.
 * FEP-dd4b: Quote posts via Announce with commentary.
 *
 * Includes the primary FEP-044f `quote` property, compatibility aliases
 * (quoteUrl, quoteUri, _misskey_quote), the QuoteAuthorization/QuoteRequest
 * type declarations, and the GoToSocial interaction policy vocabulary for
 * advertising `canQuote` policies on all published objects.
 */
const FEP044F_QUOTE_CONTEXT: Record<string, unknown> = {
  // FEP-044f primary terms
  quote: {
    "@id": "https://w3id.org/fep/044f#quote",
    "@type": "@id",
  },
  quoteAuthorization: {
    "@id": "https://w3id.org/fep/044f#quoteAuthorization",
    "@type": "@id",
  },
  QuoteAuthorization: "https://w3id.org/fep/044f#QuoteAuthorization",
  QuoteRequest: "https://w3id.org/fep/044f#QuoteRequest",
  // Compatibility aliases (FEP-044f §Compatibility with other quote implementations)
  quoteUri: "http://fedibird.com/ns#quoteUri",
  _misskey_quote: "https://misskey-hub.net/ns/#_misskey_quote",
  // GoToSocial interaction policy vocabulary
  gts: "https://gotosocial.org/ns#",
  interactionPolicy: {
    "@id": "https://gotosocial.org/ns#interactionPolicy",
    "@type": "@id",
  },
  canReply: {
    "@id": "https://gotosocial.org/ns#canReply",
    "@type": "@id",
  },
  canQuote: {
    "@id": "https://gotosocial.org/ns#canQuote",
    "@type": "@id",
  },
  automaticApproval: {
    "@id": "https://gotosocial.org/ns#automaticApproval",
    "@type": "@id",
  },
  manualApproval: {
    "@id": "https://gotosocial.org/ns#manualApproval",
    "@type": "@id",
  },
  // GoToSocial interaction object properties (used in QuoteAuthorization/QuoteRequest)
  interactingObject: {
    "@id": "https://gotosocial.org/ns#interactingObject",
    "@type": "@id",
  },
  interactionTarget: {
    "@id": "https://gotosocial.org/ns#interactionTarget",
    "@type": "@id",
  },
};

type CanonicalPostIntent =
  | CanonicalPostCreateIntent
  | CanonicalPostEditIntent
  | CanonicalPostDeleteIntent
  | CanonicalPostInteractionPolicyUpdateIntent
  | CanonicalPollCreateIntent
  | CanonicalPollEditIntent
  | CanonicalPollDeleteIntent
  | CanonicalPollVoteAddIntent;

/** `sensitive` is not in the ActivityStreams context document; Mastodon and others use as:sensitive. */
const AS_SENSITIVE_CONTEXT: Record<string, unknown> = { sensitive: "as:sensitive" };

export function buildApActivityContext(
  options: {
    includeCustomEmojis?: boolean;
    includeEmojiReact?: boolean;
    includeSensitive?: boolean;
  } = {},
): Array<string | Record<string, unknown>> {
  return [
    ACTIVITYSTREAMS_CONTEXT,
    FEP1311_ATTACHMENT_CONTEXT,
    FEP_F228_CONTEXT_HISTORY_CONTEXT,
    FEP044F_QUOTE_CONTEXT,
    ...(options.includeCustomEmojis ? [MASTODON_EMOJI_CONTEXT] : []),
    ...(options.includeEmojiReact ? [LITEPUB_EMOJI_REACT_CONTEXT] : []),
    ...(options.includeSensitive ? [AS_SENSITIVE_CONTEXT] : []),
  ];
}

/**
 * The post's own safety statement on an ActivityPub object: `sensitive: true` when the
 * author marked it or it carries an adult or graphic self-label, and on a Note a `summary`
 * (Mastodon's content warning) from the warning, or naming the labels when there is no
 * written warning. An Article's summary stays its teaser. Returns whether `sensitive` was set.
 */
export function applyApContentSafety(
  object: Record<string, unknown>,
  kind: string,
  safety: CanonicalContentSafety | null | undefined,
): boolean {
  if (!safety || !contentSafetyTranslationEnabled()) return false;
  const sensitive = apSensitiveFromSafety(safety);
  if (sensitive) object["sensitive"] = true;
  if (kind === "note" && typeof object["summary"] !== "string") {
    const summary = apSummaryFromSafety(safety);
    if (summary) object["summary"] = summary;
  }
  return sensitive;
}

/**
 * A Bluesky post's link can live only in its card: the Bluesky app takes a pasted link out of the text once
 * the card is made. ActivityPub servers such as Mastodon build their own preview from links in the text and
 * ignore a Link attachment, so the card's link is added to the end of the text when the post doesn't already
 * carry it. Only for posts that come from ATProto; a post written here keeps its text as written.
 */
/**
 * Turns Bluesky link facets into anchors in the rendered HTML. Bluesky text
 * carries links only as facets, and Mastodon makes links clickable and builds
 * previews only from <a> elements in the content. Each link's text is found
 * in order, outside existing anchors, so block splitting doesn't matter.
 */
export function withFacetLinksInContent(html: string, intent: CanonicalPostIntent): string {
  if (intent.provenance.originProtocol !== "atproto") return html;
  if (!("content" in intent)) return html;
  const plaintext = intent.content.plaintext ?? "";
  const links = (intent.content.facets ?? [])
    .filter((facet): facet is Extract<CanonicalFacet, { type: "link" }> => facet.type === "link")
    .filter((facet) => Number.isInteger(facet.start) && Number.isInteger(facet.end)
      && facet.start >= 0 && facet.end > facet.start && facet.end <= plaintext.length)
    .sort((a, b) => a.start - b.start)
    .map((facet) => ({ href: normalizeHttpUrl(facet.url), label: plaintext.slice(facet.start, facet.end).trim() }))
    .filter((link): link is { href: string; label: string } => !!link.href && link.label.length > 0);
  if (links.length === 0) return html;

  const segments = html.match(/<[^>]+>|[^<]+/g) ?? [];
  let next = 0;
  let insideAnchor = 0;
  for (let i = 0; i < segments.length && next < links.length; i += 1) {
    const segment = segments[i]!;
    if (segment.startsWith("<")) {
      if (/^<a[\s>]/i.test(segment)) insideAnchor += 1;
      else if (/^<\/a\s*>/i.test(segment)) insideAnchor = Math.max(0, insideAnchor - 1);
      continue;
    }
    if (insideAnchor > 0) continue;
    let rendered = "";
    let rest = segment;
    while (next < links.length) {
      const link = links[next]!;
      const needle = escapeHtml(link.label);
      const at = rest.indexOf(needle);
      if (at < 0) break;
      rendered += `${rest.slice(0, at)}<a href="${escapeHtml(link.href)}" rel="nofollow noopener noreferrer" target="_blank">${needle}</a>`;
      rest = rest.slice(at + needle.length);
      next += 1;
    }
    segments[i] = rendered + rest;
  }
  return segments.join("");
}

export function withCardLinkInContent(html: string, intent: CanonicalPostIntent): string {
  if (intent.provenance.originProtocol !== "atproto") return html;
  if (!("content" in intent) || intent.content.kind !== "note") return html;
  const href = normalizeHttpUrl(intent.content.linkPreview?.uri);
  if (!href) return html;
  const raw = intent.content.linkPreview?.uri ?? "";
  const linkedInFacets = (intent.content.facets ?? []).some(
    (facet) => facet.type === "link" && normalizeHttpUrl((facet as { url?: string }).url) === href,
  );
  if (linkedInFacets || html.includes(escapeHtml(href)) || (raw && html.includes(escapeHtml(raw)))) return html;
  const escaped = escapeHtml(href);
  return `${html}<p><a href="${escaped}" rel="nofollow noopener noreferrer" target="_blank">${escaped}</a></p>`;
}

export function buildPostMetadata(intent: CanonicalPostIntent) {
  const noteLinkPreviewUrl =
    "content" in intent &&
    intent.content.kind === "note" &&
    typeof intent.content.linkPreview?.uri === "string"
      ? normalizeHttpUrl(intent.content.linkPreview.uri)
      : null;

  return {
    canonicalIntentId: intent.canonicalIntentId,
    sourceProtocol: intent.sourceProtocol,
    provenance: intent.provenance,
    ...(noteLinkPreviewUrl
      ? {
          activityPubHints: {
            noteLinkPreviewUrls: [noteLinkPreviewUrl],
          },
        }
      : {}),
  };
}

export function apTargetTopic(intent: CanonicalPostIntent): ActivityPubProjectionCommand["targetTopic"] {
  return intent.provenance.originProtocol === "atproto" ? "ap.atproto-ingress.v1" : "ap.outbound.v1";
}

export function resolveApObjectId(ref: CanonicalObjectRef): string {
  return toApIri(ref.activityPubObjectId ?? ref.canonicalUrl ?? ref.atUri ?? ref.canonicalObjectId);
}

export function resolveOptionalApObjectId(ref: CanonicalObjectRef | null | undefined): string | null {
  if (!ref) {
    return null;
  }

  return resolveApObjectId(ref);
}

/**
 * Derive FEP-f228 conversation collection URIs.
 *
 * - `context` points to the conversation post collection.
 * - `contextHistory` points to the activity history collection for the same conversation.
 */
export function deriveConversationCollectionUris(
  objectId: string,
  replyRootId: string | null,
): { context: string; contextHistory: string } {
  const rootId = sanitizeConversationRootId(replyRootId ?? objectId);
  return {
    context: `${rootId}/context`,
    contextHistory: `${rootId}/context/history`,
  };
}

function sanitizeConversationRootId(value: string): string {
  try {
    const parsed = new URL(value);
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return value.replace(/#.*$/, "").replace(/\/$/, "");
  }
}

export function buildApLinkPreviewIcon(
  linkPreview: CanonicalLinkPreview | null | undefined,
): Record<string, unknown> | null {
  const url = normalizeHttpUrl(linkPreview?.thumbUrl);
  if (!url) {
    return null;
  }

  const title = typeof linkPreview?.title === "string" ? linkPreview.title.trim() : "";
  return {
    type: "Image",
    url,
    ...(title ? { name: title.slice(0, 300) } : {}),
  };
}

function buildApLinkPreviewAttribution(
  linkPreview: CanonicalLinkPreview | null | undefined,
): Record<string, unknown> | null {
  const previewAuthors = Array.isArray(linkPreview?.authors)
    ? linkPreview.authors.filter((author) => author && typeof author.name === "string" && author.name.trim().length > 0)
    : [];
  const primaryAuthor = previewAuthors[0];
  const fallbackName = typeof linkPreview?.authorName === "string" ? linkPreview.authorName.trim() : "";
  const fallbackUrl = normalizeHttpUrl(linkPreview?.authorUrl);
  const authorName = primaryAuthor?.name?.trim() || fallbackName;
  const authorUrl = normalizeHttpUrl(primaryAuthor?.url) ?? fallbackUrl;
  const authorAvatarUrl = normalizeHttpUrl(primaryAuthor?.account?.avatarUrl);

  if (!authorName) {
    return null;
  }

  return {
    type: "Person",
    name: authorName.slice(0, 300),
    ...(authorUrl ? { url: authorUrl } : {}),
    ...(authorAvatarUrl
      ? {
          icon: {
            type: "Image",
            url: authorAvatarUrl,
          },
        }
      : {}),
  };
}

export function buildApLinkPreviewPreview(
  linkPreview: CanonicalLinkPreview | null | undefined,
): Record<string, unknown> | null {
  const url = normalizeHttpUrl(linkPreview?.uri);
  const title = typeof linkPreview?.title === "string" ? linkPreview.title.trim() : "";
  if (!url || !title) {
    return null;
  }

  const description = typeof linkPreview?.description === "string"
    ? linkPreview.description.trim()
    : "";
  const image = buildApLinkPreviewIcon(linkPreview);
  const attributedTo = buildApLinkPreviewAttribution(linkPreview);

  return {
    type: "Article",
    name: title.slice(0, 300),
    ...(description ? { summary: description.slice(0, 1000) } : {}),
    ...(image ? { image } : {}),
    ...(attributedTo ? { attributedTo } : {}),
  };
}

export function buildApLinkPreviewAttachment(
  linkPreview: CanonicalLinkPreview | null | undefined,
): Record<string, unknown> | null {
  const href = normalizeHttpUrl(linkPreview?.uri);
  const title = typeof linkPreview?.title === "string" ? linkPreview.title.trim() : "";
  if (!href || !title) {
    return null;
  }

  const description = typeof linkPreview?.description === "string"
    ? linkPreview.description.trim()
    : "";
  const icon = buildApLinkPreviewIcon(linkPreview);
  const preview = buildApLinkPreviewPreview(linkPreview);

  return {
    type: "Link",
    mediaType: "text/html",
    href,
    name: title.slice(0, 300),
    ...(description ? { summary: description.slice(0, 1000) } : {}),
    ...(icon ? { icon } : {}),
    ...(preview ? { preview } : {}),
  };
}

export function buildApArticlePreview(
  options: {
    title?: string | null;
    summary?: string | null;
    linkPreview?: CanonicalLinkPreview | null;
    attributedTo?: string | null;
    published?: string | null;
    updated?: string | null;
    tag?: Array<Record<string, unknown>> | null;
  },
): Record<string, unknown> | null {
  const titleText = normalizePreviewText(options.title);
  const summaryText = normalizePreviewText(options.summary);
  if (!titleText && !summaryText) {
    return null;
  }

  const contentParts: string[] = [];
  if (titleText) {
    contentParts.push(`<p><strong>${escapeHtml(titleText)}</strong></p>`);
  }
  if (summaryText) {
    contentParts.push(`<p>${escapeHtml(summaryText)}</p>`);
  }

  const preview: Record<string, unknown> = {
    type: "Note",
    content: contentParts.join(""),
  };

  const icon = buildApLinkPreviewIcon(options.linkPreview);
  if (icon) {
    preview["attachment"] = [icon];
  }
  if (options.attributedTo) {
    preview["attributedTo"] = options.attributedTo;
  }
  if (options.published) {
    preview["published"] = options.published;
  }
  if (options.updated) {
    preview["updated"] = options.updated;
  }
  if (Array.isArray(options.tag) && options.tag.length > 0) {
    preview["tag"] = options.tag;
  }

  return preview;
}

export function toApIri(value: string): string {
  return /^https?:\/\//.test(value) || value.startsWith("urn:") ? value : `urn:canonical:${encodeURIComponent(value)}`;
}

// ---------------------------------------------------------------------------
// AP interaction policy projection (GoToSocial vocabulary)
// ---------------------------------------------------------------------------

/**
 * Project a canonical interaction policy to the ActivityPub `interactionPolicy`
 * object (GoToSocial vocabulary, used by GTS and advertised on all published
 * Note/Article objects).
 *
 * Encoding rules (`others` are the accounts the post mentions, who may always answer):
 *   canReply "everyone"  → { automaticApproval: PUBLIC }
 *   canReply "followers" → { automaticApproval: [actorId, "${actorId}/followers", ...others] }
 *   canReply "following" → { automaticApproval: [actorId, "${actorId}/following", ...others] }
 *   canReply "mentioned" → { automaticApproval: [actorId, ...others] }
 *   canReply "nobody"    → { automaticApproval: [actorId] }
 *   canQuote "everyone"  → { automaticApproval: PUBLIC }
 *   canQuote "nobody"    → { automaticApproval: [actorId] }
 *
 * An empty `canReply` would mean anyone, so the author is always named.
 */
export function buildApInteractionPolicy(
  policy: CanonicalInteractionPolicy | null | undefined,
  actorId: string,
  mentioned: readonly string[] = [],
): Record<string, unknown> {
  const canReply = buildApReplyApproval(policy?.canReply ?? "everyone", actorId, mentioned);
  const canQuote = buildApQuoteApproval(policy?.canQuote ?? "everyone", actorId);
  return { canReply, canQuote };
}

function buildApReplyApproval(
  canReply: CanonicalReplyPolicy,
  actorId: string,
  mentioned: readonly string[],
): Record<string, unknown> {
  const others = mentioned.filter((iri) => iri !== actorId);
  switch (canReply) {
    case "everyone":
      return { automaticApproval: PUBLIC_AUDIENCE };
    case "followers":
    case "following":
      return { automaticApproval: [actorId, `${actorId}/${canReply}`, ...others] };
    case "mentioned":
      return { automaticApproval: [actorId, ...others] };
    case "nobody":
      return { automaticApproval: [actorId] };
  }
}

function buildApQuoteApproval(canQuote: CanonicalQuotePolicy, actorId: string): Record<string, unknown> {
  return { automaticApproval: canQuote === "everyone" ? PUBLIC_AUDIENCE : [actorId] };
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

function normalizePreviewText(value: string | null | undefined): string {
  if (typeof value !== "string") {
    return "";
  }

  return value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 1000);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
