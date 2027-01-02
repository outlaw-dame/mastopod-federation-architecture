/**
 * Remembers that a post was removed, for as long as an older version of it may
 * still be waiting to be read.
 *
 * Posts (ap.firehose.v1) and their removals (ap.tombstones.v1) are separate
 * topics, so a removal can be read first. There may be no document to mark
 * then, and a post made private leaves none, so the removal is noted here.
 *
 * Kept per post and actor: a note binds only versions by the actor that sent
 * the removal, so nobody can keep someone else's post out of search.
 */
import { createHash } from 'node:crypto';

export interface RemovalMarker {
  /** 'deleted' refuses every version; 'hidden' only those up to `at`. */
  kind: 'deleted' | 'hidden';
  /** Epoch ms of the removal, on the clock its post's versions are stamped with. */
  at: number;
}

export interface RemovalMarkerStore {
  get(objectUri: string, actorUri: string): Promise<RemovalMarker | null>;
  /** Keeps the stronger of this and what is there: a delete, else the latest. */
  record(objectUri: string, actorUri: string, marker: RemovalMarker): Promise<void>;
}

/** The longest the firehose topic is set to keep a version that could still be read. */
export const REMOVAL_MARKER_TTL_SECONDS = 30 * 24 * 60 * 60;

const keyOf = (objectUri: string, actorUri: string) =>
  createHash('sha256').update(actorUri).update('\n').update(objectUri).digest('base64url');

function stronger(current: RemovalMarker | null, next: RemovalMarker): RemovalMarker {
  if (!current) return next;
  return {
    kind: current.kind === 'deleted' ? 'deleted' : next.kind,
    at: Math.max(current.at, next.at),
  };
}

export class RedisRemovalMarkerStore implements RemovalMarkerStore {
  constructor(private readonly redis: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, ...args: Array<string | number>): Promise<unknown>;
  }) {}

  async get(objectUri: string, actorUri: string): Promise<RemovalMarker | null> {
    const [deleted, hidden] = await Promise.all([
      this.read('deleted', objectUri, actorUri),
      this.read('hidden', objectUri, actorUri),
    ]);
    return deleted ?? hidden;
  }

  /** Each kind has its own key, so noting one at the same time as the other cannot lose the delete. */
  async record(objectUri: string, actorUri: string, marker: RemovalMarker): Promise<void> {
    const kept = stronger(await this.read(marker.kind, objectUri, actorUri), marker);
    await this.redis.set(this.key(marker.kind, objectUri, actorUri), String(kept.at), 'EX', REMOVAL_MARKER_TTL_SECONDS);
  }

  private key(kind: RemovalMarker['kind'], objectUri: string, actorUri: string): string {
    return `search:removed:v1:${kind}:${keyOf(objectUri, actorUri)}`;
  }

  private async read(kind: RemovalMarker['kind'], objectUri: string, actorUri: string): Promise<RemovalMarker | null> {
    const raw = await this.redis.get(this.key(kind, objectUri, actorUri));
    return raw !== null && /^\d+$/u.test(raw) ? { kind, at: Number(raw) } : null;
  }
}

export class InMemoryRemovalMarkerStore implements RemovalMarkerStore {
  private readonly markers = new Map<string, RemovalMarker>();

  constructor(private readonly maxEntries = 100_000) {}

  async get(objectUri: string, actorUri: string): Promise<RemovalMarker | null> {
    return this.markers.get(keyOf(objectUri, actorUri)) ?? null;
  }

  async record(objectUri: string, actorUri: string, marker: RemovalMarker): Promise<void> {
    const key = keyOf(objectUri, actorUri);
    const kept = stronger(this.markers.get(key) ?? null, marker);
    this.markers.delete(key);
    if (this.markers.size >= this.maxEntries) {
      const oldest = this.markers.keys().next().value;
      if (oldest !== undefined) this.markers.delete(oldest);
    }
    this.markers.set(key, kept);
  }
}
