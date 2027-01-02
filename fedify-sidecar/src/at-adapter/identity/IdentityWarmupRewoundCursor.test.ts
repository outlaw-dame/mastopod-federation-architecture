/**
 * The replay pass rewinds the durable cursor by the overlap. The rewound cursor goes to the backend's identity change
 * feed, which only takes a version 2 cursor with any account id, or an unversioned one whose account id is a real
 * WebID (it is then handed to identitybindings.list). A rewound cursor with a placeholder account id and no version
 * was refused with INVALID_CURSOR on every poll, and the replay never ran.
 */
import { describe, expect, it, vi } from 'vitest';
import type { IdentityBindingRepository } from '../../core-domain/identity/IdentityBindingRepository.js';
import type { BackendIdentityChangesResponse } from './IdentityBindingSyncService.js';
import {
  IdentityWarmupService,
  type IdentityWarmCursorStore,
  type IdentityWarmReplayState,
} from './IdentityWarmupService.js';

const NOW_MS = 1_800_000_000_000;

function cursor(fields: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(fields), 'utf8').toString('base64url');
}

function decode(value: string | null): Record<string, unknown> | null {
  return value === null ? null : (JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>);
}

/**
 * The backend's cursor rules (internal-identity-changes.parseCursor, then identitybindings validCursor for an
 * unversioned cursor), so a cursor the sidecar sends is checked the way the backend checks it.
 */
function backendAccepts(value: string | null): boolean {
  if (value === null) return true;
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return false;
  const parsed = decode(value)!;
  const updatedAt = parsed['updatedAt'];
  const account = parsed['canonicalAccountId'];
  if (typeof updatedAt !== 'string' || !updatedAt) return false;
  if (typeof account !== 'string' || !account) return false;
  if (parsed['v'] === 2) return true;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(updatedAt)) return false;
  try {
    const uri = new URL(account);
    return (uri.protocol === 'https:' || uri.protocol === 'http:') && uri.href === account;
  } catch {
    return false;
  }
}

function makeStore(current: string | null, replay: IdentityWarmReplayState | null) {
  return {
    current,
    replay,
    async getCursor() {
      return this.current;
    },
    async setCursor(value: string) {
      this.current = value;
    },
    async getReplayState() {
      return this.replay;
    },
    async setReplayState(value: IdentityWarmReplayState) {
      this.replay = { ...value };
    },
    async clearReplayState() {
      this.replay = null;
    },
  } as IdentityWarmCursorStore & { current: string | null; replay: IdentityWarmReplayState | null };
}

function service(store: IdentityWarmCursorStore, fetch: (since: string | null) => Promise<BackendIdentityChangesResponse>) {
  const warmup = new IdentityWarmupService({
    backendBaseUrl: 'http://127.0.0.1:3000',
    bearerToken: 'test-token',
    identityBindingRepository: { upsert: vi.fn(async () => undefined), getByCanonicalAccountId: vi.fn(async () => null) } as unknown as IdentityBindingRepository,
    cursorStore: store,
    batchLimit: 2,
    replayOverlapMs: 60_000,
    now: () => NOW_MS,
  });
  (warmup as unknown as { fetchChangesWithRetry: typeof fetch }).fetchChangesWithRetry = fetch;
  return warmup;
}

describe('IdentityWarmupService rewound replay cursor', () => {
  it('sends the backend a rewound cursor it accepts: version 2, the overlap earlier, before every account', async () => {
    const stored = cursor({ v: 2, updatedAt: '2026-08-14T20:00:00.000Z', canonicalAccountId: 'https://pod.example/c/profile/card#me' });
    const forward = cursor({ v: 2, updatedAt: '2026-08-14T20:00:01.000Z', canonicalAccountId: 'https://pod.example/d/profile/card#me' });
    const store = makeStore(stored, null);
    const requested: Array<string | null> = [];
    const warmup = service(store, async (since) => {
      requested.push(since);
      if (!backendAccepts(since)) throw new Error('400 INVALID_CURSOR');
      if (since === stored) return { items: [], nextCursor: forward };
      return { items: [], nextCursor: since };
    });

    // The forward page advances the cursor, so a replay from the rewound old cursor is planned, then run.
    await warmup.pollOnce();
    await warmup.pollOnce();

    const rewound = store.replay?.baseCursor ?? null;
    expect(rewound).not.toBeNull();
    expect(decode(rewound)).toEqual({ v: 2, updatedAt: '2026-08-14T19:59:00.000Z', canonicalAccountId: '!' });
    expect(backendAccepts(rewound)).toBe(true);
    for (const since of requested) expect(backendAccepts(since)).toBe(true);
  });

  it('repairs a rewound cursor stored before the fix, so a stuck replay runs again', async () => {
    const legacy = cursor({ updatedAt: '2026-08-14T19:59:00.000Z', canonicalAccountId: '\u0000' });
    const highWater = cursor({ v: 2, updatedAt: '2026-08-14T20:00:00.000Z', canonicalAccountId: 'https://pod.example/z/profile/card#me' });
    expect(backendAccepts(legacy)).toBe(false);
    const store = makeStore(highWater, {
      cursor: legacy,
      baseCursor: legacy,
      targetCursor: highWater,
      settleUntilMs: NOW_MS + 30_000,
    });
    const requested: Array<string | null> = [];
    const warmup = service(store, async (since) => {
      requested.push(since);
      if (!backendAccepts(since)) throw new Error('400 INVALID_CURSOR');
      if (since === highWater) return { items: [], nextCursor: highWater };
      return { items: [], nextCursor: highWater };
    });

    await warmup.pollOnce();

    const replayed = requested.filter((since) => since !== highWater);
    expect(replayed.length).toBeGreaterThan(0);
    for (const since of replayed) {
      expect(decode(since)).toEqual({ v: 2, updatedAt: '2026-08-14T19:59:00.000Z', canonicalAccountId: '!' });
    }
    expect(requested.every(backendAccepts)).toBe(true);
  });
});
