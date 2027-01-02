/**
 * Remembers what a like, repost, follow or emoji reaction from an outside
 * ATProto account pointed at, so that undoing it can be carried over.
 *
 * A firehose delete carries only the record's address, never the deleted
 * record, so "who was unfollowed" or "which post was unliked" is gone by the
 * time the delete arrives. Without this, an outside account's unfollow, unlike
 * or unrepost of a Pod user never reached ActivityPub.
 */
import type { Redis } from "ioredis";

export interface AtSubject {
  subjectDid?: string;
  subjectUri?: string;
  subjectCid?: string;
}

export interface AtSubjectIndex {
  remember(uri: string, collection: string, subject: AtSubject): Promise<void>;
  recall(uri: string): Promise<AtSubject | null>;
  forget(uri: string): Promise<void>;
}

const FOLLOW_COLLECTION = "app.bsky.graph.follow";
/** Likes and reposts are kept a year; follows are kept until undone. */
const SHORT_LIVED_TTL_SECONDS = 365 * 24 * 60 * 60;

export function subjectFromRecord(collection: string, record: unknown): AtSubject | null {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const subject = (record as Record<string, unknown>)["subject"];
  if (collection === FOLLOW_COLLECTION) {
    return typeof subject === "string" && subject.startsWith("did:") ? { subjectDid: subject } : null;
  }
  if (!subject || typeof subject !== "object" || Array.isArray(subject)) return null;
  const uri = (subject as Record<string, unknown>)["uri"];
  const cid = (subject as Record<string, unknown>)["cid"];
  if (typeof uri !== "string" || !uri.startsWith("at://")) return null;
  return { subjectUri: uri, ...(typeof cid === "string" && cid ? { subjectCid: cid } : {}) };
}

export class InMemoryAtSubjectIndex implements AtSubjectIndex {
  private readonly entries = new Map<string, AtSubject>();

  public async remember(uri: string, _collection: string, subject: AtSubject): Promise<void> {
    this.entries.set(uri, { ...subject });
  }

  public async recall(uri: string): Promise<AtSubject | null> {
    const entry = this.entries.get(uri);
    return entry ? { ...entry } : null;
  }

  public async forget(uri: string): Promise<void> {
    this.entries.delete(uri);
  }
}

/** The DID a remembered subject belongs to: the followed account, or the repo of the liked or reposted record. */
export function subjectOwnerDid(subject: AtSubject): string | null {
  if (subject.subjectDid) return subject.subjectDid;
  const match = subject.subjectUri ? /^at:\/\/(did:[^/]+)\//.exec(subject.subjectUri) : null;
  return match ? match[1]! : null;
}

export interface RedisAtSubjectIndexOptions {
  prefix?: string;
  /**
   * Only an undo that touches one of our accounts has anywhere to go on ActivityPub. Followed repos send all of
   * their likes, reposts and follows, so without this every one of them would be kept for a year (follows for good).
   */
  isLocalDid?: (did: string) => Promise<boolean>;
}

export class RedisAtSubjectIndex implements AtSubjectIndex {
  private readonly prefix: string;
  private readonly isLocalDid?: (did: string) => Promise<boolean>;

  public constructor(
    private readonly redis: Pick<Redis, "set" | "get" | "del">,
    options: RedisAtSubjectIndexOptions = {},
  ) {
    this.prefix = options.prefix ?? "protocol-bridge:at-subject:";
    this.isLocalDid = options.isLocalDid;
  }

  public async remember(uri: string, collection: string, subject: AtSubject): Promise<void> {
    if (this.isLocalDid) {
      const owner = subjectOwnerDid(subject);
      if (!owner || !(await this.isLocalDid(owner))) return;
    }
    const value = JSON.stringify(subject);
    if (collection === FOLLOW_COLLECTION) {
      await this.redis.set(this.prefix + uri, value);
    } else {
      await this.redis.set(this.prefix + uri, value, "EX", SHORT_LIVED_TTL_SECONDS);
    }
  }

  public async recall(uri: string): Promise<AtSubject | null> {
    const raw = await this.redis.get(this.prefix + uri);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as AtSubject;
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  public async forget(uri: string): Promise<void> {
    await this.redis.del(this.prefix + uri);
  }
}
