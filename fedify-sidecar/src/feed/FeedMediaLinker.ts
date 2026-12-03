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
  logger?: { warn(meta: Record<string, unknown>, message: string): void };
}

export class FeedMediaLinker {
  private readonly localOrigins: Set<string>;
  private readonly cache = new Map<string, string>();
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly deps: FeedMediaLinkerDeps) {
    this.localOrigins = new Set(deps.localOrigins.map(originOf).filter((value): value is string => Boolean(value)));
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  /** Links for each post's media, in the same order. */
  async link(posts: PublicContentMediaItem[][]): Promise<HydratedMediaLink[][]> {
    const sources = await Promise.all(posts.map((items) => Promise.all(items.map((item) => this.source(item)))));
    const remote = new Set<string>();
    for (const list of sources) {
      for (const source of list) if (source && !source.local && !this.cache.has(source.url)) remote.add(source.url);
    }
    if (remote.size > 0) await this.fetchProxyLinks([...remote]);

    return posts.map((items, postIndex) =>
      items.flatMap((item, itemIndex) => {
        const source = sources[postIndex]![itemIndex];
        if (!source) return [];
        const local = source.local;
        const url = local ? source.url : this.cache.get(source.url);
        if (!url) return [];
        const isImage = (item.mimeType ?? "").startsWith("image/");
        return [compact({
          url,
          previewUrl: !local && isImage ? `${url}?variant=thumbnail` : undefined,
          mimeType: item.mimeType,
          width: item.width,
          height: item.height,
          alt: item.alt,
        })];
      }),
    );
  }

  private async source(item: PublicContentMediaItem): Promise<{ url: string; local: boolean } | null> {
    if (item.url) return { url: item.url, local: this.isLocal(item.url) };
    if (!item.atDid || !item.atCid) return null;
    try {
      // Accounts hosted here: the resolver answers with our CDN or our PDS.
      const local = await this.deps.resolveLocalBlobUrl?.(item.atDid, item.atCid);
      if (local) return { url: local, local: true };
      const pds = await this.deps.resolvePdsEndpoint?.(item.atDid);
      if (!pds) return null;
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

  private async fetchProxyLinks(urls: string[]): Promise<void> {
    if (!this.deps.pipelineBaseUrl || !this.deps.pipelineToken) return;
    for (let start = 0; start < urls.length; start += 100) {
      const batch = urls.slice(start, start + 100);
      try {
        const response = await this.fetchImpl(`${this.deps.pipelineBaseUrl.replace(/\/$/, "")}/internal/remote-media/links`, {
          method: "POST",
          headers: { authorization: `Bearer ${this.deps.pipelineToken}`, "content-type": "application/json" },
          body: JSON.stringify({ urls: batch }),
          signal: AbortSignal.timeout(this.deps.timeoutMs ?? 2_000),
        });
        if (!response.ok) {
          await response.arrayBuffer().catch(() => undefined);
          this.deps.logger?.warn({ status: response.status }, "remote media links unavailable; remote media left out of the feed");
          return;
        }
        const body = (await response.json()) as { links?: Record<string, unknown> };
        for (const source of batch) {
          const link = body.links?.[source];
          if (typeof link === "string" && /^https:\/\//.test(link)) this.remember(source, link);
        }
      } catch (error) {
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

function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function compact(link: HydratedMediaLink): HydratedMediaLink {
  return Object.fromEntries(Object.entries(link).filter(([, value]) => value !== undefined)) as HydratedMediaLink;
}
