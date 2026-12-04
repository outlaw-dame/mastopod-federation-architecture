/**
 * The block lists our accounts subscribe to: one entry per
 * app.bsky.graph.listblock record (subscriber DID + record key -> list URI),
 * and per (subscriber, list) the record keys that subscribe to it, so a
 * duplicate record deleted later does not end a subscription another record
 * still holds. Only records in our accounts' repos are kept (see
 * AtBlockRelationService); a remote account's subscriptions are read lazily
 * from its own repo (AtRemoteBlockChecker).
 *
 * Writing one record and the indexes it touches is atomic: in memory nothing
 * waits between the size check and the index changes; in Redis each put or
 * remove is one Lua script.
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
  smembers(key: string): Promise<string[]>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

/**
 * One record put or removed, with the pair set and every index it touches, in one script: Redis runs it
 * atomically, so a delete of one record and a write of another subscribing the same account to the same
 * list cannot interleave (the size check and the index changes go together). Every key shares the store's
 * hash tag, so the script also runs on a Redis Cluster. Idempotent: a retry of either converges.
 *
 * KEYS[1] the record key. ARGV: prefix, subscriber DID, record key, list URI ('' for remove), 'put' | 'remove'.
 * put answers 1 (new or moved) or 0 (already known); remove answers the list the record named, or ''.
 */
const SUBSCRIPTION_SCRIPT = `
local prefix, subscriber, rkey, list, op = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]
local function link(l)
  redis.call('SADD', prefix .. 'pair:' .. subscriber .. '|' .. l, rkey)
  redis.call('SADD', prefix .. 'subs:' .. subscriber, l)
  redis.call('SADD', prefix .. 'list:' .. l, subscriber)
  redis.call('SADD', prefix .. 'lists:all', l)
end
local function unlink(l)
  local pair = prefix .. 'pair:' .. subscriber .. '|' .. l
  redis.call('SREM', pair, rkey)
  if redis.call('SCARD', pair) > 0 then return end
  redis.call('SREM', prefix .. 'subs:' .. subscriber, l)
  redis.call('SREM', prefix .. 'list:' .. l, subscriber)
  if redis.call('SCARD', prefix .. 'list:' .. l) == 0 then redis.call('SREM', prefix .. 'lists:all', l) end
end
local previous = redis.call('GET', KEYS[1])
if op == 'remove' then
  if not previous then return '' end
  redis.call('DEL', KEYS[1])
  unlink(previous)
  return previous
end
if previous == list then
  link(list)
  return 0
end
if previous then unlink(previous) end
redis.call('SET', KEYS[1], list)
link(list)
return 1
`;

export class RedisAtListBlockSubscriptionStore implements AtListBlockSubscriptionStore {
  /** `prefix` should carry a hash tag ({...}) so every key of the store is in one Cluster slot. */
  public constructor(
    private readonly redis: AtListBlockSubscriptionRedis,
    private readonly prefix = '{at:listblock}:',
  ) {}

  async put(subscriberDid: string, rkey: string, listUri: string): Promise<boolean> {
    return Number(await this.run(subscriberDid, rkey, listUri, 'put')) === 1;
  }

  async remove(subscriberDid: string, rkey: string): Promise<string | null> {
    const previous = await this.run(subscriberDid, rkey, '', 'remove');
    return typeof previous === 'string' && previous.length > 0 ? previous : null;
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

  private run(subscriberDid: string, rkey: string, listUri: string, op: 'put' | 'remove'): Promise<unknown> {
    return this.redis.eval(
      SUBSCRIPTION_SCRIPT,
      1,
      this.key('rec', `${subscriberDid}|${rkey}`),
      this.prefix,
      subscriberDid,
      rkey,
      listUri,
      op,
    );
  }

  private key(kind: string, id: string): string {
    return `${this.prefix}${kind}:${id}`;
  }
}
