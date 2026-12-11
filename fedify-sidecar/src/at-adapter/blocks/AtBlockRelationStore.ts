/**
 * Which app.bsky.graph.block records exist between accounts that matter here.
 *
 * One entry per block record (blocker DID + record key -> subject DID), and per
 * (blocker, subject) pair the set of record keys that block it. A pair blocks
 * while that set is not empty, so a duplicate record written by some client,
 * and then deleted, does not lift a block another record still holds.
 *
 * Only pairs where the blocker or the subject is one of our accounts are
 * stored (see AtBlockRelationService); the rest of the network is not.
 *
 * A pair learned from the network (a remote repo's record) also keeps when it
 * was last confirmed (verifiedAt), so a block whose deletion was missed (a
 * firehose gap, the firehose off) is checked against the remote repo again
 * once that is old, instead of standing forever.
 */

export interface AtBlockRelationStore {
  /**
   * Remember that the blocker's record `rkey` blocks `subjectDid`.
   * Returns false when that record was already known with the same subject.
   */
  put(blockerDid: string, rkey: string, subjectDid: string): Promise<boolean>;

  /** Forget one record. Returns the DID it blocked, or null when it was not known. */
  remove(blockerDid: string, rkey: string): Promise<string | null>;

  /** True while at least one known record of blockerDid blocks subjectDid. */
  isBlocking(blockerDid: string, subjectDid: string): Promise<boolean>;

  /** When the pair was last confirmed by the network (ms since the epoch), or null when never. */
  verifiedAt(blockerDid: string, subjectDid: string): Promise<number | null>;

  /** Record that the pair was confirmed by the network at `at` (ms since the epoch). */
  markVerified(blockerDid: string, subjectDid: string, at: number): Promise<void>;

  /** Forget every record of blockerDid blocking subjectDid. Returns their record keys. */
  removePair(blockerDid: string, subjectDid: string): Promise<string[]>;
}

export class InMemoryAtBlockRelationStore implements AtBlockRelationStore {
  private readonly records = new Map<string, string>();
  private readonly pairs = new Map<string, Set<string>>();
  private readonly verified = new Map<string, number>();

  async put(blockerDid: string, rkey: string, subjectDid: string): Promise<boolean> {
    const recordKey = `${blockerDid}|${rkey}`;
    const previous = this.records.get(recordKey);
    if (previous === subjectDid) {
      this.pairSet(blockerDid, subjectDid).add(rkey);
      return false;
    }
    if (previous) this.pairSet(blockerDid, previous).delete(rkey);
    this.records.set(recordKey, subjectDid);
    this.pairSet(blockerDid, subjectDid).add(rkey);
    return true;
  }

  async remove(blockerDid: string, rkey: string): Promise<string | null> {
    const recordKey = `${blockerDid}|${rkey}`;
    const subjectDid = this.records.get(recordKey);
    if (!subjectDid) return null;
    this.records.delete(recordKey);
    const pair = this.pairSet(blockerDid, subjectDid);
    pair.delete(rkey);
    if (pair.size === 0) this.verified.delete(`${blockerDid}|${subjectDid}`);
    return subjectDid;
  }

  async isBlocking(blockerDid: string, subjectDid: string): Promise<boolean> {
    return (this.pairs.get(`${blockerDid}|${subjectDid}`)?.size ?? 0) > 0;
  }

  async verifiedAt(blockerDid: string, subjectDid: string): Promise<number | null> {
    return this.verified.get(`${blockerDid}|${subjectDid}`) ?? null;
  }

  async markVerified(blockerDid: string, subjectDid: string, at: number): Promise<void> {
    this.verified.set(`${blockerDid}|${subjectDid}`, at);
  }

  async removePair(blockerDid: string, subjectDid: string): Promise<string[]> {
    const key = `${blockerDid}|${subjectDid}`;
    const rkeys = [...(this.pairs.get(key) ?? [])];
    for (const rkey of rkeys) this.records.delete(`${blockerDid}|${rkey}`);
    this.pairs.delete(key);
    this.verified.delete(key);
    return rkeys;
  }

  private pairSet(blockerDid: string, subjectDid: string): Set<string> {
    const key = `${blockerDid}|${subjectDid}`;
    let set = this.pairs.get(key);
    if (!set) {
      set = new Set();
      this.pairs.set(key, set);
    }
    return set;
  }
}

/** The ioredis commands this store uses. */
export interface AtBlockRelationRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  del(key: string): Promise<unknown>;
  sadd(key: string, member: string): Promise<unknown>;
  srem(key: string, member: string): Promise<unknown>;
  scard(key: string): Promise<number>;
  smembers(key: string): Promise<string[]>;
}

export class RedisAtBlockRelationStore implements AtBlockRelationStore {
  public constructor(
    private readonly redis: AtBlockRelationRedis,
    private readonly prefix = 'at:block:',
  ) {}

  async put(blockerDid: string, rkey: string, subjectDid: string): Promise<boolean> {
    const recordKey = this.recordKey(blockerDid, rkey);
    const previous = await this.redis.get(recordKey);
    if (previous === subjectDid) {
      await this.redis.sadd(this.pairKey(blockerDid, subjectDid), rkey);
      return false;
    }
    if (previous) await this.redis.srem(this.pairKey(blockerDid, previous), rkey);
    await this.redis.set(recordKey, subjectDid);
    await this.redis.sadd(this.pairKey(blockerDid, subjectDid), rkey);
    return true;
  }

  async remove(blockerDid: string, rkey: string): Promise<string | null> {
    const recordKey = this.recordKey(blockerDid, rkey);
    const subjectDid = await this.redis.get(recordKey);
    if (!subjectDid) return null;
    await this.redis.del(recordKey);
    await this.redis.srem(this.pairKey(blockerDid, subjectDid), rkey);
    if ((await this.redis.scard(this.pairKey(blockerDid, subjectDid))) === 0) {
      await this.redis.del(this.verifiedKey(blockerDid, subjectDid));
    }
    return subjectDid;
  }

  async isBlocking(blockerDid: string, subjectDid: string): Promise<boolean> {
    return (await this.redis.scard(this.pairKey(blockerDid, subjectDid))) > 0;
  }

  async verifiedAt(blockerDid: string, subjectDid: string): Promise<number | null> {
    const value = Number(await this.redis.get(this.verifiedKey(blockerDid, subjectDid)));
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  async markVerified(blockerDid: string, subjectDid: string, at: number): Promise<void> {
    await this.redis.set(this.verifiedKey(blockerDid, subjectDid), String(Math.trunc(at)));
  }

  async removePair(blockerDid: string, subjectDid: string): Promise<string[]> {
    const pairKey = this.pairKey(blockerDid, subjectDid);
    const rkeys = await this.redis.smembers(pairKey);
    for (const rkey of rkeys) {
      // Only records that still name this subject (one may have moved to another since).
      if ((await this.redis.get(this.recordKey(blockerDid, rkey))) === subjectDid) await this.redis.del(this.recordKey(blockerDid, rkey));
      await this.redis.srem(pairKey, rkey);
    }
    await this.redis.del(this.verifiedKey(blockerDid, subjectDid));
    return rkeys;
  }

  private recordKey(blockerDid: string, rkey: string): string {
    return `${this.prefix}rec:${blockerDid}|${rkey}`;
  }

  private pairKey(blockerDid: string, subjectDid: string): string {
    return `${this.prefix}pair:${blockerDid}|${subjectDid}`;
  }

  private verifiedKey(blockerDid: string, subjectDid: string): string {
    return `${this.prefix}seen:${blockerDid}|${subjectDid}`;
  }
}
