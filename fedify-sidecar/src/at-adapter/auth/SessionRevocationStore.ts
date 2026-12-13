/**
 * Account-wide and per-credential sign-out for ATProto password sessions.
 *
 * Before this, a session minted by com.atproto.server.createSession lived out
 * its full lifetime (2 h access, 30 d refresh, renewed on every refresh) even
 * after the owner reset or changed their password or removed the app password
 * it was made with. ActivityPods now calls
 * POST /api/internal/atproto/sessions/revoke on those events, which records a
 * cutoff here; DefaultAtSessionTokenService refuses every token issued at or
 * before the cutoff that applies to it.
 *
 * A cutoff is a UNIX time in seconds, kept for the refresh lifetime (no token
 * older than that is valid anyway), and only ever moves forward. Keys hash the
 * account id so a WebID of any length gives a short, fixed key.
 */
import { createHash } from 'node:crypto';

export interface SessionRevocationStore {
  /** Sign out every session of the account, or only those made with one credential. */
  revoke(canonicalAccountId: string, credential?: string): Promise<void>;
  /** The latest cutoff that applies to a token of this account and credential, in seconds; 0 if none. */
  cutoffFor(canonicalAccountId: string, credential?: string): Promise<number>;
}

/** "password", or "app:<id>" for an app password; what ActivityPods' password check reports. */
const CREDENTIAL_PATTERN = /^(?:password|app:[0-9a-f]{32})$/u;

export function isSessionCredential(value: unknown): value is string {
  return typeof value === 'string' && CREDENTIAL_PATTERN.test(value);
}

interface RedisLike {
  mget(...keys: string[]): Promise<Array<string | null>>;
  eval(script: string, numKeys: number, ...args: unknown[]): Promise<unknown>;
}

// Raise the cutoff, never lower it (a replica with a slow clock must not reopen sessions).
const RAISE_CUTOFF = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local next = tonumber(ARGV[1])
if next > current then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
else
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
return 1
`;

abstract class BaseRevocationStore implements SessionRevocationStore {
  constructor(
    protected readonly ttlSeconds: number,
    protected readonly now: () => number = Date.now,
  ) {}

  abstract revoke(canonicalAccountId: string, credential?: string): Promise<void>;
  abstract cutoffFor(canonicalAccountId: string, credential?: string): Promise<number>;

  protected nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  protected keysFor(canonicalAccountId: string, credential?: string): { account: string; credential?: string } {
    const account = createHash('sha256').update(canonicalAccountId).digest('hex');
    return {
      account,
      ...(credential && isSessionCredential(credential) ? { credential: `${account}:${credential}` } : {}),
    };
  }
}

export class InMemorySessionRevocationStore extends BaseRevocationStore {
  private readonly cutoffs = new Map<string, number>();

  constructor(ttlSeconds = 2_592_000, now: () => number = Date.now) {
    super(ttlSeconds, now);
  }

  async revoke(canonicalAccountId: string, credential?: string): Promise<void> {
    const keys = this.keysFor(canonicalAccountId, credential);
    const key = credential ? keys.credential : keys.account;
    if (!key) throw new Error('Unknown session credential');
    this.cutoffs.set(key, Math.max(this.cutoffs.get(key) ?? 0, this.nowSeconds()));
  }

  async cutoffFor(canonicalAccountId: string, credential?: string): Promise<number> {
    const keys = this.keysFor(canonicalAccountId, credential);
    return Math.max(
      this.cutoffs.get(keys.account) ?? 0,
      keys.credential ? this.cutoffs.get(keys.credential) ?? 0 : 0,
    );
  }
}

export class RedisSessionRevocationStore extends BaseRevocationStore {
  constructor(
    private readonly redis: RedisLike,
    ttlSeconds = 2_592_000,
    private readonly keyPrefix = 'at:session:revoked',
    now: () => number = Date.now,
  ) {
    super(ttlSeconds, now);
  }

  async revoke(canonicalAccountId: string, credential?: string): Promise<void> {
    const keys = this.keysFor(canonicalAccountId, credential);
    const key = credential ? keys.credential : keys.account;
    if (!key) throw new Error('Unknown session credential');
    await this.redis.eval(RAISE_CUTOFF, 1, `${this.keyPrefix}:${key}`, String(this.nowSeconds()), String(this.ttlSeconds));
  }

  async cutoffFor(canonicalAccountId: string, credential?: string): Promise<number> {
    const keys = this.keysFor(canonicalAccountId, credential);
    // One round trip for both cutoffs.
    const names = [`${this.keyPrefix}:${keys.account}`];
    if (keys.credential) names.push(`${this.keyPrefix}:${keys.credential}`);
    const values = await this.redis.mget(...names);
    return values.reduce<number>((max, value) => {
      const parsed = Number(value);
      return Number.isSafeInteger(parsed) && parsed > max ? parsed : max;
    }, 0);
  }
}
