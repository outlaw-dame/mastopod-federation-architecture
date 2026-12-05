import { z } from "zod";
import type { CanonicalIntent, CanonicalPostCreateIntent, CanonicalPostEditIntent } from "../../canonical/CanonicalIntent.js";
import type { CanonicalProvenance } from "../../canonical/CanonicalEnvelope.js";
import { createParagraphBlocks } from "../../canonical/CanonicalContent.js";
import { buildCanonicalIntentId } from "../../idempotency/CanonicalIntentIdBuilder.js";
import type { TranslationContext } from "../../ports/ProtocolBridgePorts.js";
import type { ProtocolTranslator } from "../../registry/TranslatorRegistry.js";
import { htmlToCanonicalBlocks } from "../../text/HtmlToCanonicalBlocks.js";
import { canonicalBlocksToHtml } from "../../text/CanonicalBlocksToHtml.js";
import type { CanonicalWarning } from "../../canonical/CanonicalWarnings.js";
import { renderMarkdownToHtml } from "../../../utils/markdown.js";
import { fetchOpenGraph } from "../../../utils/opengraph.js";
import {
  ACTIVITYPODS_CUSTOM_EMOJIS_FIELD,
  activityPodsEmbeddedCustomEmojiFieldSchema,
  parseActivityPodsCustomEmojiField,
} from "../../../at-adapter/lexicon/ActivityPodsEmojiLexicon.js";

// Existing persisted bridge records used a draft, Markdown-based shape.
// Native Standard.site textContent is plaintext, never Markdown or HTML.
const legacyRecordSchema = z.object({
  $type: z.literal("site.standard.document"),
  site: z.never().optional(),
  textContent: z.never().optional(),
  title: z.string().optional().nullable(),
  summary: z.string().optional().nullable(),
  text: z.string().max(100_000),
  publishedAt: z.string().optional(),
  url: z.string().url().optional().nullable(),
  [ACTIVITYPODS_CUSTOM_EMOJIS_FIELD]: activityPodsEmbeddedCustomEmojiFieldSchema.optional(),
}).transform(record => ({ ...record, standard: false as const, omitted: false }));

const publicationRef = /^at:\/\/did:[a-z0-9]+:[A-Za-z0-9.:%_-]+\/site\.standard\.publication\/[A-Za-z0-9._~:-]{1,512}$/u;

function publicationUrl(site: string, path?: string): string | null {
  if (publicationRef.test(site)) return null; // resolve only through a verified publication adapter
  try {
    const base = new URL(site);
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash ||
        /[\u0000-\u0020\u007f\\]/u.test(site)) return null;
    if (path !== undefined && (!path.startsWith("/") || path.startsWith("//") ||
        /[\u0000-\u0020\u007f\\]/u.test(path))) return null;
    const target = new URL(base.href.replace(/\/+$/u, "") + (path ?? ""));
    if (target.origin !== base.origin || target.username || target.password) return null;
    return target.href;
  } catch { return null; }
}

const standardRecordSchema = z.object({
  $type: z.literal("site.standard.document"),
  site: z.string().min(1).max(4096),
  path: z.string().max(8192).optional(),
  title: z.string().max(5000),
  description: z.string().max(30000).optional(),
  textContent: z.string().max(100_000).optional(),
  publishedAt: z.string().datetime({ offset: true }),
  // Until canonical label handling is verified, do not introduce a new
  // unlabeled public projection for explicitly labeled native documents.
  labels: z.never().optional(),
  content: z.unknown().optional(),
  coverImage: z.unknown().optional(),
  tags: z.unknown().optional(),
  bskyPostRef: z.unknown().optional(),
  links: z.unknown().optional(),
  contributors: z.unknown().optional(),
  updatedAt: z.unknown().optional(),
  [ACTIVITYPODS_CUSTOM_EMOJIS_FIELD]: activityPodsEmbeddedCustomEmojiFieldSchema.optional(),
}).superRefine((record,ctx) => {
  if (!publicationRef.test(record.site) && !publicationUrl(record.site,record.path)) {
    ctx.addIssue({code:z.ZodIssueCode.custom,message:"Invalid Standard.site publication URL or path"});
  }
  if (record.path !== undefined && (!record.path.startsWith("/") ||
      record.path.startsWith("//") || /[\u0000-\u0020\u007f\\]/u.test(record.path))) {
    ctx.addIssue({code:z.ZodIssueCode.custom,message:"Invalid Standard.site document path"});
  }
}).transform(record => ({
  $type: record.$type, standard: true as const,
  title: record.title, summary: record.description,
  text: record.textContent ?? "",
  publishedAt: record.publishedAt,
  url: publicationUrl(record.site,record.path),
  omitted: [record.content,record.coverImage,record.tags,record.bskyPostRef,
    record.links,record.contributors,record.updatedAt].some(value => value !== undefined),
  [ACTIVITYPODS_CUSTOM_EMOJIS_FIELD]: record[ACTIVITYPODS_CUSTOM_EMOJIS_FIELD],
}));

const recordSchema = z.union([standardRecordSchema,legacyRecordSchema]);

const bridgeSchema = z.object({
  originProtocol: z.enum(["activitypub", "atproto"]),
  originEventId: z.string().min(1),
  originAccountId: z.string().optional(),
  mirroredFromCanonicalIntentId: z.string().optional().nullable(),
  projectionMode: z.enum(["native", "mirrored"]).optional(),
}).optional();

const directEnvelopeSchema = z.object({
  repoDid: z.string().startsWith("did:"),
  uri: z.string().startsWith("at://").optional(),
  cid: z.string().optional(),
  rkey: z.string().optional(),
  canonicalRefId: z.string().optional(),
  operation: z.enum(["create", "update"]).optional(),
  bridge: bridgeSchema,
  record: recordSchema,
}).superRefine((envelope,ctx) => {
  if (!envelope.record.standard) return;
  const prefix = "at://" + envelope.repoDid + "/site.standard.document/";
  const rkey = envelope.rkey ?? (envelope.uri?.startsWith(prefix)
    ? envelope.uri.slice(prefix.length) : "");
  if (!/^did:[a-z0-9]+:[A-Za-z0-9.:%_-]+$/u.test(envelope.repoDid) ||
      !rkey || !/^[A-Za-z0-9._~:-]{1,512}$/u.test(rkey) || rkey === "." || rkey === ".." ||
      (envelope.uri !== undefined && envelope.uri !== prefix + rkey)) {
    ctx.addIssue({code:z.ZodIssueCode.custom,message:"Native document repository identity mismatch"});
  }
});

const ingressEnvelopeSchema = z.object({
  seq: z.number().int().nonnegative().optional(),
  eventType: z.literal("#commit"),
  did: z.string().startsWith("did:"),
  source: z.string().optional(),
  verifiedAt: z.string().optional(),
  bridge: bridgeSchema,
  commit: z.object({
    operation: z.enum(["create", "update"]),
    collection: z.literal("site.standard.document"),
    rkey: z.string(),
    cid: z.string().nullable().optional(),
    canonicalRefId: z.string().optional(),
    record: recordSchema.nullable().optional(),
    bridge: z.object({
      canonicalIntentId: z.string(),
      sourceProtocol: z.enum(["activitypub", "atproto"]),
      provenance: z.object({
        originProtocol: z.enum(["activitypub", "atproto"]),
        originEventId: z.string(),
        originAccountId: z.string().optional().nullable(),
        mirroredFromCanonicalIntentId: z.string().optional().nullable(),
        projectionMode: z.enum(["native", "mirrored"]),
      }),
    }).optional(),
  }),
});

type DirectEnvelope = z.infer<typeof directEnvelopeSchema>;
type IngressEnvelope = z.infer<typeof ingressEnvelopeSchema>;

export class StandardSiteDocumentTranslator implements ProtocolTranslator<unknown> {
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
): Promise<CanonicalPostCreateIntent | CanonicalPostEditIntent> {
  const now = (ctx.now ?? (() => new Date()))();
  const sourceAccountRef = await ctx.resolveActorRef({ did: envelope.repoDid });
  const objectUri = envelope.uri ?? `at://${envelope.repoDid}/site.standard.document/${envelope.rkey ?? envelope.cid ?? "unknown"}`;
  const objectRef = await ctx.resolveObjectRef({
    canonicalObjectId: envelope.canonicalRefId ?? objectUri,
    atUri: objectUri,
    cid: envelope.cid ?? null,
    // A publication URL is a display link, not proof of object ownership.
    canonicalUrl: envelope.record.standard ? null : envelope.record.url ?? null,
  });
  const provenance = toProvenance(
    envelope.bridge,
    envelope.uri ?? objectUri,
    sourceAccountRef.canonicalAccountId ?? null,
  );

  const rawText = envelope.record.text;
  const legacyHtml = envelope.record.standard ? null : renderMarkdownToHtml(rawText);
  const blocks = legacyHtml?.trim()
    ? htmlToCanonicalBlocks(legacyHtml).blocks
    : createParagraphBlocks(rawText);
  const renderedHtml = legacyHtml ?? canonicalBlocksToHtml(blocks);
  const warnings: CanonicalWarning[] = [];
  if (envelope.record.standard) {
    if (!envelope.record.url) warnings.push({
      code: "AT_STANDARD_PUBLICATION_UNRESOLVED",
      message: "Publication reference requires verified resolution.", lossiness: "minor"
    });
    if (envelope.record.omitted) warnings.push({
      code: "AT_STANDARD_DOCUMENT_METADATA_UNMAPPED",
      message: "Additional Standard.site metadata is not projected by this compatibility slice.", lossiness: "minor"
    });
    if (!rawText) warnings.push({
      code: "AT_STANDARD_DOCUMENT_TEXT_UNAVAILABLE",
      message: "Native document has no plaintext body; content format needs a supported adapter.", lossiness: "major"
    });
  }

  // OpenGraph live preview — use the document's canonical URL if present.
  const previewUrl = envelope.record.url ?? null;
  // Native metadata is not an authorization to fetch an unverified publication.
  const ogData = previewUrl && !envelope.record.standard ? await fetchOpenGraph(previewUrl) : null;
  const linkPreview = ogData
      ? {
        uri: ogData.uri,
        title: ogData.title,
        description: ogData.description ?? null,
        thumbUrl: ogData.thumbUrl ?? null,
        ...(ogData.authorName ? { authorName: ogData.authorName } : {}),
        ...(ogData.authorUrl ? { authorUrl: ogData.authorUrl } : {}),
        ...(ogData.authors && ogData.authors.length > 0 ? { authors: ogData.authors } : {}),
      }
      : null;
  const customEmojis = parseActivityPodsCustomEmojiField(
    envelope.record[ACTIVITYPODS_CUSTOM_EMOJIS_FIELD],
  );

  const baseDraft = {
    sourceProtocol: "atproto" as const,
    sourceEventId: envelope.uri ?? objectUri,
    sourceAccountRef,
    createdAt: envelope.record.publishedAt ?? now.toISOString(),
    observedAt: now.toISOString(),
    visibility: "public" as const,
    provenance,
    warnings,
    object: objectRef,
    inReplyTo: null,
    content: {
      kind: "article" as const,
      title: envelope.record.title ?? null,
      summary: envelope.record.summary ?? null,
      plaintext: envelope.record.text,
      html: renderedHtml || null,
      language: null,
      blocks,
      facets: [],
      customEmojis,
      attachments: [],
      externalUrl: envelope.record.url ?? null,
      linkPreview,
    },
  };

  if (envelope.operation === "update") {
    const draft: Omit<CanonicalPostEditIntent, "canonicalIntentId"> = {
      kind: "PostEdit",
      ...baseDraft,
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
      bridge: envelope.commit.bridge
        ? {
            originProtocol: envelope.commit.bridge.provenance.originProtocol,
            originEventId: envelope.commit.bridge.provenance.originEventId,
            ...(typeof envelope.commit.bridge.provenance.originAccountId === "string"
              ? { originAccountId: envelope.commit.bridge.provenance.originAccountId }
              : {}),
            ...(typeof envelope.commit.bridge.provenance.mirroredFromCanonicalIntentId === "string"
              ? {
                  mirroredFromCanonicalIntentId:
                    envelope.commit.bridge.provenance.mirroredFromCanonicalIntentId,
                }
              : {}),
            projectionMode: envelope.commit.bridge.provenance.projectionMode,
          }
        : envelope.bridge,
      record: envelope.commit.record,
    },
    ctx,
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
