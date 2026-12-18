import type { CanonicalDirectMessageIntent, CanonicalIntent } from "../../canonical/CanonicalIntent.js";
import type { CanonicalFacet } from "../../canonical/CanonicalContent.js";
import type { TranslationContext } from "../../ports/ProtocolBridgePorts.js";
import type { ProtocolTranslator } from "../../registry/TranslatorRegistry.js";
import { buildCanonicalIntentId } from "../../idempotency/CanonicalIntentIdBuilder.js";
import { htmlToCanonicalBlocks } from "../../text/HtmlToCanonicalBlocks.js";
import { collectApCustomEmojis } from "../../../utils/apCustomEmojis.js";
import {
  buildAttachments,
  buildTagFacets,
  buildInlineLinkAndTagFacets,
  mergeFacets,
  resolveOptionalObjectRef,
  getActorId,
  extractFirstUrl,
  asString,
  deriveAudience,
  toRecipientArray,
} from "./shared.js";
import { z } from "zod";

const actorSchema = z.union([
  z.string().min(1),
  z.object({ id: z.string().min(1) }).passthrough(),
]);

const recipientListSchema = z.union([
  z.string().url(),
  z.array(z.string().url()),
]).optional();

const directMessageActivitySchema = z.object({
  id: z.string().min(1),
  type: z.literal("Create"),
  actor: actorSchema,
  published: z.string().optional(),
  to: recipientListSchema,
  cc: recipientListSchema,
  object: z.object({
    type: z.literal("Note"),
    content: z.string(),
    attributedTo: z.string().url().optional(),
    id: z.string().optional(),
    published: z.string().optional(),
    inReplyTo: z.unknown().optional(),
    context: z.unknown().optional(),
    url: z.unknown().optional(),
    tag: z.unknown().optional(),
    attachment: z.unknown().optional(),
    quote: z.string().optional(),
    quoteUrl: z.string().optional(),
    quoteUri: z.string().optional(),
    _misskey_quote: z.string().optional(),
  }).passthrough().optional(),
});

export type DirectMessageActivity = z.infer<typeof directMessageActivitySchema>;

/** Maximum allowed message text length. */
const MAX_TEXT_LEN = 10_000;

/**
 * The people a `Create(Note)` is addressed to, if and only if it is a direct
 * message; null for any other audience.
 *
 * A direct message is addressed only to individual actors. It is not one when
 * the public audience appears in `to` or `cc` in any form (public or
 * unlisted), or when any recipient is a collection such as the sender's
 * followers or following (followers-only). This follows Mastodon's
 * visibility rule, which most servers share. The activity's and the
 * object's addressing are both read, because servers set one, the other or
 * both, and recipients in `cc` count as well as those in `to`.
 */
export function directMessageRecipients(activity: DirectMessageActivity): string[] | null {
  const object = activity.object as Record<string, unknown> | undefined;
  const to = [...toRecipientArray(activity.to), ...toRecipientArray(object?.["to"])];
  const cc = [...toRecipientArray(activity.cc), ...toRecipientArray(object?.["cc"])];
  if (deriveAudience(to, cc) !== "direct") return null;

  const actorId = getActorId(activity.actor);
  const collections = new Set<string>([`${actorId}/followers`, `${actorId}/following`]);
  if (typeof activity.actor === "object") {
    for (const key of ["followers", "following"]) {
      const value = (activity.actor as Record<string, unknown>)[key];
      if (typeof value === "string") collections.add(value);
    }
  }

  const recipients = [...new Set([...to, ...cc])].filter((r) => r !== actorId);
  if (recipients.some((r) => collections.has(r) || /\/(followers|following)(\/|$|\?|#)/.test(r))) {
    return null;
  }
  return recipients.length > 0 ? recipients : null;
}

/**
 * Translator for ActivityPub direct messages (1-to-1 and group DMs).
 *
 * Matches `Create(Note)` addressed only to individual actors (see
 * `directMessageRecipients`).
 * Must be registered before `CreateNoteTranslator` since both match `Create(Note)`.
 *
 * Rich content extracted per-message:
 *   - Attachments (image, audio, video, GIF, document)
 *   - Facets: mentions (scoped to conversation participants), private hashtags, links
 *   - Custom emoji
 *   - Link preview (first link-type facet URL)
 *   - inReplyTo / replyRoot / quoteOf for threading and quote-posts
 */
export class DirectMessageTranslator implements ProtocolTranslator<unknown> {
  public supports(input: unknown): boolean {
    try {
      const parsed = directMessageActivitySchema.safeParse(input);
      if (!parsed.success) return false;

      return directMessageRecipients(parsed.data) !== null;
    } catch {
      return false;
    }
  }

  public async translate(
    input: unknown,
    ctx: TranslationContext,
  ): Promise<CanonicalIntent | null> {
    return translateDirectMessageActivity(input, ctx);
  }
}

/**
 * Translate an ActivityPub `Create(Note)` direct message to a
 * `CanonicalDirectMessageIntent` with full rich-content extraction.
 */
export async function translateDirectMessageActivity(
  input: unknown,
  ctx: TranslationContext,
): Promise<CanonicalDirectMessageIntent | null> {
  const parsed = directMessageActivitySchema.safeParse(input);
  if (!parsed.success) return null;

  const activity = parsed.data;
  const toRecipients = directMessageRecipients(activity);
  if (!toRecipients) return null;

  const now = (ctx.now ?? (() => new Date()))();
  const actorId = getActorId(activity.actor);

  // Resolve all participant refs in parallel
  const [sourceAccountRef, ...recipientRefs] = await Promise.all([
    ctx.resolveActorRef({ activityPubActorUri: actorId }),
    ...toRecipients.map((uri) => ctx.resolveActorRef({ activityPubActorUri: uri })),
  ]);

  if (!sourceAccountRef || recipientRefs.some((r) => !r)) return null;

  // Safe: we just verified every element is truthy above
  const allRecipientRefs = recipientRefs as NonNullable<(typeof recipientRefs)[number]>[];
  const primaryRecipient = allRecipientRefs[0];
  if (!primaryRecipient) return null;
  const additionalRecipients = allRecipientRefs.slice(1);

  // Participant set for mention scoping: sender + all recipients
  const participantUris = new Set<string>([
    actorId,
    ...toRecipients,
  ]);

  const objectContent = asString(activity.object?.["content"]) ?? "";
  // eslint-disable-next-line no-control-regex
  const sanitizedContent = objectContent.replace(/\x00/g, "").slice(0, MAX_TEXT_LEN);

  const { plaintext, blocks: _blocks } = htmlToCanonicalBlocks(sanitizedContent);
  const text = plaintext.slice(0, MAX_TEXT_LEN);

  // The schema requires the activity id, so a message always has a stable id.
  const messageId = activity.object?.id ?? activity.id;

  const attachments = buildAttachments(activity.object?.["attachment"], messageId);
  const customEmojis = collectApCustomEmojis(activity.object?.["tag"], {
    referencedText: [sanitizedContent],
    fallbackDomain: actorId,
  });

  const rawTagFacets = await buildTagFacets(text, activity.object?.["tag"], ctx);
  const inlineFacets = buildInlineLinkAndTagFacets(text);
  const mergedFacets = mergeFacets(rawTagFacets, inlineFacets);

  // Scope mentions to conversation participants; mark all hashtags as private
  const facets: CanonicalFacet[] = mergedFacets.flatMap((facet): CanonicalFacet[] => {
    if (facet.type === "tag") {
      return [{ ...facet, private: true }];
    }
    if (facet.type === "mention") {
      const uri = facet.target.activityPubActorUri;
      if (uri && participantUris.has(uri)) return [facet];
      return []; // drop mentions of non-participants
    }
    return [facet];
  });

  // No link preview for direct messages: fetching the page (and asking Safe
  // Browsing about it) would tell outside services that a private message
  // contained that link. Bluesky chat shows no external cards either.
  const linkPreview: CanonicalDirectMessageIntent["linkPreview"] = null;

  const inReplyTo = await resolveOptionalObjectRef(activity.object?.["inReplyTo"], ctx);

  // FEP-2931: strip "/context" suffix from context URL to derive thread root
  const rawContext = activity.object?.["context"];
  const contextId = asString(rawContext) ?? extractFirstUrl(rawContext);
  const rootId = contextId?.replace(/\/context$/, "") ?? null;
  const replyRoot = rootId
    ? await ctx.resolveObjectRef({
        canonicalObjectId: rootId,
        activityPubObjectId: /^https?:\/\//.test(rootId) ? rootId : null,
        canonicalUrl: /^https?:\/\//.test(rootId) ? rootId : null,
      })
    : inReplyTo;

  // Quote-post support: FEP-044f + Misskey compat aliases
  const rawQuote =
    activity.object?.["quote"] ??
    activity.object?.["quoteUrl"] ??
    activity.object?.["quoteUri"] ??
    activity.object?.["_misskey_quote"];
  const quoteOf = rawQuote ? await resolveOptionalObjectRef(rawQuote, ctx) : null;

  const timestamp =
    asString(activity.object?.["published"]) ?? activity.published ?? now.toISOString();

  const draft: Omit<CanonicalDirectMessageIntent, "canonicalIntentId"> = {
    kind: "DirectMessage",
    sourceProtocol: "activitypub",
    sourceEventId: activity.id,
    sourceAccountRef,
    createdAt: timestamp,
    observedAt: now.toISOString(),
    visibility: "direct",
    provenance: {
      originProtocol: "activitypub",
      originEventId: activity.id,
      originAccountId: sourceAccountRef.canonicalAccountId ?? null,
      mirroredFromCanonicalIntentId: null,
      projectionMode: "native",
    },
    warnings: [],
    sender: sourceAccountRef,
    recipient: primaryRecipient,
    additionalRecipients,
    text,
    messageId,
    timestamp,
    facets,
    attachments,
    customEmojis,
    linkPreview,
    inReplyTo,
    replyRoot,
    quoteOf,
  };

  return {
    ...draft,
    canonicalIntentId: buildCanonicalIntentId(draft),
  };
}
