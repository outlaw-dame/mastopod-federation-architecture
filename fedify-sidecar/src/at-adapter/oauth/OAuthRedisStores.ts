import type { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import type {
  OAuthAuthorizationCodeRecord,
  OAuthDpopNonceRecord,
  OAuthGrantRecord,
  OAuthParStoredRequest,
  OAuthRefreshTokenRecord,
} from './OAuthTypes.js';

const REFRESH_FAMILY_SCAN_COUNT = 128;
const REFRESH_FAMILY_BATCH_SIZE = 128;

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export class OAuthParStore {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix = 'at:oauth:par',
  ) {}

  async put(record: OAuthParStoredRequest): Promise<void> {
    const ttlSec = Math.max(1, record.expiresAtEpochSec - Math.floor(Date.now() / 1000));
    await this.redis.set(`${this.keyPrefix}:${record.requestUri}`, JSON.stringify(record), 'EX', ttlSec);
  }

  async get(requestUri: string): Promise<OAuthParStoredRequest | null> {
    return parseJson<OAuthParStoredRequest>(await this.redis.get(`${this.keyPrefix}:${requestUri}`));
  }

  async consume(requestUri: string): Promise<OAuthParStoredRequest | null> {
    const key = `${this.keyPrefix}:${requestUri}`;
    const raw = await this.redis.get(key);
    if (!raw) return null;
    await this.redis.del(key);
    return parseJson<OAuthParStoredRequest>(raw);
  }
}

export class OAuthAuthorizationCodeStore {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix = 'at:oauth:code',
  ) {}

  async put(record: OAuthAuthorizationCodeRecord): Promise<void> {
    const ttlSec = Math.max(1, record.expiresAtEpochSec - Math.floor(Date.now() / 1000));
    await this.redis.set(`${this.keyPrefix}:${record.code}`, JSON.stringify(record), 'EX', ttlSec);
  }

  async consume(code: string): Promise<OAuthAuthorizationCodeRecord | null> {
    const key = `${this.keyPrefix}:${code}`;
    const raw = await this.redis.get(key);
    if (!raw) return null;
    await this.redis.del(key);
    return parseJson<OAuthAuthorizationCodeRecord>(raw);
  }
}

export class OAuthGrantStore {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix = 'at:oauth:grant',
  ) {}

  async put(record: OAuthGrantRecord): Promise<void> {
    await this.redis.set(`${this.keyPrefix}:${record.grantId}`, JSON.stringify(record));
  }

  async get(grantId: string): Promise<OAuthGrantRecord | null> {
    return parseJson<OAuthGrantRecord>(await this.redis.get(`${this.keyPrefix}:${grantId}`));
  }

  async createOrUpdate(input: Omit<OAuthGrantRecord, 'grantId' | 'createdAtEpochSec' | 'updatedAtEpochSec'>): Promise<OAuthGrantRecord> {
    const now = Math.floor(Date.now() / 1000);
    const grantId = randomUUID();
    const record: OAuthGrantRecord = {
      grantId,
      createdAtEpochSec: now,
      updatedAtEpochSec: now,
      ...input,
    };
    await this.put(record);
    return record;
  }
}

// Writes a renewal token unless its family has been revoked, in one step, so a renewal that started before a
// revocation cannot add a live token to the family after the revocation has scanned it.
const PUT_UNLESS_FAMILY_REVOKED = `
if redis.call('EXISTS', KEYS[3]) == 1 then
  return 0
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
redis.call('SADD', KEYS[2], KEYS[1])
redis.call('EXPIRE', KEYS[2], ARGV[2])
return 1
`;

export class OAuthRefreshTokenStore {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix = 'at:oauth:refresh',
    private readonly familyPrefix = 'at:oauth:refresh-family',
    private readonly revokedFamilyPrefix = 'at:oauth:refresh-family-revoked',
    // As long as any renewal token of a family can live (the server's 30-day refresh lifetime).
    private readonly revokedFamilyTtlSec = 60 * 60 * 24 * 30,
  ) {}

  /** Stores a renewal token. Returns false, and stores nothing, if its family was revoked meanwhile. */
  async put(record: OAuthRefreshTokenRecord): Promise<boolean> {
    const ttlSec = Math.max(1, record.expiresAtEpochSec - Math.floor(Date.now() / 1000));
    const key = `${this.keyPrefix}:${record.refreshTokenId}`;
    const familyKey = `${this.familyPrefix}:${record.familyId}`;
    const revokedKey = `${this.revokedFamilyPrefix}:${record.familyId}`;
    const stored = await this.redis.eval(
      PUT_UNLESS_FAMILY_REVOKED,
      3,
      key,
      familyKey,
      revokedKey,
      JSON.stringify(record),
      String(ttlSec),
    );
    return Number(stored) === 1;
  }

  /** Whether the whole family was revoked (the marker outlives every token of it). */
  async isFamilyRevoked(familyId: string): Promise<boolean> {
    return (await this.redis.exists(`${this.revokedFamilyPrefix}:${familyId}`)) === 1;
  }

  async get(tokenId: string): Promise<OAuthRefreshTokenRecord | null> {
    return parseJson<OAuthRefreshTokenRecord>(await this.redis.get(`${this.keyPrefix}:${tokenId}`));
  }

  async revoke(tokenId: string, revokedAtEpochSec: number, replacedByTokenId?: string): Promise<void> {
    const key = `${this.keyPrefix}:${tokenId}`;
    const current = await this.get(tokenId);
    if (!current) return;
    const next: OAuthRefreshTokenRecord = {
      ...current,
      revokedAtEpochSec,
      replacedByTokenId,
    };
    const ttlSec = Math.max(1, next.expiresAtEpochSec - Math.floor(Date.now() / 1000));
    await this.redis.set(key, JSON.stringify(next), 'EX', ttlSec);
  }

  async revokeFamily(familyId: string, revokedAtEpochSec: number): Promise<void> {
    const familyKey = `${this.familyPrefix}:${familyId}`;
    // The marker first: from here on no new token joins the family (put), so the scan below misses none.
    await this.redis.set(`${this.revokedFamilyPrefix}:${familyId}`, String(revokedAtEpochSec), 'EX', this.revokedFamilyTtlSec);
    let cursor = '0';

    do {
      const response = await this.redis.sscan(
        familyKey,
        cursor,
        'COUNT',
        REFRESH_FAMILY_SCAN_COUNT,
      );
      const nextCursor = String(response?.[0] ?? '0');
      const scannedKeys = Array.isArray(response?.[1])
        ? response[1].filter((value): value is string => typeof value === 'string' && value.length > 0)
        : [];

      // SSCAN COUNT is a work hint, not a hard response bound. Explicitly cap
      // both MGET and MULTI/EXEC payloads even when Redis returns an oversized
      // compact-encoding page. Duplicate SSCAN members are safe to process more
      // than once because family revocation writes the same timestamp.
      for (let start = 0; start < scannedKeys.length; start += REFRESH_FAMILY_BATCH_SIZE) {
        const tokenKeys = scannedKeys.slice(start, start + REFRESH_FAMILY_BATCH_SIZE);
        if (tokenKeys.length === 0) continue;

        const rawTokens = await this.redis.mget(...tokenKeys);
        const tx = this.redis.multi();
        let writes = 0;
        const now = Math.floor(Date.now() / 1000);

        for (let index = 0; index < tokenKeys.length; index += 1) {
          const tokenKey = tokenKeys[index];
          const parsed = parseJson<OAuthRefreshTokenRecord>(rawTokens[index] ?? null);
          if (!tokenKey || !parsed) continue;

          const ttlSec = Math.max(1, parsed.expiresAtEpochSec - now);
          tx.set(
            tokenKey,
            JSON.stringify({ ...parsed, revokedAtEpochSec, familyRevoked: true }),
            'EX',
            ttlSec,
          );
          writes += 1;
        }

        if (writes > 0) {
          await tx.exec();
        }
      }

      cursor = nextCursor;
    } while (cursor !== '0');
  }
}

export class OAuthDpopNonceStore {
  constructor(
    private readonly redis: Redis,
    private readonly noncePrefix = 'at:oauth:dpop:nonce',
    private readonly replayPrefix = 'at:oauth:dpop:proof-jti',
  ) {}

  async mintNonce(ttlSec: number): Promise<OAuthDpopNonceRecord> {
    const nonce = randomUUID();
    const expiresAtEpochSec = Math.floor(Date.now() / 1000) + ttlSec;
    await this.redis.set(`${this.noncePrefix}:${nonce}`, '1', 'EX', ttlSec);
    return { nonce, expiresAtEpochSec };
  }

  async verifyNonce(nonce: string): Promise<boolean> {
    const exists = await this.redis.exists(`${this.noncePrefix}:${nonce}`);
    return exists === 1;
  }

  async rememberProofJti(jkt: string, jti: string, ttlSec: number): Promise<boolean> {
    const key = `${this.replayPrefix}:${jkt}:${jti}`;
    const result = await this.redis.set(key, '1', 'EX', ttlSec, 'NX');
    return result === 'OK';
  }
}

export interface OAuthConsentChallengeRecord {
  challengeId: string;
  requestUri: string;
  fingerprint: string;
  createdAtEpochSec: number;
  expiresAtEpochSec: number;
}

export class OAuthConsentChallengeStore {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix = 'at:oauth:consent-challenge',
  ) {}

  async mint(requestUri: string, fingerprint: string, ttlSec: number): Promise<OAuthConsentChallengeRecord> {
    const challengeId = randomUUID();
    const now = Math.floor(Date.now() / 1000);
    const record: OAuthConsentChallengeRecord = {
      challengeId,
      requestUri,
      fingerprint,
      createdAtEpochSec: now,
      expiresAtEpochSec: now + ttlSec,
    };

    await this.redis.set(
      `${this.keyPrefix}:${challengeId}`,
      JSON.stringify(record),
      'EX',
      Math.max(1, ttlSec),
    );

    return record;
  }

  async consume(challengeId: string): Promise<OAuthConsentChallengeRecord | null> {
    const key = `${this.keyPrefix}:${challengeId}`;
    const raw = await this.redis.get(key);
    if (!raw) return null;
    await this.redis.del(key);
    return parseJson<OAuthConsentChallengeRecord>(raw);
  }
}

export interface OAuthRateLimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  remaining: number;
  retryAfterSec: number;
  resetAtEpochSec: number;
}

export class OAuthRateLimitStore {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix = 'at:oauth:ratelimit',
    private readonly maxAttempts = 3,
    private readonly baseDelayMs = 25,
    private readonly maxDelayMs = 250,
  ) {}

  private async delay(ms: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  private isRetryableRedisError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const message = error.message.toLowerCase();
    return (
      message.includes('timeout')
      || message.includes('connection')
      || message.includes('socket')
      || message.includes('econnreset')
      || message.includes('econnrefused')
      || message.includes('clusterdown')
      || message.includes('try again')
    );
  }

  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    let attempt = 0;
    for (;;) {
      try {
        return await operation();
      } catch (error) {
        attempt += 1;
        if (attempt >= this.maxAttempts || !this.isRetryableRedisError(error)) {
          throw error;
        }
        const exp = Math.min(this.maxDelayMs, this.baseDelayMs * (2 ** (attempt - 1)));
        const waitMs = Math.floor(Math.random() * exp);
        await this.delay(waitMs);
      }
    }
  }

  async consume(key: string, limit: number, windowSec: number): Promise<OAuthRateLimitResult> {
    const safeLimit = Math.max(1, Math.floor(limit));
    const safeWindowSec = Math.max(1, Math.floor(windowSec));
    const redisKey = `${this.keyPrefix}:${key}`;
    const count = await this.withRetry(() => this.redis.incr(redisKey));

    let ttl = await this.withRetry(() => this.redis.ttl(redisKey));
    if (count === 1 || ttl < 0) {
      await this.withRetry(() => this.redis.expire(redisKey, safeWindowSec));
      ttl = safeWindowSec;
    }

    const now = Math.floor(Date.now() / 1000);
    const retryAfterSec = Math.max(1, ttl);
    const allowed = count <= safeLimit;

    return {
      allowed,
      count,
      limit: safeLimit,
      remaining: Math.max(0, safeLimit - count),
      retryAfterSec,
      resetAtEpochSec: now + retryAfterSec,
    };
  }
}
