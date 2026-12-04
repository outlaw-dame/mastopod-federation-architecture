/**
 * The block lists our accounts subscribe to: one entry per
 * app.bsky.graph.listblock record (subscriber DID + record key -> list URI),
 * and per (subscriber, list) the record keys that subscribe to it, so a
 * duplicate record deleted later does not end a subscription another record
 * still holds. Only records in our accounts' repos are kept (see
 * AtBlockRelationService); a remote account's subscriptions are read lazily
 * from its own repo (AtRemoteBlockChecker).
 */

export interface AtListBlockSubscriptionStore {
  /** Returns false when that record was already known with the same list. */
  put(subscriberDid: string, rkey: string, listUri: string): Promise<boolean>;
  /** Forget one record. Returns the list it named, or null when it was not known. */
  remove(subscriberDid: string, rkey: string): Promise<string | null>;
  /** The lists this account subscribes to (at least one record each). */
  listsOf(subscriberDid: string): Promise<string[]>;
  /** Our accounts subscribed to this list. */
  subscribersOf(listUri: string): Promise<string[]>;
  /** Every list at least one of our accounts subscribes to. */
  allLists(): Promise<string[]>;
}

export class InMemoryAtListBlockSubscriptionStore implements AtListBlockSubscriptionStore {
  private readonly records = new Map<string, string>();
  private readonly pairs = new Map<string, Set<string>>();

  async put(subscriberDid: string, rkey: string, listUri: string): Promise<boolean> {
    const recordKey = `${subscriberDid}|${rkey}`;
    const previous = this.records.get(recordKey);
    if (previous === listUri) {
      this.pairSet(subscriberDid, listUri).add(rkey);
      return false;
    }
    if (previous) this.dropFromPair(subscriberDid, previous, rkey);
    this.records.set(recordKey, listUri);
    this.pairSet(subscriberDid, listUri).add(rkey);
    return true;
  }

  async remove(subscriberDid: string, rkey: string): Promise<string | null> {
    const recordKey = `${subscriberDid}|${rkey}`;
    const listUri = this.records.get(recordKey);
    if (!listUri) return null;
    this.records.delete(recordKey);
    this.dropFromPair(subscriberDid, listUri, rkey);
    return listUri;
  }

  async listsOf(subscriberDid: string): Promise<string[]> {
    const prefix = `${subscriberDid}|`;
    return [...this.pairs.entries()]
      .filter(([key, rkeys]) => key.startsWith(prefix) && rkeys.size > 0)
      .map(([key]) => key.slice(prefix.length));
  }

  async subscribersOf(listUri: string): Promise<string[]> {
    const suffix = `|${listUri}`;
    return [...this.pairs.entries()]
      .filter(([key, rkeys]) => key.endsWith(suffix) && rkeys.size > 0)
      .map(([key]) => key.slice(0, key.length - suffix.length));
  }

  async allLists(): Promise<string[]> {
    const lists = new Set<string>();
    for (const [key, rkeys] of this.pairs) {
      if (rkeys.size > 0) lists.add(key.slice(key.indexOf('|') + 1));
    }
    return [...lists];
  }

  private pairSet(subscriberDid: string, listUri: string): Set<string> {
    const key = `${subscriberDid}|${listUri}`;
    let set = this.pairs.get(key);
    if (!set) {
      set = new Set();
      this.pairs.set(key, set);
    }
    return set;
  }

  private dropFromPair(subscriberDid: string, listUri: string, rkey: string): void {
    const key = `${subscriberDid}|${listUri}`;
    const set = this.pairs.get(key);
    if (!set) return;
    set.delete(rkey);
    if (set.size === 0) this.pairs.delete(key);
  }
}

/** The ioredis commands this store uses. */
export interface AtListBlockSubscriptionRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  del(key: string): Promise<unknown>;
  sadd(key: string, member: string): Promise<unknown>;
  srem(key: string, member: string): Promise<unknown>;
  scard(key: string): Promise<number>;
  smembers(key: string): Promise<string[]>;
}

export class RedisAtListBlockSubscriptionStore implements AtListBlockSubscriptionStore {
  public constructor(
    private readonly redis: AtListBlockSubscriptionRedis,
    private readonly prefix = 'at:listblock:',
  ) {}

  async put(subscriberDid: string, rkey: string, listUri: string): Promise<boolean> {
    const recordKey = this.key('rec', `${subscriberDid}|${rkey}`);
    const previous = await this.redis.get(recordKey);
    if (previous === listUri) {
      await this.link(subscriberDid, listUri, rkey);
      return false;
    }
    if (previous) await this.unlink(subscriberDid, previous, rkey);
    await this.redis.set(recordKey, listUri);
    await this.link(subscriberDid, listUri, rkey);
    return true;
  }

  async remove(subscriberDid: string, rkey: string): Promise<string | null> {
    const recordKey = this.key('rec', `${subscriberDid}|${rkey}`);
    const listUri = await this.redis.get(recordKey);
    if (!listUri) return null;
    await this.redis.del(recordKey);
    await this.unlink(subscriberDid, listUri, rkey);
    return listUri;
  }

  async listsOf(subscriberDid: string): Promise<string[]> {
    return this.redis.smembers(this.key('subs', subscriberDid));
  }

  async subscribersOf(listUri: string): Promise<string[]> {
    return this.redis.smembers(this.key('list', listUri));
  }

  async allLists(): Promise<string[]> {
    return this.redis.smembers(this.key('lists', 'all'));
  }

  private async link(subscriberDid: string, listUri: string, rkey: string): Promise<void> {
    await this.redis.sadd(this.key('pair', `${subscriberDid}|${listUri}`), rkey);
    await this.redis.sadd(this.key('subs', subscriberDid), listUri);
    await this.redis.sadd(this.key('list', listUri), subscriberDid);
    await this.redis.sadd(this.key('lists', 'all'), listUri);
  }

  private async unlink(subscriberDid: string, listUri: string, rkey: string): Promise<void> {
    const pairKey = this.key('pair', `${subscriberDid}|${listUri}`);
    await this.redis.srem(pairKey, rkey);
    if ((await this.redis.scard(pairKey)) > 0) return;
    await this.redis.srem(this.key('subs', subscriberDid), listUri);
    await this.redis.srem(this.key('list', listUri), subscriberDid);
    if ((await this.redis.scard(this.key('list', listUri))) === 0) {
      await this.redis.srem(this.key('lists', 'all'), listUri);
    }
  }

  private key(kind: string, id: string): string {
    return `${this.prefix}${kind}:${id}`;
  }
}
