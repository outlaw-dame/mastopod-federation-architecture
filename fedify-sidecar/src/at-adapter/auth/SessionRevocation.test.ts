import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DefaultAtSessionTokenService } from "./DefaultAtSessionTokenService.js";
import { DefaultAtSessionService } from "./DefaultAtSessionService.js";
import {
  InMemorySessionRevocationStore,
  RedisSessionRevocationStore,
  isSessionCredential,
} from "./SessionRevocationStore.js";
import { InMemorySessionFamilyStateStore } from "./SessionFamilyStateStore.js";
import type { AtAccountResolver, AtPasswordVerifier, AtSessionContext } from "./AtSessionTypes.js";

const ALICE = "https://pods.example.org/alice";
const APP_A = `app:${"a".repeat(32)}`;
const APP_B = `app:${"b".repeat(32)}`;
const SECRET = "s".repeat(48);

function ctx(credential?: string): AtSessionContext {
  return {
    canonicalAccountId: ALICE,
    did: "did:plc:alice",
    handle: "alice.pods.example.org",
    scope: credential?.startsWith("app:") ? "app_password_restricted" : "full",
    ...(credential ? { credential } : {}),
  };
}

describe("ATProto password sessions after the owner signs them out", () => {
  let revocations: InMemorySessionRevocationStore;
  let tokens: DefaultAtSessionTokenService;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
    revocations = new InMemorySessionRevocationStore();
    tokens = new DefaultAtSessionTokenService({ secret: SECRET, revocationStore: revocations });
  });
  afterEach(() => vi.useRealTimers());

  it("a password reset or change ends every session of the account, access and refresh", async () => {
    const byPassword = await tokens.mintSessionPair(ctx("password"));
    const byApp = await tokens.mintSessionPair(ctx(APP_A));
    vi.advanceTimersByTime(5_000);
    await revocations.revoke(ALICE);

    for (const pair of [byPassword, byApp]) {
      await expect(tokens.verifyAccessToken(pair.accessJwt)).resolves.toBeNull();
      await expect(tokens.verifyRefreshToken(pair.refreshJwt)).resolves.toBeNull();
      await expect(tokens.rotateRefreshSession(pair.refreshJwt)).resolves.toBeNull();
    }

    vi.advanceTimersByTime(1_000);
    const fresh = await tokens.mintSessionPair(ctx("password"));
    await expect(tokens.verifyAccessToken(fresh.accessJwt)).resolves.toMatchObject({ credential: "password" });
  });

  it("removing one app password ends only the sessions made with it, even after a refresh", async () => {
    const byPassword = await tokens.mintSessionPair(ctx("password"));
    const byAppA = await tokens.mintSessionPair(ctx(APP_A));
    const byAppB = await tokens.mintSessionPair(ctx(APP_B));
    vi.advanceTimersByTime(5_000);
    const rotatedA = await tokens.rotateRefreshSession(byAppA.refreshJwt);
    await expect(tokens.verifyAccessToken(rotatedA!.accessJwt)).resolves.toMatchObject({ credential: APP_A });

    vi.advanceTimersByTime(5_000);
    await revocations.revoke(ALICE, APP_A);

    await expect(tokens.verifyAccessToken(rotatedA!.accessJwt)).resolves.toBeNull();
    await expect(tokens.rotateRefreshSession(rotatedA!.refreshJwt)).resolves.toBeNull();
    await expect(tokens.verifyAccessToken(byPassword.accessJwt)).resolves.toMatchObject({ scope: "full" });
    await expect(tokens.verifyAccessToken(byAppB.accessJwt)).resolves.toMatchObject({ credential: APP_B });
  });

  it("a refresh already in flight when the owner signs out cannot carry the session past it", async () => {
    const families = new InMemorySessionFamilyStateStore();
    const rotate = families.rotateFamily.bind(families);
    let signOutDuringRotation = false;
    families.rotateFamily = async (...args) => {
      const result = await rotate(...args);
      if (signOutDuringRotation) {
        // The sign-out lands mid-refresh, and the refresh finishes in a later second.
        await revocations.revoke(ALICE);
        vi.advanceTimersByTime(2_000);
      }
      return result;
    };
    tokens = new DefaultAtSessionTokenService({ secret: SECRET, revocationStore: revocations, sessionStateStore: families });

    const pair = await tokens.mintSessionPair(ctx(APP_A));
    vi.advanceTimersByTime(5_000);
    const first = await tokens.rotateRefreshSession(pair.refreshJwt);
    expect(first).not.toBeNull();

    vi.advanceTimersByTime(5_000);
    signOutDuringRotation = true;
    const second = await tokens.rotateRefreshSession(first!.refreshJwt);
    signOutDuringRotation = false;
    expect(second).toBeNull();
    await expect(tokens.verifyAccessToken(first!.accessJwt)).resolves.toBeNull();
    await expect(tokens.verifyRefreshToken(first!.refreshJwt)).resolves.toBeNull();
  });

  it("tokens minted by a refresh that finished just before the sign-out are refused too", async () => {
    const pair = await tokens.mintSessionPair(ctx("password"));
    vi.advanceTimersByTime(60_000);
    const rotated = await tokens.rotateRefreshSession(pair.refreshJwt);
    await revocations.revoke(ALICE);
    vi.advanceTimersByTime(10_000);
    await expect(tokens.verifyAccessToken(rotated!.accessJwt)).resolves.toBeNull();
    await expect(tokens.rotateRefreshSession(rotated!.refreshJwt)).resolves.toBeNull();
  });

  it("another account's sign-out leaves these sessions alone", async () => {
    const pair = await tokens.mintSessionPair(ctx("password"));
    vi.advanceTimersByTime(5_000);
    await revocations.revoke("https://pods.example.org/bob");
    await expect(tokens.verifyAccessToken(pair.accessJwt)).resolves.not.toBeNull();
  });

  it("createSession records which credential signed in, from either verifier shape", async () => {
    const resolver: AtAccountResolver = {
      resolveByIdentifier: async () => ({
        canonicalAccountId: ALICE,
        did: "did:plc:alice",
        handle: "alice.pods.example.org",
      }) as never,
    } as AtAccountResolver;
    const labelled: AtPasswordVerifier = { verify: async () => ({ scope: "app_password_restricted", credential: APP_A }) };
    const plain: AtPasswordVerifier = { verify: async () => "full" };

    const a = await new DefaultAtSessionService(resolver, labelled, tokens).createSession("alice", "pw");
    await expect(tokens.verifyAccessToken(a.accessJwt)).resolves.toMatchObject({
      scope: "app_password_restricted",
      credential: APP_A,
    });
    const b = await new DefaultAtSessionService(resolver, plain, tokens).createSession("alice", "pw");
    const session = await tokens.verifyAccessToken(b.accessJwt);
    expect(session).toMatchObject({ scope: "full" });
    expect(session).not.toHaveProperty("credential");
  });

  it("a sign-out that lands while the password check is still running covers the new session", async () => {
    const resolver: AtAccountResolver = {
      resolveByIdentifier: async () => ({
        canonicalAccountId: ALICE,
        did: "did:plc:alice",
        handle: "alice.pods.example.org",
      }) as never,
    } as AtAccountResolver;
    const slow: AtPasswordVerifier = {
      verify: async () => {
        // The reset is recorded mid-check, and the answer comes back in a later second.
        await revocations.revoke(ALICE);
        vi.advanceTimersByTime(2_000);
        return { scope: "full", credential: "password" };
      },
    };
    const late = await new DefaultAtSessionService(resolver, slow, tokens).createSession("alice", "old password");
    await expect(tokens.verifyAccessToken(late.accessJwt)).resolves.toBeNull();
    await expect(tokens.verifyRefreshToken(late.refreshJwt)).resolves.toBeNull();
    await expect(tokens.rotateRefreshSession(late.refreshJwt)).resolves.toBeNull();
  });
});

describe("RedisSessionRevocationStore", () => {
  function fakeRedis() {
    const data = new Map<string, string>();
    return {
      data,
      mget: async (...keys: string[]) => keys.map((key) => data.get(key) ?? null),
      eval: async (_script: string, _n: number, key: string, value: string) => {
        if (Number(value) > Number(data.get(key) ?? 0)) data.set(key, value);
        return 1;
      },
    };
  }

  it("reads the account and credential cutoffs in one call and takes the later", async () => {
    const redis = fakeRedis();
    let now = 1_000_000;
    const store = new RedisSessionRevocationStore(redis, 60, "t", () => now);
    await store.revoke(ALICE);
    now = 2_000_000;
    await store.revoke(ALICE, APP_A);
    await expect(store.cutoffFor(ALICE)).resolves.toBe(1_000);
    await expect(store.cutoffFor(ALICE, APP_A)).resolves.toBe(2_000);
    await expect(store.cutoffFor(ALICE, APP_B)).resolves.toBe(1_000);
    expect([...redis.data.keys()].every((key) => !key.includes(ALICE))).toBe(true);
  });

  it("refuses a credential it does not recognise", async () => {
    const store = new RedisSessionRevocationStore(fakeRedis());
    await expect(store.revoke(ALICE, "app:../x")).rejects.toThrow();
    expect(isSessionCredential("password")).toBe(true);
    expect(isSessionCredential(APP_A)).toBe(true);
    expect(isSessionCredential("app:short")).toBe(false);
  });
});
