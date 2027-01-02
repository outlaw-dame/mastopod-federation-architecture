/**
 * What the two sides need to know about our accounts' ATProto records that neither can work out:
 *
 *  - Under which key the account's like, repost or follow of something is kept. The bridge gives its own records a key
 *    made from the target, an ATProto app gives any other. Taking one back on the Pod must find either.
 *  - The profile as last written, so that a change made in an app is told apart from what stayed the same.
 *
 * No expiry, like the ATProto aliases: an unfollow can come years later.
 */
export interface OwnProfile {
  displayName: string;
  description: string;
  avatar: string | null;
  banner: string | null;
}

export interface OwnActionStore {
  /** The key of the account's record about `subject` (an at-uri, or a DID for a follow). */
  recordKey(did: string, collection: string, subject: string): Promise<string | null>;
  written(did: string, collection: string, subject: string, rkey: string): Promise<void>;
  /** Forgets a deleted record, unless another took its place. */
  removed(did: string, collection: string, subject: string, rkey: string): Promise<void>;
  profile(did: string): Promise<OwnProfile | null>;
  saveProfile(did: string, profile: OwnProfile): Promise<void>;
}

interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

export class RedisOwnActionStore implements OwnActionStore {
  constructor(private readonly redis: RedisLike, private readonly prefix = "protocol-bridge:own") {}

  recordKey(did: string, collection: string, subject: string): Promise<string | null> {
    return this.redis.get(this.key(did, collection, subject));
  }

  async written(did: string, collection: string, subject: string, rkey: string): Promise<void> {
    await this.redis.set(this.key(did, collection, subject), rkey);
  }

  async removed(did: string, collection: string, subject: string, rkey: string): Promise<void> {
    // One account's commits are read one at a time, so nothing writes between the two.
    if ((await this.recordKey(did, collection, subject)) === rkey) await this.redis.del(this.key(did, collection, subject));
  }

  async profile(did: string): Promise<OwnProfile | null> {
    const raw = await this.redis.get(`${this.prefix}:profile:${did}`);
    return raw ? (JSON.parse(raw) as OwnProfile) : null;
  }

  async saveProfile(did: string, profile: OwnProfile): Promise<void> {
    await this.redis.set(`${this.prefix}:profile:${did}`, JSON.stringify(profile));
  }

  private key(did: string, collection: string, subject: string): string {
    return `${this.prefix}:record:${did}:${collection}:${subject}`;
  }
}
