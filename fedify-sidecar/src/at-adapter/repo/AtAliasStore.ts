/**
 * V6.5 Phase 3: ATProto Alias Store
 *
 * Maps canonical IDs to ATProto aliases used for update/delete/reference parity.
 */

import type { ActivityPodsEmojiDefinition } from "../lexicon/ActivityPodsEmojiLexicon.js";

export interface AtAliasRecord {
  canonicalRefId: string;
  canonicalType: 'profile' | 'post' | 'article' | 'follow' | 'block' | 'listblock' | 'like' | 'repost' | 'emojiReaction';
  did: string;
  collection:
    | 'app.bsky.actor.profile'
    | 'app.bsky.feed.post'
    | 'site.standard.document'
    | 'app.bsky.graph.follow'
    | 'app.bsky.graph.block'
    | 'app.bsky.graph.listblock'
    | 'app.bsky.feed.like'
    | 'app.bsky.feed.repost'
    | 'org.activitypods.emojiReaction';
  rkey: string;
  atUri: string;
  cid?: string | null;
  lastRev?: string | null;
  /** CID of the commit that last wrote this record (its revision is lastRev). */
  lastCommitCid?: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
  subjectDid?: string | null;
  subjectUri?: string | null;
  subjectCid?: string | null;
  reactionContent?: string | null;
  reactionEmoji?: ActivityPodsEmojiDefinition | null;
  canonicalUrl?: string | null;
  activityPubObjectId?: string | null;
}

export interface AtAliasStore {
  getByCanonicalRefId(canonicalRefId: string): Promise<AtAliasRecord | null>;
  put(alias: AtAliasRecord): Promise<void>;
  markDeleted(canonicalRefId: string, deletedAt: string): Promise<void>;
  updateCidAndRev(canonicalRefId: string, cid: string, rev: string, commitCid?: string): Promise<void>;
  /** The live alias of the record at did/collection/rkey. */
  getByRecord(did: string, collection: string, rkey: string): Promise<AtAliasRecord | null>;
  /** Every alias of an account. Reads all aliases of all accounts: not for a request someone waits on. */
  listByDid(did: string): Promise<AtAliasRecord[]>;
  /** An account's aliases of block and list block records, deleted ones included. */
  listBlocksByDid(did: string): Promise<AtAliasRecord[]>;
  listActive(): Promise<AtAliasRecord[]>;
}

export class InMemoryAtAliasStore implements AtAliasStore {
  private aliases = new Map<string, AtAliasRecord>();

  async getByCanonicalRefId(canonicalRefId: string): Promise<AtAliasRecord | null> {
    return this.aliases.get(canonicalRefId) || null;
  }

  async put(alias: AtAliasRecord): Promise<void> {
    this.aliases.set(alias.canonicalRefId, alias);
  }

  async markDeleted(canonicalRefId: string, deletedAt: string): Promise<void> {
    const alias = this.aliases.get(canonicalRefId);
    if (alias) {
      alias.deletedAt = deletedAt;
      alias.updatedAt = deletedAt;
    }
  }

  async updateCidAndRev(canonicalRefId: string, cid: string, rev: string, commitCid?: string): Promise<void> {
    const alias = this.aliases.get(canonicalRefId);
    if (alias) {
      alias.cid = cid;
      alias.lastRev = rev;
      if (commitCid !== undefined) alias.lastCommitCid = commitCid;
      alias.updatedAt = new Date().toISOString();
    }
  }

  async getByRecord(did: string, collection: string, rkey: string): Promise<AtAliasRecord | null> {
    return Array.from(this.aliases.values()).find((alias) => isLiveAt(alias, did, collection, rkey)) ?? null;
  }

  async listByDid(did: string): Promise<AtAliasRecord[]> {
    return Array.from(this.aliases.values()).filter(a => a.did === did);
  }

  async listBlocksByDid(did: string): Promise<AtAliasRecord[]> {
    return (await this.listByDid(did)).filter(isBlock);
  }

  async listActive(): Promise<AtAliasRecord[]> {
    return Array.from(this.aliases.values()).filter(a => !a.deletedAt);
  }
}

function isLiveAt(alias: AtAliasRecord, did: string, collection: string, rkey: string): boolean {
  return alias.did === did && alias.collection === collection && alias.rkey === rkey && !alias.deletedAt;
}

function isBlock(alias: AtAliasRecord): boolean {
  return alias.collection === 'app.bsky.graph.block' || alias.collection === 'app.bsky.graph.listblock';
}

const ALIAS_SCAN_COUNT = 100;
// SCAN COUNT is only a hint: one reply may hold far more keys. Each MGET is
// capped on its own so a large reply cannot build an unbounded command.
const ALIAS_MGET_BATCH = 100;

/**
 * Redis-backed AT Alias Store.
 *
 * Enumeration deliberately uses cursor-based SCAN plus one MGET per bounded
 * page. Redis KEYS is never used here because it is O(total keyspace) and
 * blocks the Redis event loop while walking the database. This store shares
 * Redis with latency-sensitive sidecar state, so a large alias population must
 * not stall unrelated queue/session/cache traffic.
 *
 * A second key per alias, at:alias:record:{did}/{collection}/{rkey}, names the
 * record's canonicalRefId, so an edit or delete finds its alias in two reads.
 * Aliases from before that key existed get theirs from indexRecords(), which
 * the server runs at startup; until it has finished, a record without a key is
 * still looked for by the scan, so no existing alias is ever invisible.
 *
 * Likewise at:alias:blocks:{did} is the set of an account's block and list
 * block aliases: the Pod waits for that listing, and a scan of the whole
 * keyspace takes longer than it waits.
 */
export class RedisAtAliasStore implements AtAliasStore {
  private readonly redis: any;
  private readonly prefix = 'at:alias:';
  private recordsIndexed = false;

  /** `onLive` hears of every live alias once it is stored, a repeat included. */
  constructor(redis: any, private readonly onLive?: (alias: AtAliasRecord) => Promise<void>) {
    this.redis = redis;
  }

  async getByCanonicalRefId(canonicalRefId: string): Promise<AtAliasRecord | null> {
    const key = `${this.prefix}canonical:${canonicalRefId}`;
    const data = await this.redis.get(key);
    return data ? JSON.parse(data) : null;
  }

  async put(alias: AtAliasRecord): Promise<void> {
    const key = `${this.prefix}canonical:${alias.canonicalRefId}`;
    // First, so that an alias never exists without its record key: a key without its alias finds nothing.
    if (!alias.deletedAt) await this.redis.set(this.recordKey(alias.did, alias.collection, alias.rkey), alias.canonicalRefId);
    if (isBlock(alias)) await this.redis.sadd(this.blocksKey(alias.did), alias.canonicalRefId);
    await this.redis.set(key, JSON.stringify(alias));
    if (!alias.deletedAt) await this.onLive?.(alias);
  }

  async getByRecord(did: string, collection: string, rkey: string): Promise<AtAliasRecord | null> {
    const canonicalRefId = await this.redis.get(this.recordKey(did, collection, rkey));
    if (canonicalRefId) {
      const alias = await this.getByCanonicalRefId(canonicalRefId);
      return alias && isLiveAt(alias, did, collection, rkey) ? alias : null;
    }
    if (this.recordsIndexed) return null;
    return (await this.listByDid(did)).find((alias) => isLiveAt(alias, did, collection, rkey)) ?? null;
  }

  /**
   * Gives every live alias without one its record key, and every block its place in its account's set. Returns how many
   * record keys were added.
   */
  async indexRecords(): Promise<number> {
    let added = 0;
    for await (const alias of this.scanAliases()) {
      if (isBlock(alias)) await this.redis.sadd(this.blocksKey(alias.did), alias.canonicalRefId);
      if (alias.deletedAt) continue;
      // NX: a key written meanwhile is newer than the alias read here.
      const set = await this.redis.set(this.recordKey(alias.did, alias.collection, alias.rkey), alias.canonicalRefId, 'NX');
      if (set) added += 1;
    }
    this.recordsIndexed = true;
    return added;
  }

  async listBlocksByDid(did: string): Promise<AtAliasRecord[]> {
    if (!this.recordsIndexed) return (await this.listByDid(did)).filter(isBlock);
    const ids: string[] = await this.redis.smembers(this.blocksKey(did));
    const aliases: AtAliasRecord[] = [];
    for (let offset = 0; offset < ids.length; offset += ALIAS_MGET_BATCH) {
      const keys = ids.slice(offset, offset + ALIAS_MGET_BATCH).map((id) => `${this.prefix}canonical:${id}`);
      for (const raw of await this.redis.mget(...keys)) {
        const alias = raw ? (JSON.parse(raw) as AtAliasRecord) : null;
        if (alias && alias.did === did && isBlock(alias)) aliases.push(alias);
      }
    }
    return aliases;
  }

  private blocksKey(did: string): string {
    return `${this.prefix}blocks:${did}`;
  }

  private recordKey(did: string, collection: string, rkey: string): string {
    return `${this.prefix}record:${did}/${collection}/${rkey}`;
  }

  async markDeleted(canonicalRefId: string, deletedAt: string): Promise<void> {
    const alias = await this.getByCanonicalRefId(canonicalRefId);
    if (alias) {
      alias.deletedAt = deletedAt;
      alias.updatedAt = deletedAt;
      await this.put(alias);
    }
  }

  async updateCidAndRev(canonicalRefId: string, cid: string, rev: string, commitCid?: string): Promise<void> {
    const alias = await this.getByCanonicalRefId(canonicalRefId);
    if (alias) {
      alias.cid = cid;
      alias.lastRev = rev;
      if (commitCid !== undefined) alias.lastCommitCid = commitCid;
      alias.updatedAt = new Date().toISOString();
      await this.put(alias);
    }
  }

  async listByDid(did: string): Promise<AtAliasRecord[]> {
    const aliases: AtAliasRecord[] = [];
    for await (const alias of this.scanAliases()) {
      if (alias.did === did) aliases.push(alias);
    }
    return aliases;
  }

  async listActive(): Promise<AtAliasRecord[]> {
    const aliases: AtAliasRecord[] = [];
    for await (const alias of this.scanAliases()) {
      if (!alias.deletedAt) aliases.push(alias);
    }
    return aliases;
  }

  private async *scanAliases(): AsyncIterable<AtAliasRecord> {
    let cursor = '0';
    const pattern = `${this.prefix}canonical:*`;
    // Redis SCAN may return the same key more than once while the hash table is
    // changing. The public list methods return materialized arrays anyway, so
    // remembering emitted keys does not worsen their O(total aliases) memory
    // bound and preserves the duplicate-free semantics of the old KEYS path.
    const seenKeys = new Set<string>();

    do {
      const [nextCursor, keys] = await this.redis.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        ALIAS_SCAN_COUNT
      );
      cursor = nextCursor;

      if (!Array.isArray(keys) || keys.length === 0) continue;

      const uniqueKeys = keys.filter((key: string) => {
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      });
      if (uniqueKeys.length === 0) continue;

      for (let offset = 0; offset < uniqueKeys.length; offset += ALIAS_MGET_BATCH) {
        const values = await this.redis.mget(...uniqueKeys.slice(offset, offset + ALIAS_MGET_BATCH));
        for (const raw of values) {
          // A key may expire or be deleted between SCAN and MGET.
          if (raw == null) continue;
          yield JSON.parse(raw) as AtAliasRecord;
        }
      }
    } while (cursor !== '0');
  }
}
