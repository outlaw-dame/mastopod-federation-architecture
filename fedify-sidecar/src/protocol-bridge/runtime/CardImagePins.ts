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
 * takedowns apply to it, including suspension of the posting account (its
 * ActivityPub actor and DID are linked to the copy). A deleted post releases
 * its images; a release the pipeline couldn't take is kept and retried until
 * it lands, so an outage never keeps a deleted post's image for good.
 *
 * When the pipeline can't answer a pin, the card keeps the page's own image URL.
 */
export interface CardImagePinsOptions {
  /** The media pipeline's internal origin (e.g. http://media-pipeline:8090). */
  pipelineBaseUrl: string;
  /** Its internal bearer token. */
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  /** Where failed releases wait for a retry (shared across replicas: Redis). */
  retryStore?: ReleaseRetryStore;
  now?: () => number;
}

/** Releases the pipeline couldn't take yet, retried until they land. */
export interface ReleaseRetryStore {
  /** Schedules holder at dueAt; `since` (the first failure) is kept if already set. */
  schedule(holder: string, dueAt: number, since: number): Promise<void>;
  /** Up to `limit` holders due at `now`, each with its first failure time. */
  due(now: number, limit: number): Promise<Array<{ holder: string; since: number }>>;
  remove(holder: string): Promise<void>;
}

/** The subset of an ioredis client the Redis store uses. */
export interface ReleaseRetryRedis {
  zadd(key: string, ...args: Array<string | number>): Promise<unknown>;
  zrangebyscore(
    key: string,
    min: string | number,
    max: string | number,
    limit: "LIMIT",
    offset: number,
    count: number,
  ): Promise<string[]>;
  zmscore(key: string, ...members: string[]): Promise<Array<string | null>>;
  zrem(key: string, ...members: string[]): Promise<unknown>;
}

export function redisReleaseRetryStore(redis: ReleaseRetryRedis, keyPrefix = "card-image-pins"): ReleaseRetryStore {
  const dueKey = `${keyPrefix}:release-due`;
  const sinceKey = `${keyPrefix}:release-since`;
  return {
    async schedule(holder, dueAt, since) {
      await redis.zadd(sinceKey, "NX", since, holder);
      await redis.zadd(dueKey, dueAt, holder);
    },
    async due(now, limit) {
      const holders = await redis.zrangebyscore(dueKey, "-inf", now, "LIMIT", 0, limit);
      if (holders.length === 0) return [];
      const since = await redis.zmscore(sinceKey, ...holders);
      return holders.map((holder, index) => ({ holder, since: Number(since[index] ?? now) }));
    },
    async remove(holder) {
      await redis.zrem(dueKey, holder);
      await redis.zrem(sinceKey, holder);
    },
  };
}

/** Process-local store, for tests and setups without Redis. */
export function memoryReleaseRetryStore(): ReleaseRetryStore {
  const entries = new Map<string, { dueAt: number; since: number }>();
  return {
    async schedule(holder, dueAt, since) {
      entries.set(holder, { dueAt, since: entries.get(holder)?.since ?? since });
    },
    async due(now, limit) {
      return [...entries]
        .filter(([, entry]) => entry.dueAt <= now)
        .sort((a, b) => a[1].dueAt - b[1].dueAt)
        .slice(0, limit)
        .map(([holder, entry]) => ({ holder, since: entry.since }));
    },
    async remove(holder) {
      entries.delete(holder);
    },
  };
}

const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 60 * 60_000;
const RETRY_BATCH = 50;

/** Next try: half the time it has been failing, between 30 s and an hour. */
function retryDelay(failingForMs: number): number {
  return Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, Math.floor(failingForMs / 2)));
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** The pipeline answered, but not with success. */
class PipelineAnswer extends Error {
  public constructor(public readonly status: number) {
    super(`status ${status}`);
  }
}

/**
 * Worth trying again: no answer, a server error or "too many". A refusal
 * (400 invalid holder, 401) won't change by waiting, so it isn't retried.
 */
function retryable(error: unknown): boolean {
  if (!(error instanceof PipelineAnswer)) return true;
  return error.status >= 500 || error.status === 429 || error.status === 408;
}

export class CardImagePins {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retryStore: ReleaseRetryStore;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private retrying = false;

  public constructor(private readonly options: CardImagePinsOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 3000;
    this.retryStore = options.retryStore ?? memoryReleaseRetryStore();
    this.now = options.now ?? Date.now;
  }

  private async call(action: "pin" | "unpin", body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(
      `${this.options.pipelineBaseUrl.replace(/\/$/, "")}/internal/remote-media/${action}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${this.options.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    if (!response.ok) throw new PipelineAnswer(response.status);
    return (await response.json()) as Record<string, unknown>;
  }

  /**
   * Our link for imageUrl, pinned under holder and linked to the posting
   * account(s) so a suspension reaches it; null when the pipeline gave none.
   */
  public async keep(imageUrl: string, holder: string, accounts: readonly string[] = []): Promise<string | null> {
    try {
      const linked = [...new Set(accounts.filter((account) => typeof account === "string" && account.length > 0))].slice(0, 4);
      // `at`: our clock, the one our dated releases use (see release()).
      const answer = await this.call("pin", {
        url: imageUrl,
        holder,
        at: this.now(),
        ...(linked.length > 0 ? { accounts: linked } : {}),
      });
      // A post made again under the same id (an AT-URI's record key can be
      // reused) must not lose its new pin to an old, queued release.
      await this.retryStore.remove(holder).catch(() => undefined);
      return isHttpsUrl(answer["link"]) ? answer["link"] : null;
    } catch (error) {
      this.options.logger?.warn("Card image pin failed; the card keeps the page's image URL", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** Releases holder's images; when the pipeline can't take it now, it is retried later. */
  public async release(holder: string): Promise<void> {
    const now = this.now();
    try {
      // Dated: the pipeline keeps a pin made after this (a reused id or AT-URI).
      await this.call("unpin", { holder, before: now });
    } catch (error) {
      if (!retryable(error)) {
        this.options.logger?.warn("Card image release refused by the pipeline", {
          holder,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      this.options.logger?.warn("Card image release failed; it will be retried", {
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        await this.retryStore.schedule(holder, now + RETRY_MIN_MS, now);
      } catch (storeError) {
        this.options.logger?.warn("Card image release could not be queued for retry", {
          holder,
          error: storeError instanceof Error ? storeError.message : String(storeError),
        });
      }
    }
  }

  /** Retries the releases that are due. Returns how many landed. */
  public async retryDue(): Promise<number> {
    if (this.retrying) return 0;
    this.retrying = true;
    let landed = 0;
    try {
      const now = this.now();
      for (const { holder, since } of await this.retryStore.due(now, RETRY_BATCH)) {
        try {
          // Dated by the delete: should the holder have been pinned again
          // since (even while this batch was under way), the pipeline keeps
          // that newer pin.
          await this.call("unpin", { holder, before: since });
          await this.retryStore.remove(holder);
          landed += 1;
        } catch (error) {
          if (retryable(error)) await this.retryStore.schedule(holder, now + retryDelay(now - since), since);
          else await this.retryStore.remove(holder);
        }
      }
    } catch (error) {
      this.options.logger?.warn("Card image release retry failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.retrying = false;
    }
    return landed;
  }

  /** Starts retrying failed releases every intervalMs (never keeps the process alive). */
  public start(intervalMs = RETRY_MIN_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.retryDue(), intervalMs);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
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
  accounts: ReadonlyArray<string | null | undefined> = [],
): Promise<string | null> {
  if (!imageUrl) return null;
  if (!holder || !ctx?.keepCardImage) return imageUrl;
  try {
    const posting = accounts.filter((account): account is string => typeof account === "string" && account.length > 0);
    return (await ctx.keepCardImage(imageUrl, holder, posting)) ?? imageUrl;
  } catch {
    return imageUrl;
  }
}

/** Releases a deleted post's card images without holding up its translation. */
export function releaseCardImages(ctx: TranslationContext | undefined, holder: string | null | undefined): void {
  if (!holder || !ctx?.releaseCardImages) return;
  void ctx.releaseCardImages(holder).catch(() => undefined);
}
