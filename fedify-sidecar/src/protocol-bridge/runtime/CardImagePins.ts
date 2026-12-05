import type { TranslationContext } from "../ports/ProtocolBridgePorts.js";

/**
 * Link-card images of our own posts, kept as our copy (as Bluesky does).
 *
 * When this server builds a card from a fetched page (a post by one of our
 * accounts that came without one), the page's image is pinned in the media
 * pipeline under the post's id or AT-URI: the pipeline fetches it now, strips
 * its metadata, keeps it while the post exists and serves it through the
 * signed link it returns. Both networks then get that link (the ATProto
 * thumbnail blob is made from the same copy), readers never contact the
 * linked site, the picture can't be swapped after the post is made, and
 * takedowns apply to it. A deleted post releases its images.
 *
 * When the pipeline can't answer, the card keeps the page's own image URL.
 */
export interface CardImagePinsOptions {
  /** The media pipeline's internal origin (e.g. http://media-pipeline:8090). */
  pipelineBaseUrl: string;
  /** Its internal bearer token. */
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export class CardImagePins {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  public constructor(private readonly options: CardImagePinsOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 3000;
  }

  private async call(action: "pin" | "unpin", body: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(
      `${this.options.pipelineBaseUrl.replace(/\/$/, "")}/internal/remote-media/${action}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${this.options.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    if (!response.ok) throw new Error(`status ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  }

  /** Our link for imageUrl, pinned under holder; null when the pipeline gave none. */
  public async keep(imageUrl: string, holder: string): Promise<string | null> {
    try {
      const answer = await this.call("pin", { url: imageUrl, holder });
      return isHttpsUrl(answer["link"]) ? answer["link"] : null;
    } catch (error) {
      this.options.logger?.warn("Card image pin failed; the card keeps the page's image URL", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  public async release(holder: string): Promise<void> {
    try {
      await this.call("unpin", { holder });
    } catch (error) {
      this.options.logger?.warn("Card image release failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Our copy of a fetched card's image (see TranslationContext.keepCardImage),
 * or the page's own image URL when there is no holder or no copy.
 */
export async function keepCardImage(
  ctx: TranslationContext | undefined,
  imageUrl: string | null | undefined,
  holder: string | null | undefined,
): Promise<string | null> {
  if (!imageUrl) return null;
  if (!holder || !ctx?.keepCardImage) return imageUrl;
  try {
    return (await ctx.keepCardImage(imageUrl, holder)) ?? imageUrl;
  } catch {
    return imageUrl;
  }
}

/** Releases a deleted post's card images without holding up its translation. */
export function releaseCardImages(ctx: TranslationContext | undefined, holder: string | null | undefined): void {
  if (!holder || !ctx?.releaseCardImages) return;
  void ctx.releaseCardImages(holder).catch(() => undefined);
}
