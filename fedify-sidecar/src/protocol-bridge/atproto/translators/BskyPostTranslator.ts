import { isRawBlobCid } from "../../canonical/CanonicalMedia.js";
import { sha256HexFromRawBlobCid } from "../../../at-adapter/blob/BlobCid.js";
import { z } from "zod";
import type { CanonicalIntent, CanonicalPostCreateIntent, CanonicalPostEditIntent } from "../../canonical/CanonicalIntent.js";
import type { CanonicalProvenance } from "../../canonical/CanonicalEnvelope.js";
import { createParagraphBlocks, type CanonicalCaptions } from "../../canonical/CanonicalContent.js";
import { buildCanonicalIntentId } from "../../idempotency/CanonicalIntentIdBuilder.js";
import type { TranslationContext } from "../../ports/ProtocolBridgePorts.js";
import type { ProtocolTranslator } from "../../registry/TranslatorRegistry.js";
import { atFacetsToCanonicalFacets } from "../../text/AtFacetsToCanonicalText.js";
import { htmlToCanonicalBlocks } from "../../text/HtmlToCanonicalBlocks.js";
import { looksLikeMarkdown, renderMarkdownToHtml } from "../../../utils/markdown.js";
import { fetchOpenGraph } from "../../../utils/opengraph.js";
import { keepCardImage } from "../../runtime/CardImagePins.js";
import { cleanText, truncateGraphemes } from "../../../utils/textSanitize.js";
import {
  ACTIVITYPODS_CONTENT_WARNING_FIELD,
  buildContentSafety,
  contentSafetyTranslationEnabled,
  liftAtContentWarning,
  selfLabelsFromAtRecord,
  shiftAtFacetsBack,
} from "../../canonical/CanonicalContentSafety.js";
import {
  ACTIVITYPODS_CUSTOM_EMOJIS_FIELD,
  activityPodsEmbeddedCustomEmojiFieldSchema,
  parseActivityPodsCustomEmojiField,
} from "../../../at-adapter/lexicon/ActivityPodsEmojiLexicon.js";

const replySchema = z.object({
  root: z.object({
    uri: z.string().startsWith("at://"),
    cid: z.string().optional(),
  }).optional(),
  parent: z.object({
    uri: z.string().startsWith("at://"),
    cid: z.string().optional(),
  }),
});

const recordSchema = z.object({
  $type: z.literal("app.bsky.feed.post"),
  text: z.string().max(3000),
  createdAt: z.string().optional(),
  langs: z.array(z.string()).optional(),
  facets: z.array(z.unknown()).optional(),
  reply: replySchema.optional(),
  embed: z.unknown().optional(),
  [ACTIVITYPODS_CUSTOM_EMOJIS_FIELD]: activityPodsEmbeddedCustomEmojiFieldSchema.optional(),
  // Self-labels (com.atproto.label.defs#selfLabels) and our own copy of a content warning.
  labels: z.unknown().optional(),
  // Optional and read through boundAtContentWarningField: an oversized or odd value from
  // another server is cut or ignored there, never a reason to reject the whole post.
  [ACTIVITYPODS_CONTENT_WARNING_FIELD]: z.unknown().optional(),
});

const directEnvelopeSchema = z.object({
  repoDid: z.string().startsWith("did:"),
  uri: z.string().startsWith("at://").optional(),
  cid: z.string().optional(),
  rkey: z.string().optional(),
  canonicalRefId: z.string().optional(),
  operation: z.enum(["create", "update"]).optional(),
  bridge: z.object({
    originProtocol: z.enum(["activitypub", "atproto"]),
    originEventId: z.string().min(1),
    originAccountId: z.string().optional(),
    mirroredFromCanonicalIntentId: z.string().optional().nullable(),
    projectionMode: z.enum(["native", "mirrored"]).optional(),
  }).optional(),
  record: recordSchema,
});

const ingressEnvelopeSchema = z.object({
  seq: z.number().int().nonnegative().optional(),
  eventType: z.literal("#commit"),
  did: z.string().startsWith("did:"),
  source: z.string().optional(),
  verifiedAt: z.string().optional(),
  bridge: z.object({
    originProtocol: z.enum(["activitypub", "atproto"]),
    originEventId: z.string().min(1),
    originAccountId: z.string().optional(),
    mirroredFromCanonicalIntentId: z.string().optional().nullable(),
    projectionMode: z.enum(["native", "mirrored"]).optional(),
  }).optional(),
  commit: z.object({
    operation: z.enum(["create", "update"]),
    collection: z.literal("app.bsky.feed.post"),
    rkey: z.string(),
    cid: z.string().nullable().optional(),
    canonicalRefId: z.string().optional(),
    record: recordSchema.nullable().optional(),
  }),
});

type DirectEnvelope = z.infer<typeof directEnvelopeSchema>;
type IngressEnvelope = z.infer<typeof ingressEnvelopeSchema>;

export class BskyPostTranslator implements ProtocolTranslator<unknown> {
  public supports(input: unknown): boolean {
    return directEnvelopeSchema.safeParse(input).success || ingressEnvelopeSchema.safeParse(input).success;
  }

  public async translate(input: unknown, ctx: TranslationContext): Promise<CanonicalIntent | null> {
    const direct = directEnvelopeSchema.safeParse(input);
    if (direct.success) {
      return translateDirectEnvelope(direct.data, ctx);
    }

    const ingress = ingressEnvelopeSchema.safeParse(input);
    if (ingress.success) {
      return translateIngressEnvelope(ingress.data, ctx);
    }

    return null;
  }
}

async function translateDirectEnvelope(
  envelope: DirectEnvelope,
  ctx: TranslationContext,
  observedCommitAt?: string | null,
): Promise<CanonicalPostCreateIntent | CanonicalPostEditIntent> {
  const now = (ctx.now ?? (() => new Date()))();
  const sourceAccountRef = await ctx.resolveActorRef({ did: envelope.repoDid });
  const objectUri = envelope.uri ?? `at://${envelope.repoDid}/app.bsky.feed.post/${envelope.rkey ?? envelope.cid ?? "unknown"}`;
  const objectRef = await ctx.resolveObjectRef({
    canonicalObjectId: envelope.canonicalRefId ?? objectUri,
    atUri: objectUri,
    cid: envelope.cid ?? null,
    canonicalUrl: toBskyUrl(envelope.repoDid, envelope.rkey),
  });
  // A content warning written in our fixed form ("CW: …" then a blank line) is lifted out of
  // the text, and the facets moved back with it; self-labels are read from the record.
  const safetyEnabled = contentSafetyTranslationEnabled();
  const lifted = safetyEnabled
    ? liftAtContentWarning(envelope.record.text, envelope.record[ACTIVITYPODS_CONTENT_WARNING_FIELD])
    : null;
  const postText = lifted ? lifted.text : envelope.record.text;
  const contentSafety = safetyEnabled
    ? buildContentSafety({
        contentWarning: lifted?.contentWarning ?? null,
        selfLabels: selfLabelsFromAtRecord(envelope.record),
      })
    : undefined;
  const facets = await atFacetsToCanonicalFacets(
    postText,
    lifted ? shiftAtFacetsBack(envelope.record.facets ?? [], lifted.removedBytes) : envelope.record.facets ?? [],
    async (did) => ctx.resolveActorRef({ did }),
  );
  const inReplyTo = envelope.record.reply?.parent
    ? await ctx.resolveObjectRef({
        canonicalObjectId: envelope.record.reply.parent.uri,
        atUri: envelope.record.reply.parent.uri,
        cid: envelope.record.reply.parent.cid ?? null,
      })
    : null;
  // FEP-7888 / FEP-11dd: the thread root is the authoritative context.
  // When root === parent (direct reply to root) reuse the already-resolved ref.
  const replyRoot: typeof inReplyTo = (() => {
    if (!envelope.record.reply?.root) return null;
    if (
      inReplyTo &&
      envelope.record.reply.root.uri === envelope.record.reply.parent?.uri
    ) {
      return inReplyTo;
    }
    return null; // will be resolved async below
  })();
  const resolvedReplyRoot =
    !replyRoot && envelope.record.reply?.root
      ? await ctx.resolveObjectRef({
          canonicalObjectId: envelope.record.reply.root.uri,
          atUri: envelope.record.reply.root.uri,
          cid: envelope.record.reply.root.cid ?? null,
        })
      : replyRoot;
  const quoteOf = await resolveQuoteRef(envelope.record.embed, ctx);
  const attachments = await parseEmbedAttachments(
    envelope.record.embed,
    envelope.repoDid,
    objectUri,
    ctx,
  );
  const customEmojis = parseActivityPodsCustomEmojiField(
    envelope.record[ACTIVITYPODS_CUSTOM_EMOJIS_FIELD],
  );

  // Markdown rendering (no MFM) — only when text contains Markdown syntax.
  const rawText = postText;
  const renderedHtml = looksLikeMarkdown(rawText)
    ? renderMarkdownToHtml(rawText)
    : null;
  const { blocks } = renderedHtml
    ? htmlToCanonicalBlocks(renderedHtml)
    : { blocks: createParagraphBlocks(rawText) };

  // The card the post carries (app.bsky.embed.external, also inside a quote
  // with media) is the author's: use it, with its thumbnail blob. Only when
  // there is none, and this server may fetch (posts by our own accounts),
  // build one from the first link.
  const embeddedPreview = await parseExternalEmbed(envelope.record.embed, envelope.repoDid, ctx);
  const firstLinkUrl =
    (facets.find((f) => f.type === "link") as { url: string } | undefined)?.url ?? null;
  const ogData = !embeddedPreview && firstLinkUrl && ctx.fetchLinkPreviews !== false
    ? await fetchOpenGraph(firstLinkUrl)
    : null;
  const linkPreview = embeddedPreview ?? (ogData
      ? {
        uri: ogData.uri,
        title: ogData.title,
        description: ogData.description ?? null,
        thumbUrl: await keepCardImage(ctx, ogData.thumbUrl, objectUri, [
          sourceAccountRef.activityPubActorUri,
          sourceAccountRef.did ?? envelope.repoDid,
        ]),
        ...(ogData.authorName ? { authorName: ogData.authorName } : {}),
        ...(ogData.authorUrl ? { authorUrl: ogData.authorUrl } : {}),
        ...(ogData.authors && ogData.authors.length > 0 ? { authors: ogData.authors } : {}),
      }
      : null);

  const provenance = toProvenance(
    envelope.bridge,
    envelope.uri ?? objectUri,
    sourceAccountRef.canonicalAccountId ?? null,
  );
  const baseDraft = {
    sourceProtocol: "atproto" as const,
    sourceEventId: envelope.uri ?? objectUri,
    sourceAccountRef,
    createdAt: envelope.record.createdAt ?? now.toISOString(),
    observedAt: now.toISOString(),
    visibility: "public" as const,
    provenance,
    warnings: [],
    object: objectRef,
    inReplyTo,
    replyRoot: resolvedReplyRoot,
    quoteOf,
    content: {
      kind: "note" as const,
      title: null,
      summary: null,
      plaintext: postText,
      html: renderedHtml,
      language: envelope.record.langs?.[0] ?? null,
      blocks,
      facets,
      customEmojis,
      attachments,
      externalUrl: null,
      linkPreview,
      ...(contentSafety ? { contentSafety } : {}),
    },
  };

  if (envelope.operation === "update") {
    // A post record keeps its createdAt when it is edited; the edit's own time is when the
    // commit was seen (the firehose time Bluesky's AppView also uses for editedAt).
    const draft: Omit<CanonicalPostEditIntent, "canonicalIntentId"> = {
      kind: "PostEdit",
      ...baseDraft,
      editedAt: toIsoTimestamp(observedCommitAt) ?? now.toISOString(),
    };
    return {
      ...draft,
      canonicalIntentId: buildCanonicalIntentId(draft),
    };
  }

  const draft: Omit<CanonicalPostCreateIntent, "canonicalIntentId"> = {
    kind: "PostCreate",
    ...baseDraft,
  };
  return {
    ...draft,
    canonicalIntentId: buildCanonicalIntentId(draft),
  };
}

async function resolveQuoteRef(
  embed: unknown,
  ctx: TranslationContext,
) {
  const strongRef = extractQuotedRecordStrongRef(embed);
  if (!strongRef) {
    return null;
  }

  return ctx.resolveObjectRef({
    canonicalObjectId: strongRef.uri,
    atUri: strongRef.uri,
    cid: strongRef.cid ?? null,
    canonicalUrl: toBskyUrlFromAtUri(strongRef.uri),
  });
}

function extractQuotedRecordStrongRef(embed: unknown): { uri: string; cid: string | null } | null {
  const obj = toPlainObject(embed);
  if (!obj) {
    return null;
  }

  const type = typeof obj["$type"] === "string" ? obj["$type"] : "";
  if (type === "app.bsky.embed.record") {
    return parseRecordStrongRef(obj["record"]);
  }

  if (type === "app.bsky.embed.recordWithMedia") {
    return parseRecordStrongRef(obj["record"]);
  }

  return null;
}

function parseRecordStrongRef(value: unknown): { uri: string; cid: string | null } | null {
  const ref = toPlainObject(value);
  if (!ref) {
    return null;
  }

  const uri = typeof ref["uri"] === "string" ? ref["uri"].trim() : "";
  if (!uri.startsWith("at://")) {
    return null;
  }

  const cid = typeof ref["cid"] === "string" && ref["cid"].trim().length > 0
    ? ref["cid"].trim()
    : null;

  return { uri, cid };
}

function toBskyUrlFromAtUri(atUri: string): string | null {
  const match = atUri.match(/^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/);
  if (!match) {
    return null;
  }

  return `https://bsky.app/profile/${match[1]}/post/${match[2]}`;
}

async function translateIngressEnvelope(
  envelope: IngressEnvelope,
  ctx: TranslationContext,
): Promise<CanonicalIntent | null> {
  if (!envelope.commit.record) {
    return null;
  }

  return translateDirectEnvelope(
    {
      repoDid: envelope.did,
      uri: `at://${envelope.did}/${envelope.commit.collection}/${envelope.commit.rkey}`,
      cid: envelope.commit.cid ?? undefined,
      rkey: envelope.commit.rkey,
      canonicalRefId: envelope.commit.canonicalRefId,
      operation: envelope.commit.operation,
      bridge: envelope.bridge,
      record: envelope.commit.record,
    },
    ctx,
    envelope.verifiedAt ?? null,
  );
}

function toProvenance(
  bridge: DirectEnvelope["bridge"] | IngressEnvelope["bridge"],
  fallbackEventId: string,
  originAccountId: string | null,
): CanonicalProvenance {
  return {
    originProtocol: bridge?.originProtocol ?? "atproto",
    originEventId: bridge?.originEventId ?? fallbackEventId,
    originAccountId: bridge?.originAccountId ?? originAccountId,
    mirroredFromCanonicalIntentId: bridge?.mirroredFromCanonicalIntentId ?? null,
    projectionMode: bridge?.projectionMode ?? "native",
  };
}

function toBskyUrl(did: string, rkey?: string): string | null {
  return rkey ? `https://bsky.app/profile/${did}/post/${rkey}` : null;
}

async function parseEmbedAttachments(
  embed: unknown,
  repoDid: string,
  objectUri: string,
  ctx: TranslationContext,
): Promise<CanonicalPostCreateIntent["content"]["attachments"]> {
  const mediaEmbeds = collectMediaEmbeds(embed);
  const attachments = await Promise.all(
    mediaEmbeds.map(async (entry, index) => {
      const blob = entry.blob;
      const cid = extractCid(blob);
      const mediaType = typeof blob?.["mimeType"] === "string"
        ? blob["mimeType"].trim()
        : entry.defaultMediaType;
      const byteSize = typeof blob?.["size"] === "number" && Number.isFinite(blob["size"])
        ? Math.max(0, Math.floor(blob["size"]))
        : null;
      const url = cid && ctx.resolveBlobUrl ? await ctx.resolveBlobUrl(repoDid, cid) : null;
      const aspectRatio = entry.aspectRatio;
      const width = toPositiveInteger(aspectRatio?.["width"]);
      const height = toPositiveInteger(aspectRatio?.["height"]);
      const alt = normalizeAlt(entry.alt);
      const gif = entry.presentation === "gif" && mediaType.toLowerCase().startsWith("video/");

      return {
        attachmentId: `${objectUri}#attachment-${index + 1}`,
        mediaType,
        ...(url ? { url } : {}),
        ...(cid && isRawBlobCid(cid) ? { blobCid: cid, sha256: sha256HexFromRawBlobCid(cid) } : {}),
        ...(byteSize != null ? { byteSize } : {}),
        ...(alt ? { alt } : {}),
        ...(width != null ? { width } : {}),
        ...(height != null ? { height } : {}),
        ...(gif ? { presentation: "gif" as const } : {}),
        ...await captionsOf(entry.captions, repoDid, ctx),
      };
    }),
  );

  return attachments;
}

const MAX_CAPTIONS = 20;

/** A video's captions: files of the repo, served like its other media. */
async function captionsOf(value: unknown, repoDid: string, ctx: TranslationContext): Promise<{ captions?: CanonicalCaptions[] }> {
  if (!ctx.resolveBlobUrl) return {};
  const captions: CanonicalCaptions[] = [];
  for (const entry of toObjectArray(value).slice(0, MAX_CAPTIONS)) {
    const file = toPlainObject(entry["file"]);
    const cid = file?.["mimeType"] === "text/vtt" ? extractCid(file) : null;
    const url = cid ? await ctx.resolveBlobUrl(repoDid, cid) : null;
    const language = typeof entry["lang"] === "string" && /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(entry["lang"]) ? entry["lang"] : null;
    if (url && language) captions.push({ language, url });
  }
  return captions.length > 0 ? { captions } : {};
}

function collectMediaEmbeds(embed: unknown): Array<{
  blob: Record<string, unknown> | null;
  defaultMediaType: string;
  alt: unknown;
  aspectRatio: Record<string, unknown> | null;
  presentation?: unknown;
  captions?: unknown;
}> {
  const obj = toPlainObject(embed);
  if (!obj) {
    return [];
  }

  const type = typeof obj["$type"] === "string" ? obj["$type"] : "";
  if (type === "app.bsky.embed.images" || type === "app.bsky.embed.gallery") {
    return toObjectArray(type === "app.bsky.embed.gallery" ? obj["items"] : obj["images"]).map((entry) => ({
      blob: toPlainObject(entry["image"]),
      defaultMediaType: "image/*",
      alt: entry["alt"],
      aspectRatio: toPlainObject(entry["aspectRatio"]),
    }));
  }

  if (type === "app.bsky.embed.video") {
    return [
      {
        blob: toPlainObject(obj["video"]),
        defaultMediaType: "video/*",
        alt: obj["alt"],
        aspectRatio: toPlainObject(obj["aspectRatio"]),
        presentation: obj["presentation"],
        captions: obj["captions"],
      },
    ];
  }

  if (type === "app.bsky.embed.recordWithMedia") {
    const media = toPlainObject(obj["media"]);
    if (media) {
      return collectMediaEmbeds(media);
    }
  }

  return [];
}

function toObjectArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is Record<string, unknown> => Boolean(toPlainObject(entry)));
}

/**
 * The link card a Bluesky post carries. Its text is the author's claim, so it
 * is cleaned and capped (the lexicon sets no limits); its link must be
 * http(s); its thumbnail is the repo's blob, served like the post's images.
 */
async function parseExternalEmbed(
  embed: unknown,
  repoDid: string,
  ctx: TranslationContext,
): Promise<CanonicalPostCreateIntent["content"]["linkPreview"]> {
  const root = toPlainObject(embed);
  const container = root?.["$type"] === "app.bsky.embed.recordWithMedia" ? toPlainObject(root["media"]) : root;
  if (container?.["$type"] !== "app.bsky.embed.external") return null;
  const external = toPlainObject(container["external"]);
  const uri = typeof external?.["uri"] === "string" ? sanitizeCardUri(external["uri"]) : null;
  if (!external || !uri) return null;
  const title = cleanText(external["title"], 300) ?? new URL(uri).hostname;
  const description = cleanText(external["description"], 1000, { multiline: true }) ?? null;
  const thumbBlob = toPlainObject(external["thumb"]);
  const thumbCid = extractCid(thumbBlob);
  const thumbMime = typeof thumbBlob?.["mimeType"] === "string" ? thumbBlob["mimeType"] : "";
  const thumbUrl = thumbCid && thumbMime.startsWith("image/") && ctx.resolveBlobUrl
    ? await ctx.resolveBlobUrl(repoDid, thumbCid).catch(() => null)
    : null;
  return { uri, title, description, thumbUrl: thumbUrl ?? null };
}

function sanitizeCardUri(value: string): string | null {
  if (value.length > 2048) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function toPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function extractCid(blob: Record<string, unknown> | null): string | null {
  if (!blob) {
    return null;
  }

  const ref = toPlainObject(blob["ref"]);
  const link = typeof ref?.["$link"] === "string" ? ref["$link"].trim() : "";
  return link || null;
}

function toPositiveInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.floor(value);
}

function normalizeAlt(value: unknown): string | null {
  const cleaned = cleanText(value, 1000, { multiline: true });
  if (!cleaned) {
    return null;
  }
  return cleaned.length >= 1000 ? `${truncateGraphemes(cleaned, 999)}…` : cleaned;
}

function toIsoTimestamp(value: string | null | undefined): string | null {
  if (!value) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}
