import type { AuthoritativeArticleSource } from "./AuthoritativeArticleSource.js";
import type { FeedMediaLinker } from "./FeedMediaLinker.js";
import type { PublicContentDocument } from "../search/models/PublicContentDocument.js";
import {
  HydratedArticleBodySchema, HydratedMediaSchema, HydratedObjectSchema,
  type HydratedObject, type HydrationOmittedReason,
} from "./contracts.js";
import { buildStructuredArticleBody } from "./StructuredArticleBody.js";

export type FullArticleReader = Pick<AuthoritativeArticleSource, "read" | "confirmAdmission">;
export type FullArticleHydrationResult =
  | { status: "found"; item: HydratedObject }
  | { status: "omitted"; reason: HydrationOmittedReason };

const omitted = (reason: HydrationOmittedReason): FullArticleHydrationResult => ({ status: "omitted", reason });

/** No production fallback to an index snippet, stale media or arbitrary source HTML. */
export async function hydrateFullArticle(
  candidate: PublicContentDocument, skeleton: HydratedObject, viewerId: string | undefined,
  reader: FullArticleReader, mediaLinker?: FeedMediaLinker,
): Promise<FullArticleHydrationResult> {
  try {
    const source = await reader.read(candidate, viewerId);
    if (source.status !== "found") {
      if (source.status === "not_found") return omitted("not_found");
      if (source.status === "not_allowed") return omitted("viewer_not_allowed");
      if (source.status === "stale" || source.status === "unavailable") return omitted("temporarily_unavailable");
      return omitted("full_content_unavailable");
    }
    if (source.nativeId !== skeleton.id || source.authorId !== skeleton.author?.id ||
        !candidate.protocolPresence.includes(source.protocol) ||
        (source.protocol === "at" && source.revision !== candidate.at?.cid)) {
      return omitted("invalid_request");
    }

    const draft = buildStructuredArticleBody(source);
    if (!draft) return omitted("full_content_unavailable");

    const slots = draft.mediaSources.length && mediaLinker
      ? (await mediaLinker.linkSlots([{ items: draft.mediaSources, account: source.authorId }]))[0] ?? []
      : [];
    const mediaSlots = draft.mediaSources.map((_item, index) => {
      const parsed = HydratedMediaSchema.safeParse(slots[index]);
      return parsed.success ? parsed.data : null;
    });
    const available = mediaSlots.filter(slot => slot !== null).length;
    const mediaAvailability = mediaSlots.length === 0 ? "none" : available === 0 ? "unavailable"
      : available < mediaSlots.length ? "partial" : "available";

    // Current source metadata replaces potentially stale indexed metadata.
    const title = metadataText(source.record[source.protocol === "ap" ? "name" : "title"], 500);
    const summary = source.protocol === "ap" && source.sourceSafety.sensitive === true
      ? undefined : metadataText(source.record[source.protocol === "ap" ? "summary" : "description"], 2048);
    const articleBody = HydratedArticleBodySchema.parse({
      representation: "structured-v1", format: draft.format, revision: source.revision,
      nodes: draft.nodes, mediaSlots, coverMediaIndex: draft.coverMediaIndex,
      attachmentMediaIndices: draft.attachmentMediaIndices,
    });

    // Do not use the card's old content, title, warning, attachment, or URL as
    // authoritative article data. The verified native identifier is retained.
    const { content: _preview, title: _indexedTitle, media: _indexedMedia, url: _indexedUrl,
      sourceSafety: _indexedSafety, articleBody: _oldBody, ...base } = skeleton;
    const item = HydratedObjectSchema.parse({
      ...base, ...(title ? { title } : {}), ...(summary ? { content: { summary } } : {}),
      contentCompleteness: "full", sourceSafety: source.sourceSafety,
      articleBody, mediaAvailability,
    });
    if (!(await reader.confirmAdmission(candidate, viewerId))) return omitted("viewer_not_allowed");
    return { status: "found", item };
  } catch {
    return omitted("temporarily_unavailable");
  }
}

function metadataText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return text ? text.slice(0, max) : undefined;
}
