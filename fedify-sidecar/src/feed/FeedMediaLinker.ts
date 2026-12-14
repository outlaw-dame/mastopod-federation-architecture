import type { PublicContentMediaItem } from "../search/models/PublicContentMedia.js";

/**
 * Turns stored media sources into the links feed readers get, the same way
 * for ActivityPub and ATProto media:
 *
 *   - media hosted here (our CDN, our pods, our PDS) is linked directly;
 *   - media from any other server (a fediverse instance, another PDS) is
 *     linked through the media pipeline's signed /media/proxy/ link, so the
 *     reader gets the processed copy (metadata removed, cached for 45 days
 *     after its last view, takedowns enforced) and never contacts the remote
 *     server itself.
 *
 * ATProto blobs are addressed by DID and CID: accounts hosted here resolve
 * through the local blob resolver (CDN copy once referenced), others through
 * their DID document's PDS endpoint.
 *
 * If the pipeline cannot make proxy links, remote media is left out rather
 * than linked to the remote server directly (no reader address leaks, no
 * unprocessed metadata).
 */
export interface HydratedMediaLink {
  url: string;
  previewUrl?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  alt?: string;
}

export interface FeedMediaLinkerDeps {
  /** Origins whose media is ours: CDN, pods, PDS. */
  localOrigins: string[];
  /** Pipeline internal API base URL and bearer token, for proxy links. */
  pipelineBaseUrl?: string;
  pipelineToken?: string;
  /** Blob URL for an ATProto account hosted here, or null when not ours. */
  resolveLocalBlobUrl?: (did: string, cid: string) => Promise<string | null>;
  /** PDS origin for any DID (from its DID document). */
  resolvePdsEndpoint?: (did: string) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  cacheSize?: number;
  /** After the pipeline fails to answer, how long feeds skip asking it (remote media left out meanwhile). */
  unavailableBackoffMs?: number;
  now?: () => number;
  logger?: { warn(meta: Record<string, unknown>, message: string): void };
}

export class FeedMediaLinker {
  private readonly localOrigins: Set<string>;
  private readonly cache = new Map<string, string>();
  private readonly fetchImpl: typeof fetch;
  // Until when the pipeline is treated as unavailable, so a down pipeline
  // doesn't add its timeout to every feed request.
  private unavailableUntil = 0;

  constructor(private readonly deps: FeedMediaLinkerDeps) {
    this.localOrigins = new Set(deps.localOrigins.map(originOf).filter((value): value is string => Boolean(value)));
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  /**
   * Links for each post's media, in the same order. `account` is the post's
   * author (actor URI or DID): it is signed into remote links so suspending
   * the account stops all of its media.
   */
  async link(posts: Array<{ items: PublicContentMediaItem[]; account?: string }>): Promise<HydratedMediaLink[][]> {
    return (await this.linkSlots(posts)).map(slots =>
      slots.filter((slot): slot is HydratedMediaLink => slot !== null));
  }

  /** For inline article media, missing links must not shift later positions. */
  async linkSlots(posts: Array<{ items: PublicContentMediaItem[]; account?: string }>): Promise<Array<Array<HydratedMediaLink | null>>> {
    const sources = await Promise.all(posts.map((post) => Promise.all(post.items.map((item) => this.source(item)))));
    const remote = new Map<string, { url: string; account?: string }>();
    posts.forEach((post, postIndex) => {
      for (const source of sources[postIndex]!) {
        if (!source || source.local) continue;
        const key = cacheKey(source.url, post.account);
        if (!this.cache.has(key)) remote.set(key, { url: source.url, ...(post.account ? { account: post.account } : {}) });
      }
    });
    if (remote.size > 0) await this.fetchProxyLinks([...remote.values()]);

    return posts.map((post, postIndex) =>
      post.items.map((item, itemIndex) => {
        const source = sources[postIndex]![itemIndex];
        if (!source) return null;
        const local = source.local;
        const url = local ? source.url : this.cache.get(cacheKey(source.url, post.account));
        if (!url) return null;
        const isImage = (item.mimeType ?? "").startsWith("image/");
        return compact({
          url,
          previewUrl: !local && isImage ? `${url}?variant=thumbnail` : undefined,
          mimeType: item.mimeType,
          width: item.width,
          height: item.height,
          alt: item.alt,
        });
      }),
    );
  }

  private async source(item: PublicContentMediaItem): Promise<{ url: string; local: boolean } | null> {
    if (item.url) return originOf(item.url) ? { url: item.url, local: this.isLocal(item.url) } : null;
    if (!item.atDid || !item.atCid) return null;
    try {
      // Accounts hosted here: the resolver answers with our CDN or our PDS.
      const local = await this.deps.resolveLocalBlobUrl?.(item.atDid, item.atCid);
      if (local && this.isLocal(local)) return { url: local, local: true };
      const pds = await this.deps.resolvePdsEndpoint?.(item.atDid);
      if (!pds || !originOf(pds)) return null;
      const url = new URL("/xrpc/com.atproto.sync.getBlob", pds);
      url.searchParams.set("did", item.atDid);
      url.searchParams.set("cid", item.atCid);
      return { url: url.toString(), local: this.isLocal(url.toString()) };
    } catch {
      return null;
    }
  }

  private isLocal(url: string): boolean {
    const origin = originOf(url);
    return origin !== null && this.localOrigins.has(origin);
  }

  private async fetchProxyLinks(entries: Array<{ url: string; account?: string }>): Promise<void> {
    if (!this.deps.pipelineBaseUrl || !this.deps.pipelineToken) return;
    const now = this.deps.now ?? Date.now;
    if (now() < this.unavailableUntil) return;
    const markUnavailable = () => {
      this.unavailableUntil = now() + (this.deps.unavailableBackoffMs ?? 30_000);
    };
    for (let start = 0; start < entries.length; start += 100) {
      const batch = entries.slice(start, start + 100);
      try {
        const response = await this.fetchImpl(`${this.deps.pipelineBaseUrl.replace(/\/$/, "")}/internal/remote-media/links`, {
          method: "POST",
          headers: { authorization: `Bearer ${this.deps.pipelineToken}`, "content-type": "application/json" },
          body: JSON.stringify({ items: batch }),
          signal: AbortSignal.timeout(this.deps.timeoutMs ?? 2_000),
        });
        if (!response.ok) {
          await response.arrayBuffer().catch(() => undefined);
          markUnavailable();
          this.deps.logger?.warn({ status: response.status }, "remote media links unavailable; remote media left out of the feed");
          return;
        }
        const body = (await response.json()) as { items?: Array<{ url?: unknown; account?: unknown; link?: unknown }> };
        const requested = new Set(batch.map(item => cacheKey(item.url, item.account)));
        for (const item of body.items ?? []) {
          if (typeof item.url !== "string" || typeof item.link !== "string" || !item.link.startsWith("https://") || !originOf(item.link)) continue;
          const key = cacheKey(item.url, typeof item.account === "string" ? item.account : undefined);
          if (requested.has(key)) this.remember(key, item.link);
        }
      } catch (error) {
        markUnavailable();
        this.deps.logger?.warn(
          { error: error instanceof Error ? error.message : String(error) },
          "remote media links unavailable; remote media left out of the feed",
        );
        return;
      }
    }
  }

  private remember(source: string, link: string): void {
    const max = this.deps.cacheSize ?? 10_000;
    if (this.cache.size >= max) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(source, link);
  }
}

function cacheKey(url: string, account?: string): string {
  return account ? `${url}\n${account}` : url;
}

function originOf(value: string): string | null {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

function compact(link: HydratedMediaLink): HydratedMediaLink {
  return Object.fromEntries(Object.entries(link).filter(([, value]) => value !== undefined)) as HydratedMediaLink;
}
