import { attachmentBlobCid } from "../canonical/CanonicalMedia.js";
import type { AtAccountResolver, AtSessionContext } from "../../at-adapter/auth/AtSessionTypes.js";
import {
  SUPPORTED_COLLECTIONS,
  type AtWriteGateway,
} from "../../at-adapter/writes/AtWriteTypes.js";
import { rkeyFitsCollection, tidFromSeed, validateRkey } from "../../at-adapter/repo/AtRkeyService.js";
import { sanitizeJsonObject } from "../../utils/safe-json.js";
import type {
  AtAttachmentMediaHint,
  AtProjectionCommand,
  AtprotoWritePort,
} from "../ports/ProtocolBridgePorts.js";
import { ProtocolBridgeAdapterError } from "./ProtocolBridgeAdapterError.js";
import { AT_IMAGE_ALT_MAX, AT_MAX_PICTURES, normalizeAltText, picturesEmbed, picturesOfEmbed } from "../projectors/atproto/post-shared.js";
import { isAtMediaDoesNotFitError } from "../../at-adapter/blob/AtBlobUploadService.js";
import type { AtRecordReader } from "../../at-adapter/repo/AtRecordReader.js";
import { ACTIVITYPODS_CUSTOM_EMOJIS_FIELD } from "../../at-adapter/lexicon/ActivityPodsEmojiLexicon.js";
import {
  ACTIVITYPODS_CONTENT_WARNING_FIELD,
  AT_SELF_LABELS_MAX,
  isRetainedAtSelfLabel,
} from "../canonical/CanonicalContentSafety.js";

export interface LinkPreviewThumbResolver {
  resolveThumbBlob(
    did: string,
    thumbUrl: string,
    scope: {
      canonicalIntentId?: string | null;
      canonicalRefIdHint?: string | null;
      externalUri?: string | null;
    },
  ): Promise<unknown | null>;
}

/** app.bsky.embed.video takes this many. */
const AT_CAPTIONS_MAX = 20;

export interface AttachmentMediaResolver {
  /** The attachment's blob ref, or `{ blob, width, height }` where the size of what was stored is known. */
  resolveAttachmentBlob(
    did: string,
    attachment: AtAttachmentMediaHint,
    scope: {
      canonicalIntentId?: string | null;
      canonicalRefIdHint?: string | null;
      collection: string;
      rkey?: string | null;
    },
  ): Promise<unknown | null>;
  /** A WebVTT file as a blob; null when it can't be read, isn't WebVTT or is over the lexicon's limit. */
  resolveCaptionsBlob?(did: string, url: string): Promise<unknown | null>;
}

export interface AtprotoWriteGatewayPortLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface AtprotoWriteGatewayPortOptions {
  maxCommandsPerBatch?: number;
  maxRecordBytes?: number;
  supportedCollections?: ReadonlySet<string>;
  linkPreviewThumbResolver?: LinkPreviewThumbResolver;
  attachmentMediaResolver?: AttachmentMediaResolver;
  /**
   * Reads the post record a projected edit replaces, so the edit can change only what an
   * ATProto post edit may change (text, languages, facets, alt text, added self-labels) and
   * keep the rest (createdAt, reply, embed, tags) exactly as stored. Without it an edit
   * rebuilds the whole record.
   */
  recordReader?: Pick<AtRecordReader, "getRecord">;
  logger?: AtprotoWriteGatewayPortLogger;
}

const POST_COLLECTION = "app.bsky.feed.post";
/**
 * Who may reply to a post and quote it. They have no ActivityPub side of their own, so they are kept in the repo as
 * they are (UnprojectedRecordWriteGateway), and put rather than created: a retried or later change writes the same key.
 */
export const GATE_COLLECTIONS: ReadonlySet<string> = new Set(["app.bsky.feed.threadgate", "app.bsky.feed.postgate"]);
const BRIDGED_COLLECTIONS: ReadonlySet<string> = new Set([...SUPPORTED_COLLECTIONS, ...GATE_COLLECTIONS]);
/** Fields an ATProto post edit may change; every other stored field is kept as it was. */
// The content warning travels in the text, and our copy of it in its own field (lifted back by
// BskyPostTranslator), so the two change together.
const EDITABLE_POST_FIELDS = ["text", "langs", "facets", ACTIVITYPODS_CUSTOM_EMOJIS_FIELD, ACTIVITYPODS_CONTENT_WARNING_FIELD] as const;

export class AtprotoWriteGatewayPort implements AtprotoWritePort {
  private readonly maxCommandsPerBatch: number;
  private readonly maxRecordBytes: number;
  private readonly supportedCollections: ReadonlySet<string>;
  private readonly linkPreviewThumbResolver?: LinkPreviewThumbResolver;
  private readonly attachmentMediaResolver?: AttachmentMediaResolver;
  private readonly recordReader?: Pick<AtRecordReader, "getRecord">;
  private readonly logger?: AtprotoWriteGatewayPortLogger;

  public constructor(
    private readonly writeGateway: AtWriteGateway,
    private readonly accountResolver: AtAccountResolver,
    options: AtprotoWriteGatewayPortOptions = {},
  ) {
    this.maxCommandsPerBatch = options.maxCommandsPerBatch ?? 8;
    this.maxRecordBytes = options.maxRecordBytes ?? 256_000;
    this.supportedCollections = options.supportedCollections ?? BRIDGED_COLLECTIONS;
    this.linkPreviewThumbResolver = options.linkPreviewThumbResolver;
    this.attachmentMediaResolver = options.attachmentMediaResolver;
    this.recordReader = options.recordReader;
    this.logger = options.logger;
  }

  public async apply(commands: AtProjectionCommand[]): Promise<void> {
    if (commands.length === 0) {
      return;
    }
    if (commands.length > this.maxCommandsPerBatch) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_BATCH_TOO_LARGE",
        `ATProto bridge batch exceeds maximum size ${this.maxCommandsPerBatch}.`,
      );
    }

    const prepared = commands.map((command) => this.prepareCommand(command));
    const repoIds = new Set(prepared.map((command) => command.repoDid));
    if (repoIds.size !== 1) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_MULTI_REPO_UNSUPPORTED",
        "A single ATProto bridge batch must target exactly one repository DID.",
      );
    }

    const repoDid = prepared[0]!.repoDid;
    const resolved = await this.accountResolver.resolveByIdentifier(repoDid);
    if (!resolved) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_REPO_NOT_LOCAL",
        `No active local ATProto account binding was found for ${repoDid}.`,
        404,
      );
    }
    if (resolved.atprotoSource !== "local" || !resolved.atprotoManaged) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_EXTERNAL_REPO_UNSUPPORTED",
        `Projected writes are only allowed for locally managed ATProto repos. Refusing ${repoDid}.`,
        403,
      );
    }
    if (resolved.did !== repoDid) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_REPO_DID_MISMATCH",
        `Resolved repo DID ${resolved.did} does not match projected repo ${repoDid}.`,
      );
    }

    const auth: AtSessionContext = {
      canonicalAccountId: resolved.canonicalAccountId,
      did: resolved.did,
      handle: resolved.handle,
      scope: "full",
    };

    for (const command of prepared) {
      if (GATE_COLLECTIONS.has(command.collection) && command.kind !== "deleteRecord") {
        await this.writeGateway.putRecord(
          { repo: resolved.did, collection: command.collection, rkey: command.rkey!, validate: true, record: command.record! },
          auth,
        );
        continue;
      }
      switch (command.kind) {
        case "createRecord":
          await this.writeGateway.createRecord(
            {
              repo: resolved.did,
              collection: command.collection,
              ...(command.rkey ? { rkey: command.rkey } : {}),
              validate: true,
              record: await this.buildNativeRecord(command),
            },
            auth,
          );
          break;
        case "updateRecord": {
          const stored = await this.readStoredPost(resolved.did, command);
          await this.writeGateway.putRecord(
            {
              repo: resolved.did,
              collection: command.collection,
              rkey: command.rkey!,
              validate: true,
              record: stored
                ? await this.buildEditedPostRecord(command, stored.value)
                : await this.buildNativeRecord(command),
              ...(stored ? { swapRecord: stored.cid } : {}),
            },
            auth,
          );
          break;
        }
        case "deleteRecord":
          await this.writeGateway.deleteRecord(
            {
              repo: resolved.did,
              collection: command.collection,
              rkey: command.rkey!,
              ...(command.canonicalRefIdHint
                ? { bridgeCanonicalRefId: command.canonicalRefIdHint }
                : {}),
              ...(command.metadata
                ? {
                    bridgeMetadata: sanitizeJsonObject(command.metadata as unknown as Record<string, unknown>, {
                      maxBytes: this.maxRecordBytes,
                    }),
                  }
                : {}),
            },
            auth,
          );
          break;
        default:
          throw new ProtocolBridgeAdapterError(
            "AT_BRIDGE_COMMAND_INVALID",
            `Unsupported ATProto projection command kind: ${(command as { kind?: string }).kind ?? "unknown"}.`,
          );
      }
    }
  }

  private prepareCommand(command: AtProjectionCommand): AtProjectionCommand {
    if (!command.repoDid?.startsWith("did:")) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_REPO_DID_INVALID",
        "ATProto projected commands must target a concrete repository DID.",
      );
    }
    if (!this.supportedCollections.has(command.collection)) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_COLLECTION_UNSUPPORTED",
        `Collection ${command.collection} is not enabled on the native ATProto write path.`,
      );
    }

    if (command.kind === "createRecord" || command.kind === "updateRecord") {
      if (!command.record) {
        throw new ProtocolBridgeAdapterError(
          "AT_BRIDGE_RECORD_REQUIRED",
          `ATProto ${command.kind} requires a record payload for ${command.collection}.`,
        );
      }
    }

    if ((command.kind !== "createRecord" || GATE_COLLECTIONS.has(command.collection)) && !command.rkey) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_RKEY_REQUIRED",
        `ATProto ${command.kind} requires an rkey for ${command.collection}.`,
      );
    }
    if (command.rkey && !validateRkey(command.rkey)) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_RKEY_INVALID",
        `ATProto ${command.kind} received an invalid rkey for ${command.collection}.`,
      );
    }
    // A record under a key its lexicon doesn't allow is kept in the repo but left out of Bluesky's index, so the
    // write would look done and never show. Only new records are held to it: an edit or a delete of a record
    // written under an older key still has to reach that record.
    if (command.kind === "createRecord" && command.rkey && !rkeyFitsCollection(command.collection, command.rkey)) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_RKEY_NOT_TID",
        `ATProto ${command.kind} needs a TID record key for ${command.collection}.`,
      );
    }

    return {
      ...command,
      ...(command.record
        ? {
            record: sanitizeJsonObject(command.record, {
              maxBytes: this.maxRecordBytes,
            }),
          }
        : {}),
    };
  }

  /**
   * The stored post record this edit replaces, or null when there is nothing to patch (not a
   * post, no reader, no stored record, or the read failed: the edit then rebuilds the record).
   */
  private async readStoredPost(
    did: string,
    command: AtProjectionCommand,
  ): Promise<{ cid: string; value: Record<string, unknown> } | null> {
    if (!this.recordReader || command.collection !== POST_COLLECTION || !command.rkey) {
      return null;
    }
    try {
      const stored = await this.recordReader.getRecord(did, POST_COLLECTION, command.rkey);
      const value = toPlainObject(stored?.value);
      if (!stored || !value || value["$type"] !== POST_COLLECTION || typeof value["createdAt"] !== "string") {
        return null;
      }
      return { cid: stored.cid, value };
    } catch (error) {
      this.logger?.warn("ATProto bridge could not read the stored post for an edit; rebuilding the whole record", {
        repoDid: did,
        rkey: command.rkey,
        canonicalIntentId: command.metadata?.canonicalIntentId ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * A post edit as ATProto defines one: the stored record with only its editable fields
   * replaced. createdAt, reply and tags always stay as stored. The embed stays as stored when
   * the edit keeps the same media, link card or quote (only alt text changes); when the edit
   * really changes it, the embed is rebuilt, and Bluesky's app then keeps showing the earlier
   * version while every other reader of the repository sees the edit.
   */
  private async buildEditedPostRecord(
    command: AtProjectionCommand,
    stored: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const next = command.record ?? {};
    const patched: Record<string, unknown> = { ...stored };
    for (const field of EDITABLE_POST_FIELDS) {
      if (next[field] !== undefined) {
        patched[field] = next[field];
      } else {
        delete patched[field];
      }
    }

    const labels = mergeSelfLabels(stored["labels"], next["labels"]);
    if (labels) {
      patched["labels"] = labels;
    }

    const keptEmbed = keepStoredEmbed(toPlainObject(stored["embed"]), next, command.attachmentMediaHints ?? []);
    if (keptEmbed.kind === "kept") {
      if (keptEmbed.embed) {
        patched["embed"] = await this.withEditedCaptions(keptEmbed.embed, command);
      } else {
        delete patched["embed"];
      }
    } else {
      const rebuilt = await this.buildNativeRecord(command);
      if (rebuilt["embed"] !== undefined) {
        patched["embed"] = rebuilt["embed"];
      } else {
        delete patched["embed"];
      }
      this.logger?.warn("ATProto bridge post edit changes the post's media, link card or quote; Bluesky's app keeps the earlier version", {
        repoDid: command.repoDid,
        rkey: command.rkey ?? null,
        canonicalIntentId: command.metadata?.canonicalIntentId ?? null,
      });
    }

    if (command.canonicalRefIdHint) {
      patched["_bridgeCanonicalRefId"] = command.canonicalRefIdHint;
    }
    if (command.metadata) {
      patched["_bridgeMetadata"] = command.metadata;
    }
    return sanitizeJsonObject(patched, {
      maxBytes: this.maxRecordBytes,
    });
  }

  private async buildNativeRecord(command: AtProjectionCommand): Promise<Record<string, unknown>> {
    const record = command.record ? { ...command.record } : {};
    await this.attachResolvedMediaEmbed(record, command);
    await this.attachExternalEmbedThumb(record, command);
    if (command.canonicalRefIdHint) {
      record["_bridgeCanonicalRefId"] = command.canonicalRefIdHint;
    }
    if (command.metadata) {
      record["_bridgeMetadata"] = command.metadata;
    }
    return sanitizeJsonObject(record, {
      maxBytes: this.maxRecordBytes,
    });
  }

  private async attachResolvedMediaEmbed(
    record: Record<string, unknown>,
    command: AtProjectionCommand,
  ): Promise<void> {
    const hints = command.attachmentMediaHints ?? [];
    if (hints.length === 0) {
      return;
    }

    const existingEmbed = toPlainObject(record["embed"]);
    const existingType = typeof existingEmbed?.["$type"] === "string" ? existingEmbed["$type"] : null;
    if (
      existingType === "app.bsky.embed.images"
      || existingType === "app.bsky.embed.gallery"
      || existingType === "app.bsky.embed.video"
      || existingType === "app.bsky.embed.recordWithMedia"
    ) {
      return;
    }

    const preferredKind = selectPreferredAttachmentHintKind(hints);
    if (!preferredKind) {
      return;
    }

    const selectedHints = preferredKind === "video"
      ? hints.filter((attachment) => attachment.mediaType.toLowerCase().startsWith("video/")).slice(0, 1)
      : hints.filter((attachment) => attachment.mediaType.toLowerCase().startsWith("image/")).slice(0, AT_MAX_PICTURES);

    if (selectedHints.length === 0) {
      return;
    }

    if (preferredKind === "video") {
      const attachment = selectedHints[0]!;
      const resolved = await this.resolveAttachmentBlobUnlessTooLarge(command, attachment);
      if (!resolved) {
        return;
      }
      const mediaEmbed = buildVideoEmbed(resolved.blob, attachment);
      const captions = await this.resolveCaptions(command, attachment);
      if (captions.length > 0) {
        mediaEmbed["captions"] = captions;
      }
      record["embed"] = mergeEmbedWithResolvedMedia(existingEmbed, mediaEmbed);
      return;
    }

    const images = [];
    for (const attachment of selectedHints) {
      const resolved = await this.resolveAttachmentBlobUnlessTooLarge(command, attachment);
      if (resolved) {
        const { blob, width, height } = resolved;
        images.push(buildImageEntry(blob, width && height ? { ...attachment, width, height } : attachment));
      }
    }
    const mediaEmbed = picturesEmbed(images);
    if (mediaEmbed) {
      record["embed"] = mergeEmbedWithResolvedMedia(existingEmbed, mediaEmbed);
    }
  }

  /**
   * A kept embed with its video's captions as the edit has them. Where a captions file can't be used, the
   * stored one of that language stays.
   */
  private async withEditedCaptions(embed: Record<string, unknown>, command: AtProjectionCommand): Promise<Record<string, unknown>> {
    if (embed["$type"] === "app.bsky.embed.recordWithMedia") {
      const media = toPlainObject(embed["media"]);
      return media ? { ...embed, media: await this.withEditedCaptions(media, command) } : embed;
    }
    const attachment = (command.attachmentMediaHints ?? []).find((hint) => hint.mediaType.toLowerCase().startsWith("video/"));
    if (embed["$type"] !== "app.bsky.embed.video" || !attachment) return embed;
    const { captions: stored, ...video } = embed;
    const before = (Array.isArray(stored) ? stored : []).map(toPlainObject);
    const resolved = await this.resolveCaptions(command, attachment);
    const captions = (attachment.captions ?? []).slice(0, AT_CAPTIONS_MAX).flatMap(({ language }) =>
      resolved.find((entry) => entry["lang"] === language) ?? before.find((entry) => entry?.["lang"] === language) ?? []);
    return captions.length > 0 ? { ...video, captions } : video;
  }

  /** The video's captions as blobs. One that can't be used is left out: the video goes out without it. */
  private async resolveCaptions(
    command: AtProjectionCommand,
    attachment: AtAttachmentMediaHint,
  ): Promise<Array<Record<string, unknown>>> {
    const captions: Array<Record<string, unknown>> = [];
    for (const { language, url } of (attachment.captions ?? []).slice(0, AT_CAPTIONS_MAX)) {
      let file: unknown = null;
      try {
        file = await this.attachmentMediaResolver?.resolveCaptionsBlob?.(command.repoDid, url);
      } catch (error) {
        // Worth another try of the whole command, as for the video itself.
        if (error instanceof ProtocolBridgeAdapterError && error.transient) throw error;
      }
      if (isBlobRefLike(file)) {
        captions.push({ lang: language, file });
      } else {
        this.logger?.warn("Captions of a video could not be used on ATProto; the video goes out without them", {
          repoDid: command.repoDid,
          rkey: command.rkey ?? null,
          attachmentId: attachment.attachmentId,
          language,
        });
      }
    }
    return captions;
  }

  private async attachExternalEmbedThumb(
    record: Record<string, unknown>,
    command: AtProjectionCommand,
  ): Promise<void> {
    if (!this.linkPreviewThumbResolver || !command.linkPreviewThumbUrlHint) {
      return;
    }

    const embed = toPlainObject(record["embed"]);
    if (!embed || embed["$type"] !== "app.bsky.embed.external") {
      return;
    }

    const external = toPlainObject(embed["external"]);
    if (!external || external["thumb"] != null) {
      return;
    }

    const externalUri = typeof external["uri"] === "string" ? external["uri"].trim() : "";
    if (!externalUri) {
      return;
    }

    try {
      const thumbBlob = await this.linkPreviewThumbResolver.resolveThumbBlob(
        command.repoDid,
        command.linkPreviewThumbUrlHint,
        {
          canonicalIntentId: command.metadata?.canonicalIntentId ?? null,
          canonicalRefIdHint: command.canonicalRefIdHint ?? null,
          externalUri,
        },
      );
      if (thumbBlob) {
        external["thumb"] = thumbBlob as Record<string, unknown>;
      }
    } catch (error) {
      this.logger?.warn(
        "ATProto bridge link preview thumbnail resolution failed; continuing without embed thumbnail",
        {
          repoDid: command.repoDid,
          collection: command.collection,
          rkey: command.rkey ?? deriveFallbackRkey(command),
          thumbUrl: command.linkPreviewThumbUrlHint,
          externalUri,
          canonicalIntentId: command.metadata?.canonicalIntentId ?? null,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }

  /**
   * The attachment's blob, or null when the media does not fit the lexicon
   * limits and nothing can make a rendition that does (no media pipeline):
   * that one item is left out of the ATProto record, which still goes out,
   * while ActivityPub keeps the media.
   */
  private async resolveAttachmentBlobUnlessTooLarge(
    command: AtProjectionCommand,
    attachment: AtAttachmentMediaHint,
  ): Promise<ResolvedBlob | null> {
    try {
      return await this.resolveAttachmentBlob(command, attachment);
    } catch (error) {
      if (!isAtMediaDoesNotFitError(error)) {
        throw error;
      }
      this.logger?.warn("ATProto bridge attachment does not fit the lexicon limits; leaving it out of the ATProto record", {
        code: error.code,
        repoDid: command.repoDid,
        collection: command.collection,
        rkey: command.rkey ?? null,
        attachmentId: attachment.attachmentId,
        attachmentUrl: attachment.url ?? null,
        canonicalIntentId: command.metadata?.canonicalIntentId ?? null,
        profile: error.profile,
        mimeType: error.mimeType,
        size: error.size,
        maxSize: error.limit.maxSize,
        accept: [...error.limit.accept],
      });
      return null;
    }
  }

  private async resolveAttachmentBlob(
    command: AtProjectionCommand,
    attachment: AtAttachmentMediaHint,
  ): Promise<ResolvedBlob> {
    const inlineBlob = toInlineBlobRef(attachment);
    if (inlineBlob) {
      return { blob: inlineBlob };
    }

    if (!attachment.url) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_ATTACHMENT_BLOB_UNRESOLVED",
        `Attachment ${attachment.attachmentId} for ${command.collection} could not be resolved to an AT blob reference.`,
      );
    }

    if (!this.attachmentMediaResolver) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_ATTACHMENT_RESOLVER_MISSING",
        `Attachment ${attachment.attachmentId} for ${command.collection} requires bridge media resolution, but no resolver is configured.`,
      );
    }

    const resolved = await this.attachmentMediaResolver.resolveAttachmentBlob(
      command.repoDid,
      attachment,
      {
        canonicalIntentId: command.metadata?.canonicalIntentId ?? null,
        canonicalRefIdHint: command.canonicalRefIdHint ?? null,
        collection: command.collection,
        rkey: command.rkey ?? null,
      },
    );

    const sized = toPlainObject(resolved);
    const blob = isBlobRefLike(sized?.["blob"]) ? sized["blob"] : resolved;
    if (!blob || !isBlobRefLike(blob)) {
      throw new ProtocolBridgeAdapterError(
        "AT_BRIDGE_ATTACHMENT_BLOB_UNRESOLVED",
        `Attachment ${attachment.attachmentId} for ${command.collection} could not be uploaded to a native AT blob.`,
      );
    }

    const pixels = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
    return { blob, width: pixels(sized?.["width"]), height: pixels(sized?.["height"]) };
  }
}

interface ResolvedBlob {
  blob: Record<string, unknown>;
  width?: number | undefined;
  height?: number | undefined;
}

function mergeEmbedWithResolvedMedia(
  existingEmbed: Record<string, unknown> | null,
  mediaEmbed: Record<string, unknown>,
): Record<string, unknown> {
  const existingType = typeof existingEmbed?.["$type"] === "string" ? existingEmbed["$type"] : null;
  if (existingType === "app.bsky.embed.record") {
    return {
      $type: "app.bsky.embed.recordWithMedia",
      record: existingEmbed!["record"],
      media: mediaEmbed,
    };
  }

  return mediaEmbed;
}

type KeptEmbed = { kind: "kept"; embed: Record<string, unknown> | null } | { kind: "changed" };

/**
 * Whether a post edit keeps the stored embed. Kept: the same quote, the same link card, or the
 * same kind and number of media items (their alt text is updated in place, the one change
 * ATProto allows in an embed). Anything else is a change to the embed.
 */
function keepStoredEmbed(
  stored: Record<string, unknown> | null,
  next: Record<string, unknown>,
  hints: readonly AtAttachmentMediaHint[],
): KeptEmbed {
  const nextEmbed = toPlainObject(next["embed"]);
  const nextMedia = describeNextMedia(nextEmbed, hints);
  const storedType = typeof stored?.["$type"] === "string" ? stored["$type"] : null;

  if (!stored) {
    return !nextEmbed && !nextMedia ? { kind: "kept", embed: null } : { kind: "changed" };
  }

  if (storedType === "app.bsky.embed.external") {
    const storedUri = toPlainObject(stored["external"])?.["uri"];
    const nextUri = nextEmbed?.["$type"] === "app.bsky.embed.external"
      ? toPlainObject(nextEmbed["external"])?.["uri"]
      : undefined;
    return !nextMedia && typeof storedUri === "string" && storedUri === nextUri
      ? { kind: "kept", embed: withGifAlt(stored, nextEmbed) }
      : { kind: "changed" };
  }

  if (storedType === "app.bsky.embed.record") {
    return !nextMedia && quotedUri(stored) !== null && quotedUri(stored) === quotedUri(nextEmbed)
      ? { kind: "kept", embed: stored }
      : { kind: "changed" };
  }

  if (storedType === "app.bsky.embed.recordWithMedia") {
    const storedMedia = toPlainObject(stored["media"]);
    const nextMediaEmbed = toPlainObject(nextEmbed?.["media"]);
    const media = storedMedia?.["$type"] === "app.bsky.embed.external"
      ? externalUri(storedMedia) !== null && externalUri(storedMedia) === externalUri(nextMediaEmbed) ? withGifAlt(storedMedia, nextMediaEmbed) : null
      : keepStoredMedia(storedMedia, nextMedia);
    return media && quotedUri(stored) !== null && quotedUri(stored) === quotedUri(nextEmbed)
      ? { kind: "kept", embed: { ...stored, media } }
      : { kind: "changed" };
  }

  if (nextEmbed && (quotedUri(nextEmbed) !== null || nextEmbed["$type"] === "app.bsky.embed.external")) {
    return { kind: "changed" };
  }
  const media = keepStoredMedia(stored, nextMedia);
  return media ? { kind: "kept", embed: media } : { kind: "changed" };
}

function externalUri(embed: Record<string, unknown> | null): string | null {
  const uri = embed?.["$type"] === "app.bsky.embed.external" ? toPlainObject(embed["external"])?.["uri"] : null;
  return typeof uri === "string" ? uri : null;
}

/** A link to a GIF says the GIF's alt text, so an edit of that text shows; any other card stays as it was. */
function withGifAlt(stored: Record<string, unknown>, next: Record<string, unknown> | null): Record<string, unknown> {
  const card = toPlainObject(stored["external"]);
  const nextCard = toPlainObject(next?.["external"]);
  if (!card || !nextCard || !/\.gif(?:\?|$)/i.test(String(card["uri"]))) return stored;
  return { ...stored, external: { ...card, title: nextCard["title"], description: nextCard["description"] } };
}

interface NextMedia {
  kind: "images" | "video";
  alts: string[];
}

function describeNextMedia(
  nextEmbed: Record<string, unknown> | null,
  hints: readonly AtAttachmentMediaHint[],
): NextMedia | null {
  const embedMedia = nextEmbed?.["$type"] === "app.bsky.embed.recordWithMedia"
    ? toPlainObject(nextEmbed["media"])
    : nextEmbed;
  const nextPictures = picturesOfEmbed(embedMedia);
  if (nextPictures) {
    return {
      kind: "images",
      alts: nextPictures.entries.map((image) => normalizeAltText(asOptionalString(image["alt"]), AT_IMAGE_ALT_MAX)),
    };
  }
  if (embedMedia?.["$type"] === "app.bsky.embed.video") {
    return { kind: "video", alts: [normalizeAltText(asOptionalString(embedMedia["alt"]))] };
  }
  const kind = selectPreferredAttachmentHintKind(hints);
  if (kind === "video") {
    const video = hints.find((attachment) => attachment.mediaType.toLowerCase().startsWith("video/"))!;
    return { kind: "video", alts: [normalizeAltText(video.alt)] };
  }
  if (kind === "images") {
    return {
      kind: "images",
      alts: hints
        .filter((attachment) => attachment.mediaType.toLowerCase().startsWith("image/"))
        .slice(0, AT_MAX_PICTURES)
        .map((attachment) => normalizeAltText(attachment.alt, AT_IMAGE_ALT_MAX)),
    };
  }
  return null;
}

/** The stored media embed with alt text from the edit, or null when the media itself changed. */
function keepStoredMedia(
  stored: Record<string, unknown> | null,
  next: NextMedia | null,
): Record<string, unknown> | null {
  if (!stored || !next) {
    return null;
  }
  const pictures = picturesOfEmbed(stored);
  if (pictures && next.kind === "images") {
    const { key, entries } = pictures;
    // Another number of pictures is made anew, also where the record has only the first of them (see picturesEmbed):
    // it can't tell that from a picture that the edit added, and the same files give the same blobs.
    if (entries.length !== next.alts.length) {
      return null;
    }
    return {
      ...stored,
      [key]: entries.map((image, index) => ({ ...image, alt: next.alts[index] ?? "" })),
    };
  }
  if (stored["$type"] === "app.bsky.embed.video" && next.kind === "video") {
    const alt = next.alts[0] ?? "";
    const video: Record<string, unknown> = { ...stored };
    if (alt) {
      video["alt"] = alt;
    } else {
      delete video["alt"];
    }
    return video;
  }
  return null;
}

function quotedUri(embed: Record<string, unknown> | null): string | null {
  if (!embed) {
    return null;
  }
  const record = toPlainObject(embed["record"]);
  if (embed["$type"] === "app.bsky.embed.record") {
    return asOptionalString(record?.["uri"]) ?? null;
  }
  if (embed["$type"] === "app.bsky.embed.recordWithMedia") {
    return asOptionalString(toPlainObject(record?.["record"])?.["uri"]) ?? null;
  }
  return null;
}

/**
 * Self-labels after an edit: ATProto lets an edit add self-labels but not remove them, so the
 * stored labels are kept and any new ones are added, up to the lexicon's 10. When they do not
 * all fit, what is kept comes in this order: the self-applicable values Bluesky honours
 * (porn, sexual, nudity, graphic-media and the "!no-unauthenticated" restriction), stored or
 * requested; then the custom values the edit itself asks for; then the stored custom values,
 * which are the only ones ever dropped. An edit whose own labels cannot fit beside the
 * honoured values is refused, rather than written with some of what it asked for silently
 * missing (or with a post visible to logged-out viewers that was hidden from them).
 */
function mergeSelfLabels(stored: unknown, next: unknown): Record<string, unknown> | null {
  const storedLabels = toPlainObject(stored);
  const nextLabels = toPlainObject(next);
  if (!storedLabels && !nextLabels) {
    return null;
  }
  const storedEntries = selfLabelEntries(storedLabels);
  const requestedEntries = selfLabelEntries(nextLabels);
  const requestedVals = new Set(requestedEntries.map((entry) => entry.val));

  const seen = new Set<string>();
  const take = (entries: SelfLabelEntry[], keep: (val: string) => boolean): Array<Record<string, unknown>> => {
    const out: Array<Record<string, unknown>> = [];
    for (const entry of entries) {
      if (!seen.has(entry.val) && keep(entry.val)) {
        seen.add(entry.val);
        out.push(entry.label);
      }
    }
    return out;
  };
  const retained = take([...storedEntries, ...requestedEntries], isRetainedAtSelfLabel);
  const requestedCustom = take(requestedEntries, (val) => !isRetainedAtSelfLabel(val));
  const storedCustom = take(storedEntries, (val) => !isRetainedAtSelfLabel(val) && !requestedVals.has(val));

  const mustKeep = [...retained, ...requestedCustom];
  if (mustKeep.length > AT_SELF_LABELS_MAX) {
    throw new ProtocolBridgeAdapterError(
      "AT_BRIDGE_SELF_LABELS_TOO_MANY",
      `ATProto post edit asks for ${mustKeep.length} self-labels together with the post's content-safety `
        + `and visibility labels; a post may carry at most ${AT_SELF_LABELS_MAX}. The edit was not written.`,
      400,
      false,
      { retainedLabels: retained.length, requestedCustomLabels: requestedCustom.length, max: AT_SELF_LABELS_MAX },
    );
  }
  const values = [...mustKeep, ...storedCustom].slice(0, AT_SELF_LABELS_MAX);
  if (values.length === 0) {
    return storedLabels;
  }
  return {
    $type: "com.atproto.label.defs#selfLabels",
    ...(storedLabels ?? nextLabels),
    values,
  };
}

interface SelfLabelEntry {
  val: string;
  label: Record<string, unknown>;
}

function selfLabelEntries(labels: Record<string, unknown> | null): SelfLabelEntry[] {
  const list = Array.isArray(labels?.["values"]) ? labels["values"] : [];
  const entries: SelfLabelEntry[] = [];
  for (const entry of list) {
    const label = toPlainObject(entry);
    const val = asOptionalString(label?.["val"]);
    if (label && val) {
      entries.push({ val, label });
    }
  }
  return entries;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function toPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function deriveFallbackRkey(command: AtProjectionCommand): string {
  return tidFromSeed(`${command.repoDid}:${command.collection}:${command.metadata?.canonicalIntentId ?? ""}`);
}

function selectPreferredAttachmentHintKind(
  hints: readonly AtAttachmentMediaHint[],
): "video" | "images" | null {
  if (hints.some((attachment) => attachment.mediaType.toLowerCase().startsWith("video/"))) {
    return "video";
  }
  if (hints.some((attachment) => attachment.mediaType.toLowerCase().startsWith("image/"))) {
    return "images";
  }
  return null;
}

function toInlineBlobRef(attachment: AtAttachmentMediaHint): Record<string, unknown> | null {
  // Only a real ATProto blob CID may be copied into a record as-is. An IPFS CID
  // (or a digest alone) names bytes we may not hold as a blob, so those go
  // through the attachment media resolver, which stores the blob first.
  const blobCid = attachmentBlobCid(attachment);
  if (!blobCid || attachment.byteSize == null || attachment.byteSize < 0) {
    return null;
  }
  const mimeType = attachment.mediaType.trim();
  if (!mimeType.includes("/") || mimeType.endsWith("/*")) {
    return null;
  }
  return {
    $type: "blob",
    ref: {
      $link: blobCid,
    },
    mimeType,
    size: Math.floor(attachment.byteSize),
  };
}

function buildImageEntry(
  blob: Record<string, unknown>,
  attachment: AtAttachmentMediaHint,
): Record<string, unknown> {
  const image: Record<string, unknown> = {
    alt: normalizeAltText(attachment.alt, AT_IMAGE_ALT_MAX),
    image: blob,
  };

  if (
    Number.isFinite(attachment.width)
    && Number.isFinite(attachment.height)
    && (attachment.width ?? 0) > 0
    && (attachment.height ?? 0) > 0
  ) {
    image["aspectRatio"] = {
      width: Math.floor(attachment.width!),
      height: Math.floor(attachment.height!),
    };
  }

  return image;
}

function buildVideoEmbed(
  blob: Record<string, unknown>,
  attachment: AtAttachmentMediaHint,
): Record<string, unknown> {
  const embed: Record<string, unknown> = {
    $type: "app.bsky.embed.video",
    video: blob,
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

function isBlobRefLike(value: unknown): value is Record<string, unknown> {
  const blob = toPlainObject(value);
  const ref = toPlainObject(blob?.["ref"]);
  return Boolean(
    blob &&
    typeof ref?.["$link"] === "string" &&
    typeof blob["mimeType"] === "string" &&
    typeof blob["size"] === "number",
  );
}
