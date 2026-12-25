/**
 * Mutes in what the Bluesky app reads from the AppView.
 *
 * An account's mutes are kept in its Pod (Settings), not at Bluesky's AppView, so the AppView's answers say nobody
 * is muted. The Bluesky app hides muted accounts from feeds, and puts their posts behind a warning in threads, by
 * the `viewer.muted` flag on each profile view. So before an app.bsky.* answer goes back to the app, every profile
 * view of a muted account (by DID, or as a member of a muted list) is marked `viewer.muted: true`, as Bluesky's
 * own AppView marks it. The app doesn't look at who reposted a post, so a muted account's reposts are left out of the
 * feeds here, as Bluesky's AppView leaves them out. Nothing else in the answer changes, and an answer with nothing to
 * mark goes back as it came.
 *
 * The account's muted DIDs and muted lists are read from the Pod and kept 30 seconds; list members come from the
 * list memberships this server already keeps (a list not read yet marks nobody until it is).
 */

export interface AtViewerMuteSource {
  /** Muted DIDs. */
  list(canonicalAccountId: string): Promise<string[]>;
  /** Muted lists (at:// URIs). */
  listLists?(canonicalAccountId: string): Promise<string[]>;
}

export interface AtViewerMuteListCache {
  cached(listUri: string): { items: Map<string, string> } | null;
}

const TTL_MS = 30_000;
const CACHE_MAX = 5000;
/** Feeds of many accounts. An account's own feed keeps its reposts, for whoever opens a muted profile. */
const FEEDS = new Set(['app.bsky.feed.getTimeline', 'app.bsky.feed.getFeed', 'app.bsky.feed.getListFeed']);
/** How deep an answer is walked; AppView answers are far shallower. */
const MAX_DEPTH = 40;

export class AtViewerMutes {
  private readonly cache = new Map<string, { at: number; dids: ReadonlySet<string> }>();
  private readonly now: () => number;

  public constructor(
    private readonly deps: {
      source: AtViewerMuteSource;
      lists?: AtViewerMuteListCache;
      logger?: { warn(meta: Record<string, unknown>, message: string): void };
      now?: () => number;
    },
  ) {
    this.now = deps.now ?? Date.now;
  }

  /** The DIDs this account doesn't want to see: its mutes and the members of its muted lists. Empty when unknown. */
  async mutedDids(canonicalAccountId: string): Promise<ReadonlySet<string>> {
    const hit = this.cache.get(canonicalAccountId);
    if (hit && this.now() - hit.at < TTL_MS) return hit.dids;
    let dids: Set<string>;
    try {
      const [direct, lists] = await Promise.all([
        this.deps.source.list(canonicalAccountId),
        this.deps.source.listLists ? this.deps.source.listLists(canonicalAccountId) : Promise.resolve([]),
      ]);
      dids = new Set(direct);
      for (const uri of lists) {
        for (const did of this.deps.lists?.cached(uri)?.items.values() ?? []) dids.add(did);
      }
    } catch (error) {
      // Not kept: the next read asks again.
      this.deps.logger?.warn({ error: error instanceof Error ? error.message : String(error) }, 'Mutes unavailable; nothing marked');
      return new Set();
    }
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string);
    this.cache.set(canonicalAccountId, { at: this.now(), dids });
    return dids;
  }

  /** Forget an account's mutes, after it mutes or unmutes someone, so the next answer shows it. */
  forget(canonicalAccountId: string): void {
    this.cache.delete(canonicalAccountId);
  }

  /**
   * The answer with muted accounts' profile views marked, or null when nothing needed marking (send it as it came).
   */
  async markBody(
    canonicalAccountId: string,
    body: Buffer,
    contentType: string | undefined,
    nsid?: string,
  ): Promise<Buffer | null> {
    if (!contentType || !/^application\/json\b/i.test(contentType)) return null;
    const muted = await this.mutedDids(canonicalAccountId);
    if (muted.size === 0) return null;
    // Cheap first look: no muted DID in the bytes, nothing to mark.
    const text = body.toString('utf8');
    let any = false;
    for (const did of muted) {
      if (text.includes(did)) {
        any = true;
        break;
      }
    }
    if (!any) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    const dropped = nsid && FEEDS.has(nsid) ? dropMutedReposts(parsed, muted) : 0;
    return markMuted(parsed, muted) + dropped > 0 ? Buffer.from(JSON.stringify(parsed), 'utf8') : null;
  }
}

/** Leaves reposts by a muted DID out of a feed answer; returns how many. */
export function dropMutedReposts(answer: unknown, muted: ReadonlySet<string>): number {
  const page = answer as { feed?: unknown } | null;
  if (!page || typeof page !== 'object' || !Array.isArray(page.feed)) return 0;
  const before = page.feed.length;
  page.feed = page.feed.filter((item: { reason?: { by?: { did?: unknown } } } | null) => {
    const by = item?.reason?.by?.did;
    return !(typeof by === 'string' && muted.has(by));
  });
  return before - (page.feed as unknown[]).length;
}

/** Marks `viewer.muted` on every profile view (an object with a DID and a handle) of a muted DID; returns how many. */
export function markMuted(value: unknown, muted: ReadonlySet<string>, depth = 0): number {
  if (depth > MAX_DEPTH || !value || typeof value !== 'object') return 0;
  let marked = 0;
  if (Array.isArray(value)) {
    for (const item of value) marked += markMuted(item, muted, depth + 1);
    return marked;
  }
  const record = value as Record<string, unknown>;
  const did = record['did'];
  if (typeof did === 'string' && typeof record['handle'] === 'string' && muted.has(did)) {
    const viewer = record['viewer'];
    const current = viewer && typeof viewer === 'object' && !Array.isArray(viewer) ? (viewer as Record<string, unknown>) : {};
    if (current['muted'] !== true) {
      record['viewer'] = { ...current, muted: true };
      marked += 1;
    }
  }
  for (const [key, child] of Object.entries(record)) {
    if (key === 'viewer') continue;
    if (child && typeof child === 'object') marked += markMuted(child, muted, depth + 1);
  }
  return marked;
}
