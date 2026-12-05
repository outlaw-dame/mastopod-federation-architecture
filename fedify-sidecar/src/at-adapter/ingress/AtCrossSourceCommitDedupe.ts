/**
 * The same repo commit reaches us once per source: from each relay we
 * subscribe to, and from a provider's PDS firehose when we take that too.
 * Relay sequence numbers differ per relay, so the (source, seq) replay guard
 * cannot see that two frames carry one commit. A commit is identified by its
 * repo DID and revision (TID), which every relay passes on unchanged.
 *
 * `seen` is checked before any CAR, signature or DID work; `remember` is
 * called only after the commit was handled, so a copy that fails half way
 * leaves the next copy free to try. Copies racing on different partitions
 * may both run, which costs one duplicate verification, never a lost commit.
 */
export interface AtCrossSourceCommitDedupe {
  seen(did: string, rev: string): Promise<boolean>;
  remember(did: string, rev: string): Promise<void>;
}

export interface CrossSourceDedupeRedis {
  exists(key: string): Promise<number>;
  setex(key: string, ttl: number, value: string): Promise<unknown>;
}

const KEY_PREFIX = "at:ingress:commit-seen:";
const DEFAULT_TTL_SECONDS = 15 * 60;
const TID_PATTERN = /^[2-7a-z]{13}$/;
const MAX_DID_LENGTH = 2048;

export class RedisAtCrossSourceCommitDedupe implements AtCrossSourceCommitDedupe {
  constructor(
    private readonly redis: CrossSourceDedupeRedis,
    private readonly ttlSeconds = DEFAULT_TTL_SECONDS,
  ) {}

  async seen(did: string, rev: string): Promise<boolean> {
    const key = commitKey(did, rev);
    return key ? (await this.redis.exists(key)) > 0 : false;
  }

  async remember(did: string, rev: string): Promise<void> {
    const key = commitKey(did, rev);
    if (key) await this.redis.setex(key, this.ttlSeconds, "1");
  }
}

export class InMemoryAtCrossSourceCommitDedupe implements AtCrossSourceCommitDedupe {
  private readonly keys = new Set<string>();
  async seen(did: string, rev: string): Promise<boolean> {
    const key = commitKey(did, rev);
    return key ? this.keys.has(key) : false;
  }
  async remember(did: string, rev: string): Promise<void> {
    const key = commitKey(did, rev);
    if (key) this.keys.add(key);
  }
}

/** Only a well-formed DID and TID make a key; anything else is never deduped. */
function commitKey(did: string, rev: string): string | null {
  if (typeof did !== "string" || !did.startsWith("did:") || did.length > MAX_DID_LENGTH) return null;
  if (typeof rev !== "string" || !TID_PATTERN.test(rev)) return null;
  return `${KEY_PREFIX}${did}:${rev}`;
}
