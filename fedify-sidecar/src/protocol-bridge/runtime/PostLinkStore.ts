/**
 * Which ActivityPub post is which ATProto post, for posts our own accounts wrote in an ATProto app.
 *
 * Such a post gets its ActivityPub id from the Pod after its ATProto record exists, so neither id can be worked out
 * from the other. (A post written to the Pod needs no link: its ActivityPub id is the alias's canonicalRefId.)
 * Kept without expiry, like the ATProto aliases: an edit, a delete or a reply can come years later.
 */
export interface PostLink {
  atUri: string;
  activityPubObjectId: string;
  /** The ATProto alias's canonicalRefId. */
  canonicalRefId: string;
}

export interface PostLinkStore {
  byAtUri(atUri: string): Promise<PostLink | null>;
  byActivityPubId(activityPubObjectId: string): Promise<PostLink | null>;
  save(link: PostLink): Promise<void>;
}

interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
}

export class RedisPostLinkStore implements PostLinkStore {
  constructor(
    private readonly redis: RedisLike,
    /** Hears of every link once it is stored. */
    private readonly onSaved?: (link: PostLink) => Promise<void>,
    private readonly prefix = "protocol-bridge:post-link",
  ) {}

  byAtUri(atUri: string): Promise<PostLink | null> {
    return this.read(`${this.prefix}:at:${atUri}`);
  }

  byActivityPubId(activityPubObjectId: string): Promise<PostLink | null> {
    return this.read(`${this.prefix}:ap:${activityPubObjectId}`);
  }

  async save(link: PostLink): Promise<void> {
    const value = JSON.stringify(link);
    await this.redis.set(`${this.prefix}:ap:${link.activityPubObjectId}`, value);
    // Written last: a post counts as published once this one exists.
    await this.redis.set(`${this.prefix}:at:${link.atUri}`, value);
    await this.onSaved?.(link);
  }

  private async read(key: string): Promise<PostLink | null> {
    const raw = await this.redis.get(key);
    return raw ? (JSON.parse(raw) as PostLink) : null;
  }
}

/** An http(s) id, or null for an at-uri, a UUID or anything else. */
export function httpId(value: string | null | undefined): string | null {
  return value && /^https?:\/\//i.test(value) ? value : null;
}
