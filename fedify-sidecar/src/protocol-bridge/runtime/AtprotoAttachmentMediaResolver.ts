import { attachmentSha256 } from "../canonical/CanonicalMedia.js";
import type { AtBlobUploadService } from "../../at-adapter/blob/AtBlobUploadService.js";
import type { AtAttachmentMediaHint } from "../ports/ProtocolBridgePorts.js";
import type { AttachmentMediaResolver } from "../adapters/AtprotoWriteGatewayPort.js";
import { ActivityPubBridgeMediaClient } from "./ActivityPubBridgeMediaClient.js";

export interface AtprotoAttachmentMediaResolverLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export class AtprotoAttachmentMediaResolver implements AttachmentMediaResolver {
  public constructor(
    private readonly mediaClient: ActivityPubBridgeMediaClient,
    private readonly blobUploadService: AtBlobUploadService,
    private readonly logger?: AtprotoAttachmentMediaResolverLogger,
  ) {}

  public async resolveAttachmentBlob(
    did: string,
    attachment: AtAttachmentMediaHint,
    scope: {
      canonicalIntentId?: string | null;
      canonicalRefIdHint?: string | null;
      collection: string;
      rkey?: string | null;
    },
  ): Promise<unknown | null> {
    const profile = attachment.mediaType.toLowerCase().startsWith("video/") ? "post-video" : "post-image";

    // Canonical media first: when the attachment names its asset by SHA-256
    // (digestMultibase), the media pipeline already holds the processed bytes
    // ActivityPub publishes, so ATProto gets the same bytes without a fetch.
    // The digest is the attachment's own claim, so it is used only when the
    // pipeline confirms that asset is the one at the attachment's URL;
    // otherwise any known hash (say, a followers-only image) could be named
    // and published as a public blob. Unconfirmed, the URL's bytes are used.
    const sha256 = attachmentSha256(attachment);
    if (
      sha256
      && attachment.mediaType.includes("/")
      && !attachment.mediaType.endsWith("/*")
      && (await this.assetIsAtAttachmentUrl(did, sha256, attachment))
    ) {
      try {
        return await this.prepare({ did, profile, sha256, mimeType: attachment.mediaType });
      } catch (error) {
        this.logger?.warn("Canonical media asset not available by hash; fetching the attachment instead", {
          did,
          attachmentId: attachment.attachmentId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (!attachment.url) {
      return null;
    }

    const resolved = await this.mediaClient.resolve(attachment.url);
    if (!resolved) {
      this.logger?.warn("Protocol bridge attachment media could not be resolved and will be rejected", {
        did,
        collection: scope.collection,
        rkey: scope.rkey ?? null,
        attachmentId: attachment.attachmentId,
        attachmentUrl: attachment.url,
        canonicalIntentId: scope.canonicalIntentId ?? null,
      });
      return null;
    }

    if (!mimeMatchesExpected(attachment.mediaType, resolved.mimeType)) {
      this.logger?.warn("Protocol bridge attachment media MIME mismatch detected", {
        did,
        collection: scope.collection,
        rkey: scope.rkey ?? null,
        attachmentId: attachment.attachmentId,
        attachmentUrl: attachment.url,
        expectedMimeType: attachment.mediaType,
        resolvedMimeType: resolved.mimeType,
        canonicalIntentId: scope.canonicalIntentId ?? null,
      });
      return null;
    }

    // Fetched bytes are the author's upload; the pipeline makes the same
    // privacy-processed rendition ActivityPub gets (location and other
    // metadata removed, sized for the lexicon) before it becomes a blob.
    return this.prepare({
      did,
      profile,
      mimeType: resolved.mimeType,
      bytes: resolved.bytes,
    });
  }

  public async resolveCaptionsBlob(did: string, url: string): Promise<unknown | null> {
    const file = await this.mediaClient.resolve(url);
    if (!file || file.mimeType !== "text/vtt") return null;
    return (await this.blobUploadService.ensureCaptions?.(did, file.bytes)) ?? null;
  }

  /** The blob with the size of what was made, so that a post's picture has its shape before it loads. */
  private prepare(input: Parameters<AtBlobUploadService["ensureRendition"]>[0]): Promise<unknown> {
    return this.blobUploadService.ensureSizedRendition?.(input) ?? this.blobUploadService.ensureRendition(input);
  }

  /** Whether the media store holds the asset under this hash at the attachment's own URL. */
  private async assetIsAtAttachmentUrl(did: string, sha256: string, attachment: AtAttachmentMediaHint): Promise<boolean> {
    if (!attachment.url || !this.blobUploadService.canonicalAssetUrl) return false;
    try {
      const assetUrl = await this.blobUploadService.canonicalAssetUrl(sha256, attachment.mediaType);
      if (assetUrl && sameUrl(assetUrl, attachment.url)) return true;
      this.logger?.warn("Attachment digest does not name the asset at its URL; resolving the attachment by URL", {
        did,
        attachmentId: attachment.attachmentId,
        attachmentUrl: attachment.url,
      });
      return false;
    } catch (error) {
      this.logger?.warn("Canonical media asset lookup failed; resolving the attachment by URL", {
        did,
        attachmentId: attachment.attachmentId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
}

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

function mimeMatchesExpected(expected: string, actual: string): boolean {
  const normalizedExpected = expected.trim().toLowerCase();
  const normalizedActual = actual.trim().toLowerCase();
  if (!normalizedExpected) {
    return true;
  }
  if (normalizedExpected === normalizedActual) {
    return true;
  }

  const [expectedType, expectedSubtype] = normalizedExpected.split("/", 2);
  const [actualType] = normalizedActual.split("/", 2);
  if (!expectedType || !actualType) {
    return false;
  }

  return expectedSubtype === "*" && expectedType === actualType;
}
