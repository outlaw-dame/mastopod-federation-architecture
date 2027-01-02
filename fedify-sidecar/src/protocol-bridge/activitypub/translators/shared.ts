import { normalizeSha256Hex, sha256HexFromDigestMultibase, sha256HexToDigestMultibase } from "../../canonical/CanonicalMedia.js";
import { z } from "zod";
import type {
  CanonicalAttachment,
  CanonicalCaptions,
  CanonicalContentKind,
  CanonicalFacet,
  CanonicalLinkPreview,
} from "../../canonical/CanonicalContent.js";
import type {
  CanonicalInteractionPolicy,
  CanonicalPostCreateIntent,
  CanonicalPostDeleteIntent,
  CanonicalPostEditIntent,
  CanonicalProfileUpdateIntent,
  CanonicalQuotePolicy,
  CanonicalReplyPolicy,
} from "../../canonical/CanonicalIntent.js";
import type { CanonicalProvenance } from "../../canonical/CanonicalEnvelope.js";
import { buildCanonicalIntentId } from "../../idempotency/CanonicalIntentIdBuilder.js";
import type { TranslationContext } from "../../ports/ProtocolBridgePorts.js";
import { htmlToCanonicalBlocks } from "../../text/HtmlToCanonicalBlocks.js";
import { languageOfApObject } from "../../text/PostLanguage.js";
import { normalizeHashtag } from "../../../utils/hashtags.js";
import { fetchOpenGraph } from "../../../utils/opengraph.js";
import { cleanText } from "../../../utils/textSanitize.js";
import { keepCardImage, releaseCardImages } from "../../runtime/CardImagePins.js";
import { collectApCustomEmojis } from "../../../utils/apCustomEmojis.js";
import { contentSafetyFromApObject } from "../../canonical/CanonicalContentSafety.js";

const actorSchema = z.union([
  z.string().min(1),
  z.object({
    id: z.string().min(1),
  }).passthrough(),
]);

const bridgeSchema = z.object({
  originProtocol: z.enum(["activitypub", "atproto"]),
  originEventId: z.string().min(1),
  originAccountId: z.string().optional(),
  mirroredFromCanonicalIntentId: z.string().optional().nullable(),
  projectionMode: z.enum(["native", "mirrored"]).optional(),
}).optional();

const createActivitySchema = z.object({
  id: z.string().min(1),
  type: z.literal("Create"),
  actor: actorSchema,
  published: z.string().optional(),
  bridge: bridgeSchema,
  object: z.record(z.string(), z.unknown()),
});

const updateActivitySchema = z.object({
  id: z.string().min(1),
  type: z.literal("Update"),
  actor: actorSchema,
  published: z.string().optional(),
  bridge: bridgeSchema,
  object: z.record(z.string(), z.unknown()),
});

const deleteActivitySchema = z.object({
  id: z.string().min(1),
  type: z.literal("Delete"),
  actor: actorSchema,
  published: z.string().optional(),
  to: z.unknown().optional(),
  cc: z.unknown().optional(),
  bridge: bridgeSchema,
  object: z.unknown(),
});

const PUBLIC_AUDIENCE = "https://www.w3.org/ns/activitystreams#Public";
const AP_OBJECT_LINK_MEDIA_TYPE = "application/ld+json; profile=\"https://www.w3.org/ns/activitystreams\"";
const AP_OBJECT_LINK_MEDIA_TYPE_EQUIVALENT = "application/activity+json";
const INLINE_HASHTAG_SCAN_RE =
  /[#＃]([\p{L}\p{M}\p{N}\p{Pc}\u00B7\u30FB\u200C]+)/gu;

type ParsedCreateActivity = z.infer<typeof createActivitySchema>;
type ParsedUpdateActivity = z.infer<typeof updateActivitySchema>;
type ParsedDeleteActivity = z.infer<typeof deleteActivitySchema>;
type ParsedPostActivity = Pick<ParsedCreateActivity, "id" | "actor" | "published" | "bridge" | "object">;

export function supportsCreateActivity(input: unknown, objectType: "Note" | "Article"): boolean {
  const parsed = createActivitySchema.safeParse(input);
  if (!parsed.success) {
    return false;
  }

  return getObjectType(parsed.data.object) === objectType;
}

export async function translateCreateActivity(
  input: unknown,
  ctx: TranslationContext,
  objectType: "Note" | "Article",
): Promise<CanonicalPostCreateIntent | null> {
  const parsed = createActivitySchema.safeParse(input);
  if (!parsed.success) {
    return null;
  }

  if (getObjectType(parsed.data.object) !== objectType) {
    return null;
  }

  return buildCanonicalPostIntent(parsed.data, ctx, objectType === "Article" ? "article" : "note");
}

export function supportsUpdateActivity(input: unknown, objectType: "Note" | "Article"): boolean {
  const parsed = updateActivitySchema.safeParse(input);
  if (!parsed.success) {
    return false;
  }

  return getObjectType(parsed.data.object) === objectType;
}

export async function translateUpdateActivity(
  input: unknown,
  ctx: TranslationContext,
  objectType: "Note" | "Article",
): Promise<CanonicalPostEditIntent | null> {
  const parsed = updateActivitySchema.safeParse(input);
  if (!parsed.success || getObjectType(parsed.data.object) !== objectType) {
    return null;
  }

  return buildCanonicalPostEditIntent(parsed.data, ctx, objectType === "Article" ? "article" : "note");
}

export function supportsDeleteActivity(input: unknown): boolean {
  const parsed = deleteActivitySchema.safeParse(input);
  if (!parsed.success) {
    return false;
  }

  const objectType = getObjectType(asObject(parsed.data.object));
  return !objectType || objectType === "Note" || objectType === "Article";
}

export async function translateDeleteActivity(
  input: unknown,
  ctx: TranslationContext,
): Promise<CanonicalPostDeleteIntent | null> {
  const parsed = deleteActivitySchema.safeParse(input);
  if (!parsed.success) {
    return null;
  }

  const object = asObject(parsed.data.object);
  const objectType = getObjectType(object);
  if (objectType && objectType !== "Note" && objectType !== "Article") {
    return null;
  }

  const now = (ctx.now ?? (() => new Date()))();
  const actorId = getActorId(parsed.data.actor);
  const targetId = extractId(parsed.data.object) ?? extractFirstUrl(parsed.data.object);
  if (!targetId) {
    return null;
  }

  const objectRef = await ctx.resolveObjectRef({
    canonicalObjectId: targetId,
    activityPubObjectId: /^https?:\/\//.test(targetId) ? targetId : null,
    canonicalUrl: extractFirstUrl(object?.["url"]) ?? (/^https?:\/\//.test(targetId) ? targetId : null),
  });

  // A Pod deletes one of its own starter packs with a Delete whose object is the bare pack URI. A pack is not a
  // post: its ATProto form is written by the starter-pack sync (at-adapter/starterpacks), not by this bridge, so
  // the Delete has nothing to project here. Both signals must hold, so a real post delete is never dropped: the
  // object sits in the actor's own starter-packs container, and no post was ever projected for it (no AT alias).
  if (!objectType && isOwnStarterPackUri(actorId, targetId) && !objectRef.atUri) {
    return null;
  }

  // Our own post is gone: its card images are no longer held (a no-op for
  // posts whose cards were never kept here).
  if (ctx.fetchLinkPreviews !== false) releaseCardImages(ctx, targetId);

  const sourceAccountRef = await ctx.resolveActorRef({ activityPubActorUri: actorId });

  const draft: Omit<CanonicalPostDeleteIntent, "canonicalIntentId"> = {
    kind: "PostDelete",
    sourceProtocol: "activitypub",
    sourceEventId: parsed.data.id,
    sourceAccountRef,
    createdAt: parsed.data.published ?? now.toISOString(),
    observedAt: now.toISOString(),
    visibility: deriveAudience(parsed.data.to, parsed.data.cc),
    provenance: toProvenance(parsed.data.bridge, parsed.data.id, sourceAccountRef.canonicalAccountId ?? null),
    warnings: [],
    object: objectRef,
  };

  return {
    ...draft,
    canonicalIntentId: buildCanonicalIntentId(draft),
  };
}

/**
 * Whether `objectId` is a starter pack in the actor's own Pod container (`<actor>/data/starter-packs/<id>`), on the
 * actor's own origin. ActivityPods keeps each account's starter packs there.
 */
export function isOwnStarterPackUri(actorId: string, objectId: string): boolean {
  let actor: URL;
  let object: URL;
  try {
    actor = new URL(actorId);
    object = new URL(objectId);
  } catch {
    return false;
  }
  if (actor.protocol !== "https:" && actor.protocol !== "http:") return false;
  if (object.origin !== actor.origin || object.search || object.hash) return false;
  const container = `${actor.pathname.replace(/\/+$/, "")}/data/starter-packs/`;
  if (!object.pathname.startsWith(container)) return false;
  const rest = object.pathname.slice(container.length);
  return rest.length > 0 && !rest.includes("/");
}

export function supportsProfileUpdateActivity(input: unknown): boolean {
  const parsed = updateActivitySchema.safeParse(input);
  return parsed.success && getObjectType(parsed.data.object) === "Person";
}

export async function translateProfileUpdateActivity(
  input: unknown,
  ctx: TranslationContext,
): Promise<CanonicalProfileUpdateIntent | null> {
  const parsed = updateActivitySchema.safeParse(input);
  if (!parsed.success || getObjectType(parsed.data.object) !== "Person") {
    return null;
  }

  const now = (ctx.now ?? (() => new Date()))();
  const actorId = getActorId(parsed.data.actor);
  const summaryHtml = asString(parsed.data.object["summary"]) ?? "";
  const { plaintext, blocks, warning } = htmlToCanonicalBlocks(summaryHtml);
  const sourceAccountRef = await ctx.resolveActorRef({ activityPubActorUri: actorId });
  const tagFacets = await buildTagFacets(plaintext, parsed.data.object["tag"], ctx);
  const customEmojis = collectApCustomEmojis(parsed.data.object["tag"], {
    referencedText: [summaryHtml, asString(parsed.data.object["name"])],
    fallbackDomain: actorId,
  });
  const inlineFacets = buildInlineLinkAndTagFacets(plaintext);
  const attachments = [
    ...buildAttachments(parsed.data.object["icon"], `${actorId}:icon`)
      .map((attachment) => ({ ...attachment, role: "avatar" as const })),
    ...buildAttachments(parsed.data.object["image"], `${actorId}:image`)
      .map((attachment) => ({ ...attachment, role: "banner" as const })),
  ];
  const draft: Omit<CanonicalProfileUpdateIntent, "canonicalIntentId"> = {
    kind: "ProfileUpdate",
    sourceProtocol: "activitypub",
    sourceEventId: parsed.data.id,
    sourceAccountRef,
    createdAt:
      asString(parsed.data.object["updated"])
      ?? parsed.data.published
      ?? now.toISOString(),
    observedAt: now.toISOString(),
    visibility: deriveAudience(parsed.data.object["to"], parsed.data.object["cc"]),
    provenance: toProvenance(parsed.data.bridge, parsed.data.id, sourceAccountRef.canonicalAccountId ?? null),
    warnings: warning
      ? [{ code: "AP_HTML_NORMALIZED", message: warning, lossiness: "minor" }]
      : [],
    content: {
      kind: "profile",
      title: asString(parsed.data.object["name"]) ?? null,
      summary: null,
      plaintext,
      html: summaryHtml || null,
      language: null,
      blocks,
      facets: mergeFacets(tagFacets, inlineFacets),
      customEmojis,
      attachments,
      externalUrl: extractFirstUrl(parsed.data.object["url"]) ?? actorId,
    },
  };

  return {
    ...draft,
    canonicalIntentId: buildCanonicalIntentId(draft),
  };
}

/** `sensitive` / `nsfw` and a Note's `summary` (its content warning), when the author set any. */
function contentSafetyPart(
  object: Record<string, unknown>,
  contentKind: CanonicalContentKind,
): { contentSafety?: NonNullable<ReturnType<typeof contentSafetyFromApObject>> } {
  const contentSafety = contentSafetyFromApObject(object, contentKind);
  return contentSafety ? { contentSafety } : {};
}

async function buildCanonicalPostIntent(
  activity: ParsedPostActivity,
  ctx: TranslationContext,
  contentKind: CanonicalContentKind,
): Promise<CanonicalPostCreateIntent> {
  const now = (ctx.now ?? (() => new Date()))();
  const actorId = getActorId(activity.actor);
  const objectId = asString(activity.object["id"]) ?? activity.id;
  const objectUrl = extractFirstUrl(activity.object["url"]) ?? objectId;
  const objectContent = asString(activity.object["content"]) ?? "";
  const objectPublished = asString(activity.object["published"]) ?? activity.published ?? now.toISOString();
  const objectSummary = asString(activity.object["summary"]);
  const objectTitle = asString(activity.object["name"]);
  const { plaintext, blocks, warning } = htmlToCanonicalBlocks(objectContent);
  const sourceAccountRef = await ctx.resolveActorRef({ activityPubActorUri: actorId });
  const objectRef = await ctx.resolveObjectRef({
    canonicalObjectId: objectId,
    activityPubObjectId: objectId,
    canonicalUrl: objectUrl,
  });
  const inReplyTo = await resolveOptionalObjectRef(activity.object["inReplyTo"], ctx);
  // FEP-7888 / FEP-2931: derive the thread root from the AP `context` property.
  // The context collection URI typically follows the pattern `{rootId}/context`;
  // stripping that suffix gives us the canonical root object ID.
  const replyRoot = await resolveApContextAsReplyRoot(activity.object["context"], inReplyTo, ctx);
  // FEP-7888 §"Keeping relevant entities in the loop": if the context was an
  // inline Collection object carrying an `attributedTo`, capture it so the
  // projector can CC the context owner on outbound activities.
  const contextAttributedTo = extractContextAttributedTo(activity.object["context"]);
  const quoteOf = await resolveOptionalQuoteRef(activity.object, ctx);
  const interactionPolicy = parseApInteractionPolicy(activity.object, actorId);
  const tagFacets = await buildTagFacets(plaintext, activity.object["tag"], ctx);
  const customEmojis = collectApCustomEmojis(activity.object["tag"], {
    referencedText: [objectContent, objectSummary, objectTitle],
    fallbackDomain: objectId,
  });
  const inlineFacets = buildInlineLinkAndTagFacets(plaintext);
  const attachments = buildAttachments(activity.object["attachment"], objectId);
  const visibility = deriveAudience(activity.object["to"], activity.object["cc"]);
  const provenance = toProvenance(activity.bridge, activity.id, sourceAccountRef.canonicalAccountId ?? null);
  const mergedFacets = mergeFacets(tagFacets, inlineFacets);
  const linkPreview = await resolvePrimaryLinkPreview(
    contentKind,
    objectUrl,
    mergedFacets,
    activity.object["attachment"],
    ctx.fetchLinkPreviews !== false,
    ctx,
    objectId,
    [sourceAccountRef.activityPubActorUri, sourceAccountRef.did],
  );

  const draft: Omit<CanonicalPostCreateIntent, "canonicalIntentId"> = {
    kind: "PostCreate",
    sourceProtocol: "activitypub",
    sourceEventId: activity.id,
    sourceAccountRef,
    createdAt: objectPublished,
    observedAt: now.toISOString(),
    visibility,
    provenance,
    warnings: warning
      ? [{ code: "AP_HTML_NORMALIZED", message: warning, lossiness: "minor" }]
      : [],
    object: objectRef,
    inReplyTo,
    replyRoot,
    ...(contextAttributedTo ? { contextAttributedTo } : {}),
    quoteOf,
    interactionPolicy,
    content: {
      kind: contentKind,
      title: objectTitle ?? null,
      summary: objectSummary ?? null,
      plaintext,
      html: objectContent || null,
      language: languageOfApObject(activity.object),
      blocks,
      facets: mergedFacets,
      customEmojis,
      attachments,
      externalUrl: objectUrl,
      linkPreview,
      ...contentSafetyPart(activity.object, contentKind),
    },
  };

  return {
    ...draft,
    canonicalIntentId: buildCanonicalIntentId(draft),
  };
}

async function buildCanonicalPostEditIntent(
  activity: ParsedUpdateActivity,
  ctx: TranslationContext,
  contentKind: CanonicalContentKind,
): Promise<CanonicalPostEditIntent> {
  const now = (ctx.now ?? (() => new Date()))();
  const actorId = getActorId(activity.actor);
  const objectId = asString(activity.object["id"]) ?? activity.id;
  const objectUrl = extractFirstUrl(activity.object["url"]) ?? objectId;
  const objectContent = asString(activity.object["content"]) ?? "";
  // An edit keeps the post's original publish time as createdAt (ATProto locks a post's
  // createdAt); the edit's own time is editedAt.
  const objectPublished = asString(activity.object["published"]);
  const objectEditedAt =
    asString(activity.object["updated"])
    ?? activity.published
    ?? now.toISOString();
  const objectCreatedAt = objectPublished ?? objectEditedAt;
  const objectSummary = asString(activity.object["summary"]);
  const objectTitle = asString(activity.object["name"]);
  const { plaintext, blocks, warning } = htmlToCanonicalBlocks(objectContent);
  const sourceAccountRef = await ctx.resolveActorRef({ activityPubActorUri: actorId });
  const objectRef = await ctx.resolveObjectRef({
    canonicalObjectId: objectId,
    activityPubObjectId: objectId,
    canonicalUrl: objectUrl,
  });
  const inReplyTo = await resolveOptionalObjectRef(activity.object["inReplyTo"], ctx);
  // FEP-7888 / FEP-2931: derive thread root from the AP `context` property.
  const replyRoot = await resolveApContextAsReplyRoot(activity.object["context"], inReplyTo, ctx);
  const contextAttributedTo = extractContextAttributedTo(activity.object["context"]);
  const quoteOf = await resolveOptionalQuoteRef(activity.object, ctx);
  const interactionPolicy = parseApInteractionPolicy(activity.object, actorId);
  const tagFacets = await buildTagFacets(plaintext, activity.object["tag"], ctx);
  const customEmojis = collectApCustomEmojis(activity.object["tag"], {
    referencedText: [objectContent, objectSummary, objectTitle],
    fallbackDomain: objectId,
  });
  const inlineFacets = buildInlineLinkAndTagFacets(plaintext);
  const attachments = buildAttachments(activity.object["attachment"], objectId);
  const visibility = deriveAudience(activity.object["to"], activity.object["cc"]);
  const provenance = toProvenance(activity.bridge, activity.id, sourceAccountRef.canonicalAccountId ?? null);
  const mergedFacets = mergeFacets(tagFacets, inlineFacets);
  const linkPreview = await resolvePrimaryLinkPreview(
    contentKind,
    objectUrl,
    mergedFacets,
    activity.object["attachment"],
    ctx.fetchLinkPreviews !== false,
    ctx,
    objectId,
    [sourceAccountRef.activityPubActorUri, sourceAccountRef.did],
  );

  const draft: Omit<CanonicalPostEditIntent, "canonicalIntentId"> = {
    kind: "PostEdit",
    sourceProtocol: "activitypub",
    sourceEventId: activity.id,
    sourceAccountRef,
    createdAt: objectCreatedAt,
    editedAt: objectEditedAt,
    observedAt: now.toISOString(),
    visibility,
    provenance,
    warnings: warning
      ? [{ code: "AP_HTML_NORMALIZED", message: warning, lossiness: "minor" }]
      : [],
    object: objectRef,
    inReplyTo,
    replyRoot,
    ...(contextAttributedTo ? { contextAttributedTo } : {}),
    quoteOf,
    interactionPolicy,
    content: {
      kind: contentKind,
      title: objectTitle ?? null,
      summary: objectSummary ?? null,
      plaintext,
      html: objectContent || null,
      language: languageOfApObject(activity.object),
      blocks,
      facets: mergedFacets,
      customEmojis,
      attachments,
      externalUrl: objectUrl,
      linkPreview,
      ...contentSafetyPart(activity.object, contentKind),
    },
  };

  return {
    ...draft,
    canonicalIntentId: buildCanonicalIntentId(draft),
  };
}

export function toProvenance(
  bridge: ParsedCreateActivity["bridge"] | ParsedUpdateActivity["bridge"] | ParsedDeleteActivity["bridge"],
  fallbackEventId: string,
  originAccountId: string | null,
): CanonicalProvenance {
  return {
    originProtocol: bridge?.originProtocol ?? "activitypub",
    originEventId: bridge?.originEventId ?? fallbackEventId,
    originAccountId: bridge?.originAccountId ?? originAccountId,
    mirroredFromCanonicalIntentId: bridge?.mirroredFromCanonicalIntentId ?? null,
    projectionMode: bridge?.projectionMode ?? "native",
  };
}

async function resolvePrimaryLinkPreview(
  contentKind: CanonicalContentKind,
  objectUrl: string | null | undefined,
  facets: readonly CanonicalFacet[],
  rawAttachments: unknown,
  mayFetch: boolean,
  ctx?: TranslationContext,
  holder?: string | null,
  accounts: ReadonlyArray<string | null | undefined> = [],
) {
  const attachedLinkPreview = extractPrimaryAttachedLinkPreview(rawAttachments);
  if (attachedLinkPreview?.preview) {
    return attachedLinkPreview.preview;
  }
  if (!mayFetch) {
    return null;
  }

  const previewUrl = resolvePrimaryLinkPreviewUrl(contentKind, objectUrl, facets, rawAttachments);
  if (!previewUrl) {
    return null;
  }

  const ogData = await fetchOpenGraph(previewUrl);
  if (!ogData) {
    return null;
  }

  return {
    uri: ogData.uri,
    title: ogData.title,
    description: ogData.description ?? null,
    thumbUrl: await keepCardImage(ctx, ogData.thumbUrl, holder, accounts),
    ...(ogData.authorName ? { authorName: ogData.authorName } : {}),
    ...(ogData.authorUrl ? { authorUrl: ogData.authorUrl } : {}),
    ...(ogData.authors && ogData.authors.length > 0 ? { authors: ogData.authors } : {}),
  };
}

function resolvePrimaryLinkPreviewUrl(
  contentKind: CanonicalContentKind,
  objectUrl: string | null | undefined,
  facets: readonly CanonicalFacet[],
  rawAttachments: unknown,
): string | null {
  if (contentKind === "article") {
    return objectUrl ?? null;
  }
  if (contentKind !== "note") {
    return null;
  }

  const attachedLinkPreview = extractPrimaryAttachedLinkPreview(rawAttachments);
  if (attachedLinkPreview?.href) {
    return attachedLinkPreview.href;
  }

  const firstLinkFacet = facets.find((facet) => facet.type === "link");
  return firstLinkFacet?.url ?? null;
}

function extractPrimaryAttachedLinkPreview(rawAttachments: unknown): CanonicalLinkPreviewAttachment | null {
  const attachments = Array.isArray(rawAttachments) ? rawAttachments : rawAttachments ? [rawAttachments] : [];
  for (const attachment of attachments) {
    const candidate = toCanonicalLinkPreviewAttachment(attachment);
    if (candidate) {
      return candidate;
    }
  }
  return null;
}

interface CanonicalLinkPreviewAttachment {
  href: string;
  preview: CanonicalLinkPreview | null;
}

function toCanonicalLinkPreviewAttachment(rawAttachment: unknown): CanonicalLinkPreviewAttachment | null {
  if (!rawAttachment || typeof rawAttachment !== "object" || Array.isArray(rawAttachment)) {
    return null;
  }

  const attachment = rawAttachment as Record<string, unknown>;
  const type = asString(attachment["type"]);
  const mediaType = asString(attachment["mediaType"])?.trim().toLowerCase() ?? "";
  const href = sanitizeAttachmentUrl(
    extractFirstUrl(
      typeof attachment["href"] === "string" || typeof attachment["url"] === "string"
        ? attachment["href"] ?? attachment["url"]
        : attachment,
    ),
  );

  if (!href) {
    return null;
  }

  if (type === "Image" || type === "Video" || type === "Audio") {
    return null;
  }
  if (mediaType.startsWith("image/") || mediaType.startsWith("video/") || mediaType.startsWith("audio/")) {
    return null;
  }

  const isExplicitLink = type === "Link" || (!type && typeof attachment["href"] === "string");
  const isLegacyHtmlDocument = type === "Document" && (!mediaType || mediaType === "text/html");
  if (!isExplicitLink && !isLegacyHtmlDocument) {
    return null;
  }

  return {
    href,
    preview: extractCanonicalLinkPreviewFromAttachment(attachment, href),
  };
}

function extractCanonicalLinkPreviewFromAttachment(
  attachment: Record<string, unknown>,
  href: string,
): CanonicalLinkPreview | null {
  const preview = asObject(attachment["preview"]);
  const previewTitle = normalizePreviewText(asString(preview?.["name"]));
  const previewSummary = normalizePreviewText(asString(preview?.["summary"]));
  const previewImageUrl = sanitizeAttachmentUrl(
    extractFirstUrl(preview?.["image"] && typeof preview["image"] === "object"
      ? (preview["image"] as Record<string, unknown>)["url"] ?? preview["image"]
      : preview?.["image"]),
  );
  const previewAttribution = extractPreviewAttribution(preview?.["attributedTo"]);
  if (previewTitle) {
    return {
      uri: href,
      title: previewTitle,
      ...(previewSummary ? { description: previewSummary } : {}),
      ...(previewImageUrl ? { thumbUrl: previewImageUrl } : {}),
      ...previewAttribution,
    };
  }

  const attachmentTitle = normalizePreviewText(asString(attachment["name"]));
  const attachmentSummary = normalizePreviewText(asString(attachment["summary"]));
  const attachmentIconUrl = sanitizeAttachmentUrl(
    extractFirstUrl(attachment["icon"] && typeof attachment["icon"] === "object"
      ? (attachment["icon"] as Record<string, unknown>)["url"] ?? attachment["icon"]
      : attachment["icon"]),
  );
  const legacyAttribution = extractLegacyAttachmentAttribution(attachment);
  if (!attachmentTitle) {
    return null;
  }

  return {
    uri: href,
    title: attachmentTitle,
    ...(attachmentSummary ? { description: attachmentSummary } : {}),
    ...(attachmentIconUrl ? { thumbUrl: attachmentIconUrl } : {}),
    ...legacyAttribution,
  };
}

function extractPreviewAttribution(
  value: unknown,
): Partial<Pick<CanonicalLinkPreview, "authorName" | "authorUrl">> {
  const attribution = Array.isArray(value)
    ? value.map((entry) => asObject(entry)).find((entry) => entry !== null) ?? null
    : asObject(value);
  if (!attribution) {
    return {};
  }

  const authorName = normalizePreviewText(asString(attribution["name"]));
  const authorUrl = sanitizeAttachmentUrl(extractFirstUrl(attribution["url"]));
  return {
    ...(authorName ? { authorName } : {}),
    ...(authorUrl ? { authorUrl } : {}),
  };
}

function extractLegacyAttachmentAttribution(
  attachment: Record<string, unknown>,
): Partial<Pick<CanonicalLinkPreview, "authorName" | "authorUrl">> {
  const legacyAuthors = Array.isArray(attachment["authors"])
    ? attachment["authors"].map((entry) => asObject(entry)).find((entry) => entry !== null) ?? null
    : null;
  const legacyAuthorName = normalizePreviewText(asString(legacyAuthors?.["name"]));
  const legacyAuthorUrl = sanitizeAttachmentUrl(extractFirstUrl(legacyAuthors?.["url"]));
  const authorName = normalizePreviewText(asString(attachment["authorName"]));
  const authorUrl = sanitizeAttachmentUrl(asString(attachment["authorUrl"]));
  return {
    ...(authorName ?? legacyAuthorName ? { authorName: authorName ?? legacyAuthorName } : {}),
    ...(authorUrl ?? legacyAuthorUrl ? { authorUrl: authorUrl ?? legacyAuthorUrl } : {}),
  };
}

function normalizePreviewText(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }

  return cleanText(value, 1000) ?? null;
}

// ---------------------------------------------------------------------------
// AP interaction policy parsing (GoToSocial `interactionPolicy` vocabulary)
// ---------------------------------------------------------------------------

/**
 * Parse an ActivityPub `interactionPolicy` object (GoToSocial vocabulary) into
 * a `CanonicalInteractionPolicy`.  Returns `null` when the object is absent or
 * when both fields resolve to their defaults ("everyone"), so callers can
 * treat a null result as "no non-default policy".
 *
 * Reading rules:
 *   canReply:
 *     automaticApproval = Public, in any spelling        → "everyone" (default)
 *     automaticApproval = any followers URI              → "followers"
 *     automaticApproval = any following URI              → "following"
 *     automaticApproval = other IRI                     → "mentioned"
 *     automaticApproval absent (incl. empty object)     → "nobody"
 *     A `canReply` of the object itself (FEP-5624) wins: see parseObjectReplyLimit.
 *   canQuote:
 *     automaticApproval = Public, in any spelling        → "everyone" (default)
 *     automaticApproval absent (incl. empty object)     → "nobody"
 */
export function parseApInteractionPolicy(
  activityObject: Record<string, unknown>,
  actorId: string,
): CanonicalInteractionPolicy | null {
  const rawPolicy = asObject(activityObject["interactionPolicy"]);
  const objectLimit = parseObjectReplyLimit(activityObject, actorId);
  if (!rawPolicy && !objectLimit) {
    return null;
  }

  const canReply = objectLimit ?? parseReplyPolicy(asObject(rawPolicy?.["canReply"]), actorId);
  const canQuote = parseQuotePolicy(asObject(rawPolicy?.["canQuote"]));

  // Return null when both are defaults to avoid storing no-op policy objects.
  if (canReply === "everyone" && canQuote === "everyone") {
    return null;
  }

  return { canReply, canQuote };
}

/** `canReply` on the object itself, under the names a Pod gives it (its context may not define the term). */
const OBJECT_CAN_REPLY = ["canReply", "toot:canReply", "http://joinmastodon.org/ns#canReply"] as const;

/**
 * The limit a post carries itself: `toot:canReply` (FEP-5624), which is what ActivityPods holds replies to. Returns
 * `null` when the object has none.
 *
 *   Public among those named                 → "everyone"
 *   the author's following collection        → "following"
 *   the author's followers collection        → "followers"
 *   (on ATProto both also let in the people the post mentions, as the Pod does)
 *   anyone else besides the author           → "mentioned" (the Pod adds the people a post mentions to the list)
 *   nobody, or the author alone              → "nobody"
 *
 * Collections of other accounts can't be said on ATProto; they become "mentioned", which lets in fewer people.
 */
function parseObjectReplyLimit(
  activityObject: Record<string, unknown>,
  actorId: string,
): CanonicalReplyPolicy | null {
  const key = OBJECT_CAN_REPLY.find((name) => activityObject[name] !== undefined && activityObject[name] !== null);
  if (!key) {
    return null;
  }

  const raw = activityObject[key];
  const named = (Array.isArray(raw) ? raw : [raw]).flatMap((entry) => {
    // As a Pod reads it back from its store: a plain string, or a JSON-LD value or node object.
    const node = asObject(entry);
    const iri = extractFirstIri(entry) ?? asString(node?.["@id"]) ?? asString(node?.["@value"]);
    return iri ? [iri.trim()] : [];
  });
  if (named.some((iri) => isPublicAudience(iri))) return "everyone";
  if (named.includes(`${actorId}/following`)) return "following";
  if (named.includes(`${actorId}/followers`)) return "followers";
  return named.some((iri) => iri !== actorId) ? "mentioned" : "nobody";
}

function parseReplyPolicy(
  raw: Record<string, unknown> | null,
  actorId: string,
): CanonicalReplyPolicy {
  if (!raw) {
    return "everyone"; // absent interactionPolicy → default
  }

  const autoApproval = extractFirstIri(raw["automaticApproval"]);
  if (!autoApproval) {
    return "nobody"; // present but no automaticApproval → nobody allowed automatically
  }

  if (isPublicAudience(autoApproval)) {
    return "everyone";
  }

  // Followers URI: either the well-known pattern or the actor's own followers collection.
  const followersUri = `${actorId}/followers`;
  if (autoApproval === followersUri || autoApproval.endsWith("/followers")) {
    return "followers";
  }
  if (autoApproval.endsWith("/following")) {
    return "following";
  }

  // A non-public, non-followers IRI is best interpreted as a specific audience
  // (e.g. a list or "mentioned users" substitute).
  return "mentioned";
}

function parseQuotePolicy(
  raw: Record<string, unknown> | null,
): CanonicalQuotePolicy {
  if (!raw) {
    return "everyone"; // absent interactionPolicy → default
  }

  const autoApproval = extractFirstIri(raw["automaticApproval"]);
  if (!autoApproval) {
    return "nobody"; // present but no automaticApproval → quoting disabled
  }

  if (isPublicAudience(autoApproval)) {
    return "everyone";
  }

  // Any non-public automaticApproval on canQuote is treated as restricted.
  return "nobody";
}

/**
 * Extract the first IRI string from an ActivityPub audience value.
 * Accepts a plain string, an array of strings, or a `{id: string}` object.
 */
function extractFirstIri(value: unknown): string | null {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      const iri = extractFirstIri(entry);
      if (iri) {
        return iri;
      }
    }
    return null;
  }

  if (value && typeof value === "object") {
    const id = (value as Record<string, unknown>)["id"];
    return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
  }

  return null;
}

export async function resolveOptionalObjectRef(
  rawValue: unknown,
  ctx: TranslationContext,
) {
  const objectId = extractId(rawValue);
  if (!objectId) {
    return null;
  }

  return ctx.resolveObjectRef({
    canonicalObjectId: objectId,
    activityPubObjectId: objectId,
    canonicalUrl: objectId,
  });
}

async function resolveOptionalQuoteRef(
  activityObject: Record<string, unknown>,
  ctx: TranslationContext,
) {
  // FEP-044f primary term first, then backwards-compat aliases
  const rawQuote = activityObject["quote"]
    ?? activityObject["quoteUrl"]
    ?? activityObject["quoteUri"]
    ?? activityObject["quoteURI"];
  const quoteId = sanitizeQuoteReferenceId(extractId(rawQuote) ?? extractFirstUrl(rawQuote));
  if (!quoteId) {
    return null;
  }

  const quoteCanonicalUrl = sanitizeAttachmentUrl(extractFirstUrl(rawQuote));

  return ctx.resolveObjectRef({
    canonicalObjectId: quoteId,
    activityPubObjectId: /^https?:\/\//.test(quoteId) ? quoteId : null,
    canonicalUrl: quoteCanonicalUrl ?? (/^https?:\/\//.test(quoteId) ? quoteId : null),
  });
}

export async function buildTagFacets(
  text: string,
  rawTags: unknown,
  ctx: TranslationContext,
): Promise<CanonicalFacet[]> {
  const tags = Array.isArray(rawTags) ? rawTags : rawTags ? [rawTags] : [];
  const facets: CanonicalFacet[] = [];
  const seen = new Set<string>();

  for (const rawTag of tags) {
    if (!rawTag || typeof rawTag !== "object") {
      continue;
    }

    const tag = rawTag as Record<string, unknown>;
    const tagType = typeof tag["type"] === "string" ? tag["type"] : "";
    const name = typeof tag["name"] === "string" ? tag["name"].trim() : "";
    const href = extractFirstUrl(tag["href"]);

    if (tagType === "Mention" && href) {
      if (!name) {
        continue;
      }
      const [start, end] = findRange(text, name);
      if (start === -1) {
        continue;
      }
      facets.push({
        type: "mention",
        label: name,
        target: await ctx.resolveActorRef({ activityPubActorUri: href }),
        start,
        end,
      });
      continue;
    }

    if (tagType === "Hashtag") {
      if (!name) {
        continue;
      }
      const [start, end] = findRange(text, name);
      if (start === -1) {
        continue;
      }
      const normalizedTag = normalizeHashtag(name);
      if (!normalizedTag) {
        continue;
      }

      facets.push({
        type: "tag",
        tag: normalizedTag,
        start,
        end,
      });
      continue;
    }

    if (tagType === "Link") {
      const normalizedHref = sanitizeApObjectLinkHref(href);
      const mediaType = normalizeApObjectLinkMediaType(tag["mediaType"]);
      if (!normalizedHref || !mediaType) {
        continue;
      }

      const rangeNeedles: string[] = [];
      if (name) {
        rangeNeedles.push(name);
      }
      rangeNeedles.push(normalizedHref);

      let start = -1;
      let end = -1;
      for (const needle of rangeNeedles) {
        const [candidateStart, candidateEnd] = findRange(text, needle);
        if (candidateStart !== -1) {
          start = candidateStart;
          end = candidateEnd;
          break;
        }
      }

      if (start === -1) {
        continue;
      }

      const key = `link:${start}:${end}:${normalizedHref}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      facets.push({
        type: "link",
        url: normalizedHref,
        start,
        end,
      });
    }
  }

  return facets;
}

function sanitizeApObjectLinkHref(value: string | null): string | null {
  if (!value) {
    return null;
  }

  try {
    const parsed = new URL(value);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password) {
      return parsed.toString();
    }
  } catch {
    return null;
  }

  return null;
}

function normalizeApObjectLinkMediaType(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  if (normalized === AP_OBJECT_LINK_MEDIA_TYPE_EQUIVALENT) {
    return AP_OBJECT_LINK_MEDIA_TYPE;
  }
  if (normalized === AP_OBJECT_LINK_MEDIA_TYPE.toLowerCase()) {
    return AP_OBJECT_LINK_MEDIA_TYPE;
  }

  return null;
}

export function buildInlineLinkAndTagFacets(text: string): CanonicalFacet[] {
  const facets: CanonicalFacet[] = [];
  const seen = new Set<string>();
  const urlRanges: Array<{ start: number; end: number }> = [];

  for (const match of text.matchAll(/https?:\/\/[^\s]+/g)) {
    const url = match[0];
    const start = match.index ?? -1;
    const end = start + url.length;
    if (start >= 0) {
      urlRanges.push({ start, end });
      const key = `link:${start}:${end}:${url}`;
      if (!seen.has(key)) {
        seen.add(key);
        facets.push({ type: "link", url, start, end });
      }
    }
  }

  for (const match of text.matchAll(INLINE_HASHTAG_SCAN_RE)) {
    const tag = match[1];
    if (!tag) {
      continue;
    }

    const whole = match[0];
    const rawHashtag = whole;
    const normalizedTag = normalizeHashtag(rawHashtag, { allowMissingHash: true });
    if (!normalizedTag) {
      continue;
    }

    const baseIndex = match.index ?? -1;
    const start = baseIndex;
    const end = start + rawHashtag.length;
    if (urlRanges.some((range) => start >= range.start && start < range.end)) {
      continue;
    }
    if (start >= 0) {
      const key = `tag:${start}:${end}:${normalizedTag}`;
      if (!seen.has(key)) {
        seen.add(key);
        facets.push({
          type: "tag",
          tag: normalizedTag,
          start,
          end,
        });
      }
    }
  }

  return facets;
}

export function buildAttachments(rawAttachments: unknown, objectId: string): CanonicalAttachment[] {
  const attachments = Array.isArray(rawAttachments) ? rawAttachments : rawAttachments ? [rawAttachments] : [];

  return attachments
    .filter((attachment) => !toCanonicalLinkPreviewAttachment(attachment))
    .map((attachment, index) => toAttachment(attachment, `${objectId}:attachment:${index}`))
    .filter((attachment): attachment is CanonicalAttachment => attachment !== null);
}

function toAttachment(rawAttachment: unknown, fallbackId: string): CanonicalAttachment | null {
  if (typeof rawAttachment === "string") {
    const sanitizedUrl = sanitizeAttachmentUrl(rawAttachment);
    if (!sanitizedUrl) {
      return null;
    }

    return {
      attachmentId: fallbackId,
      mediaType: "application/octet-stream",
      url: sanitizedUrl,
    };
  }

  if (!rawAttachment || typeof rawAttachment !== "object") {
    return null;
  }

  const attachment = rawAttachment as Record<string, unknown>;
  const { primaryUrl, cid: urlCid } = extractHttpUrlAndCid(
    attachment["url"] ?? attachment["href"] ?? null,
  );
  const url = sanitizeAttachmentUrl(primaryUrl);
  const id = asString(attachment["id"]) ?? url ?? fallbackId;
  const mediaType = asString(attachment["mediaType"]) ?? inferMediaType(asString(attachment["type"]));

  if (!url && !id) {
    return null;
  }

  return {
    attachmentId: id,
    mediaType,
    url,
    // An ActivityPub attachment never names an ATProto blob: a `cid` property or
    // an ipfs:// URL is an IPFS CID of a pinned copy. The digest is the shared
    // canonical identity both protocols can check bytes against.
    ipfsCid: asString(attachment["cid"]) ?? urlCid ?? null,
    sha256: normalizeSha256Hex(asString(attachment["sha256"]))
      ?? sha256HexFromDigestMultibase(asString(attachment["digestMultibase"])),
    alt: cleanText(attachment["name"], MAX_ALT_TEXT, { multiline: true })
      ?? cleanText(attachment["summary"], MAX_ALT_TEXT, { multiline: true })
      ?? null,
    byteSize: asAttachmentByteSize(attachment),
    // A Pod writes a whole number as "as:width": the context asks for another number type under the short name.
    width: asDimension(attachment["width"] ?? attachment["as:width"]),
    height: asDimension(attachment["height"] ?? attachment["as:height"]),
    duration: asDuration(attachment["duration"]),
    digestMultibase: asString(attachment["digestMultibase"]) ?? sha256HexToDigestMultibase(asString(attachment["sha256"])),
    focalPoint: asFocalPoint(attachment["focalPoint"]),
    blurhash: asBlurhash(attachment["blurhash"]) ?? asBlurhash(attachment["blurHash"]),
    ...(isGifPresentation(mediaType, attachment["presentation"] ?? attachment["apods:presentation"])
      ? { presentation: "gif" as const }
      : {}),
    ...captionsOf(mediaType, attachment["subtitleLanguage"]),
  };
}

/** The WebVTT files of a video or sound, in PeerTube's shape: `subtitleLanguage: [{ identifier, url }]`. */
function captionsOf(mediaType: string, value: unknown): Pick<CanonicalAttachment, "captions"> {
  if (!/^(?:video|audio)\//i.test(mediaType)) return {};
  const captions: CanonicalCaptions[] = [];
  for (const entry of (Array.isArray(value) ? value : [value]).slice(0, MAX_CAPTIONS)) {
    if (!entry || typeof entry !== "object") continue;
    const { identifier, url: given, automaticallyGenerated } = entry as Record<string, unknown>;
    const language = typeof identifier === "string" ? languageTag(identifier) : null;
    const links = (Array.isArray(given) ? given : [given]).map((link: unknown) => {
      if (typeof link === "string") return { href: link, mediaType: /\.vtt(?:$|\?)/i.test(link) ? "text/vtt" : "" };
      const { href, mediaType: type } = (link ?? {}) as Record<string, unknown>;
      return { href: asString(href), mediaType: asString(type)?.split(";")[0]?.trim().toLowerCase() };
    });
    const file = links.find((link) => link.mediaType === "text/vtt");
    const url = sanitizeAttachmentUrl(file?.href ?? null);
    if (!language || !url || url.startsWith("ipfs:") || captions.some((known) => known.language === language)) continue;
    captions.push({ language, url, ...(String(automaticallyGenerated) === "true" ? { automatic: true } : {}) });
  }
  return captions.length > 0 ? { captions } : {};
}

function languageTag(value: string): string | null {
  try {
    return value.length <= 35 ? Intl.getCanonicalLocales(value.trim().replace(/_/g, "-"))[0] ?? null : null;
  } catch {
    return null;
  }
}

/** Only a video can be shown as a GIF; any other value is ignored. */
function isGifPresentation(mediaType: string, value: unknown): boolean {
  return value === "gif" && mediaType.toLowerCase().startsWith("video/");
}

function sanitizeAttachmentUrl(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  if (parsed.protocol === "ipfs:") {
    return parsed.toString();
  }

  if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password) {
    return parsed.toString();
  }

  return null;
}

function sanitizeQuoteReferenceId(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  if (/^at:\/\//.test(value)) {
    return value;
  }

  if (/^urn:/.test(value)) {
    return value;
  }

  return sanitizeAttachmentUrl(value);
}

function inferMediaType(type: string | null): string {
  switch (type) {
    case "Image":
      return "image/*";
    case "Video":
      return "video/*";
    case "Audio":
      return "audio/*";
    default:
      return "application/octet-stream";
  }
}

/**
 * The public audience in any of the forms servers send it: the full IRI, or
 * the compacted "as:Public" and "Public" that JSON-LD compaction can produce.
 */
export function isPublicAudience(recipient: string): boolean {
  return recipient === PUBLIC_AUDIENCE || recipient === "as:Public" || recipient === "Public";
}

export function deriveAudience(rawTo: unknown, rawCc: unknown) {
  const recipients = [...toRecipientArray(rawTo), ...toRecipientArray(rawCc)];
  if (recipients.some(isPublicAudience)) {
    const publicInTo = toRecipientArray(rawTo).some(isPublicAudience);
    return publicInTo ? "public" as const : "unlisted" as const;
  }

  if (recipients.some((recipient) => recipient.includes("/followers"))) {
    return "followers" as const;
  }

  if (recipients.length > 0) {
    return "direct" as const;
  }

  return "unknown" as const;
}

export function toRecipientArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => (typeof entry === "string" ? [entry] : []));
  }
  return typeof value === "string" ? [value] : [];
}

export function getActorId(actor: ParsedCreateActivity["actor"]): string {
  return typeof actor === "string" ? actor : actor.id;
}

export function getObjectType(object: ParsedCreateActivity["object"] | Record<string, unknown> | null): string | null {
  if (!object) {
    return null;
  }
  return typeof object["type"] === "string" ? object["type"] : null;
}

export function extractFirstUrl(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const url = extractFirstUrl(entry);
      if (url) {
        return url;
      }
    }
    return null;
  }
  if (value && typeof value === "object") {
    const href = (value as Record<string, unknown>)["href"];
    return typeof href === "string" ? href : null;
  }
  return null;
}

/**
 * Collect all URL strings from an ActivityPub `url` value (string, array, or Link object).
 * Prefers the first non-ipfs:// HTTP(S) URL as the primary canonical URL.
 * If an ipfs:// URL is present, extracts the CID for content-addressed storage.
 */
export function extractHttpUrlAndCid(value: unknown): { primaryUrl: string | null; cid: string | null } {
  const all = collectAllUrls(value);

  const httpUrl = all.find((u) => /^https?:\/\//i.test(u)) ?? null;
  const ipfsUrl = all.find((u) => /^ipfs:\/\//i.test(u)) ?? null;

  let cid: string | null = null;
  if (ipfsUrl) {
    const stripped = ipfsUrl.replace(/^ipfs:\/\//i, "").trim();
    if (stripped.length > 0) {
      cid = stripped;
    }
  }

  return { primaryUrl: httpUrl ?? (all[0] ?? null), cid };
}

function collectAllUrls(value: unknown): string[] {
  if (typeof value === "string" && value.trim().length > 0) {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => collectAllUrls(entry));
  }
  if (value && typeof value === "object") {
    const href = (value as Record<string, unknown>)["href"];
    return typeof href === "string" && href.trim().length > 0 ? [href] : [];
  }
  return [];
}

export function extractId(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object") {
    const id = (value as Record<string, unknown>)["id"];
    return typeof id === "string" ? id : null;
  }
  return null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function asOptionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asAttachmentByteSize(value: Record<string, unknown>): number | null {
  const size = asOptionalNumber(value["size"]) ?? asOptionalNumber(value["byteSize"]);
  return size != null && Number.isSafeInteger(size) && size >= 0 ? size : null;
}

// Values from other servers are passed on to the other protocol and to
// clients, which size boxes and decode placeholders with them, so each is
// kept only when it is what it claims to be.
const MAX_ALT_TEXT = 1500; // Mastodon's limit
const MAX_DIMENSION = 20_000;
const MAX_CAPTIONS = 20; // Bluesky's limit
// BlurHash's base-83 alphabet; 1x1 components is 6 characters, 9x9 is 166.
const BLURHASH_RE = /^[0-9A-Za-z#$%*+,\-.:;=?@[\]^_{|}~]{6,166}$/;
const XSD_DURATION_RE = /^P(?!$)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$/;

function asDimension(value: unknown): number | null {
  const number = typeof value === "string" && /^\d{1,5}$/.test(value) ? Number(value) : value;
  return typeof number === "number" && Number.isInteger(number) && number > 0 && number <= MAX_DIMENSION
    ? number
    : null;
}

function asDuration(value: unknown): string | number | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length <= 40 && XSD_DURATION_RE.test(trimmed) ? trimmed : null;
  }
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function asBlurhash(value: unknown): string | null {
  return typeof value === "string" && BLURHASH_RE.test(value) ? value : null;
}

function asFocalPoint(value: unknown): [number, number] | null {
  // Mastodon's focal point: each coordinate from -1 to 1.
  const point = (x: number | null, y: number | null): [number, number] | null =>
    x != null && y != null && Math.abs(x) <= 1 && Math.abs(y) <= 1 ? [x, y] : null;
  if (Array.isArray(value) && value.length >= 2) {
    return point(asOptionalNumber(value[0]), asOptionalNumber(value[1]));
  }

  const object = asObject(value);
  if (!object) {
    return null;
  }

  return point(asOptionalNumber(object["x"]), asOptionalNumber(object["y"]));
}


export function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function findRange(text: string, value: string): [number, number] {
  const index = text.indexOf(value);
  return index >= 0 ? [index, index + value.length] : [-1, -1];
}

// ---------------------------------------------------------------------------
// FEP-2931 / FEP-7888: AP `context` property helpers
// ---------------------------------------------------------------------------

/**
 * Derive the canonical thread-root object ref from an AP `context` property.
 *
 * Per FEP-2931, when a `context` property dereferences to a Collection or
 * OrderedCollection, the canonical context collection id IS that object's id.
 * Our convention (FEP-f228) is that the collection URI is `{rootId}/context`.
 * Stripping that suffix gives us the root object id, which we resolve as
 * `replyRoot` in the canonical intent.
 *
 * If the context URI does not follow that suffix convention (e.g. a foreign
 * server uses a completely different scheme), we return null and rely on the
 * caller's other heuristics (`inReplyTo` chain, etc.).
 *
 * When the inbound `context` resolves to the same object as `inReplyTo`
 * (direct reply to root), we reuse the already-resolved ref to avoid a
 * redundant lookup.
 */
async function resolveApContextAsReplyRoot(
  contextValue: unknown,
  inReplyTo: import("../../canonical/CanonicalObjectRef.js").CanonicalObjectRef | null | undefined,
  ctx: TranslationContext,
): Promise<import("../../canonical/CanonicalObjectRef.js").CanonicalObjectRef | null> {
  const contextUri = extractApContextUri(contextValue);
  if (!contextUri) return null;

  const rootId = deriveRootFromContextCollectionUri(contextUri);
  if (!rootId) return null;

  // Reuse already-resolved ref when root === parent (direct reply to root).
  if (inReplyTo) {
    const parentId = inReplyTo.activityPubObjectId ?? inReplyTo.canonicalObjectId;
    if (parentId === rootId) return inReplyTo;
  }

  return ctx.resolveObjectRef({
    canonicalObjectId: rootId,
    activityPubObjectId: rootId,
    canonicalUrl: rootId,
  });
}

/**
 * Extract a URL string from an AP `context` field.
 *
 * Accepts:
 *   - A plain HTTP(S) URI string
 *   - An inline Collection/Object carrying an `id` field (FEP-2931 §"Example")
 *
 * Returns null for non-HTTP values, arrays, or missing ids.
 */
function extractApContextUri(value: unknown): string | null {
  if (typeof value === "string") {
    return isHttpsOrHttpUrl(value) ? value : null;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const id = (value as Record<string, unknown>)["id"];
    if (typeof id === "string" && isHttpsOrHttpUrl(id)) {
      return id;
    }
  }
  return null;
}

/**
 * Derive the root object id from a context collection URI that follows the
 * FEP-f228 `{rootId}/context` pattern.  Returns null for non-conforming URIs.
 */
function deriveRootFromContextCollectionUri(contextUri: string): string | null {
  try {
    const url = new URL(contextUri);
    if (url.pathname.endsWith("/context")) {
      url.pathname = url.pathname.slice(0, -"/context".length);
      url.hash = "";
      const root = url.toString().replace(/\/$/, "");
      return root.length > 0 ? root : null;
    }
  } catch {
    // Not a valid absolute URL.
  }
  return null;
}

/**
 * Extract FEP-7888 `attributedTo` from an inline AP `context` Collection.
 *
 * Per FEP-7888 §"Keeping relevant entities in the loop", when a publisher
 * provides the context as an inline object with an `attributedTo` field, that
 * actor is the context owner and should be CC'd on activities that copy this
 * context.  We only read from inline objects — if the context is a bare URI
 * we do not fetch it (the caller should not incur a network round-trip here).
 *
 * Returns null when context is a plain string URI, an array, or lacks
 * a string `attributedTo`.
 */
function extractContextAttributedTo(contextValue: unknown): string | null {
  if (!contextValue || typeof contextValue !== "object" || Array.isArray(contextValue)) {
    return null;
  }
  const obj = contextValue as Record<string, unknown>;
  const raw = obj["attributedTo"];
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const id = (raw as Record<string, unknown>)["id"];
    if (typeof id === "string" && id.trim().length > 0) {
      return id.trim();
    }
  }
  return null;
}

function isHttpsOrHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

export function mergeFacets(primary: CanonicalFacet[], secondary: CanonicalFacet[]): CanonicalFacet[] {
  const merged = [...primary];
  const seen = new Set(primary.map((facet) => facetKey(facet)));

  for (const facet of secondary) {
    const key = facetKey(facet);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(facet);
    }
  }

  return merged.sort((left, right) => left.start - right.start || left.end - right.end);
}

function facetKey(facet: CanonicalFacet): string {
  switch (facet.type) {
    case "mention":
      return `${facet.type}:${facet.start}:${facet.end}:${facet.label}:${facet.target.did ?? facet.target.activityPubActorUri ?? ""}`;
    case "tag":
      return `${facet.type}:${facet.start}:${facet.end}:${facet.tag}`;
    case "link":
      return `${facet.type}:${facet.start}:${facet.end}:${facet.url}`;
  }
}
