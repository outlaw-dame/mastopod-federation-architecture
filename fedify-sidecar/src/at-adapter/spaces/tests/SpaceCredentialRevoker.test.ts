import { describe, expect, it, vi } from "vitest";
import {
  SpaceCredentialRevoker,
  credentialJti,
} from "../SpaceCredentialRevoker.js";

const SPACE = "at:space/did:plc:authority/app.example.space/self";
const AUTHORITY = { did: "did:plc:authority", canonicalAccountId: "acct-1" };

function jwt(jti: string): string {
  const part = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "ES256K" })}.${part({ jti, sub: SPACE })}.sig`;
}

function fakeRedis() {
  const keys = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();
  const zset = (key: string) =>
    zsets.get(key) ?? zsets.set(key, new Map()).get(key)!;
  const bound = (value: string | number, inf: number) =>
    (value === "+inf"
      ? Infinity
      : value === "-inf"
        ? -Infinity
        : Number(value)) || inf;
  return {
    keys,
    async set(key: string, value: string) {
      keys.set(key, value);
      return "OK";
    },
    async zadd(key: string, score: number, member: string) {
      zset(key).set(member, score);
      return 1;
    },
    async zrangebyscore(
      key: string,
      min: string | number,
      max: string | number,
    ) {
      const lo = bound(min, -Infinity);
      const hi = bound(max, Infinity);
      return [...zset(key)]
        .filter(([, s]) => s >= lo && s <= hi)
        .map(([m]) => m);
    },
    async zremrangebyscore(
      key: string,
      min: string | number,
      max: string | number,
    ) {
      const lo = bound(min, -Infinity);
      const hi = bound(max, Infinity);
      for (const [m, s] of zset(key))
        if (s >= lo && s <= hi) zset(key).delete(m);
      return 1;
    },
    async zrem(key: string, ...members: string[]) {
      for (const m of members) zset(key).delete(m);
      return members.length;
    },
    async pexpire() {
      return 1;
    },
  };
}

function setup() {
  const redis = fakeRedis();
  const now = 1_700_000_000_000;
  const fetchImpl = vi.fn(async () => new Response("", { status: 200 }));
  const signServiceAuth = vi.fn(async () => ({ token: "svc" }));
  const revoker = new SpaceCredentialRevoker({
    redis: redis as never,
    podRepo: {
      spaceCall: async () => ({
        repos: [
          { repo: "did:plc:authority" },
          { repo: "did:plc:here" },
          { repo: "did:plc:away" },
        ],
      }),
    },
    isLocalAccount: async (did) => did === "did:plc:here",
    resolvePdsEndpoint: async () => "https://pds.away.example",
    signServiceAuth,
    fetchImpl: fetchImpl as never,
    now: () => now,
  });
  return { redis, revoker, fetchImpl, signServiceAuth, exp: now / 1000 + 600 };
}

describe("SpaceCredentialRevoker", () => {
  it("reads the jti of a credential, and nothing from a malformed one", () => {
    expect(credentialJti(jwt("abc"))).toBe("abc");
    expect(credentialJti("not-a-jwt")).toBeNull();
  });

  it("takes back a removed member’s credential here at once and tells the other members’ hosts", async () => {
    const { redis, revoker, fetchImpl, signServiceAuth, exp } = setup();
    await revoker.recordIssued(SPACE, "did:plc:gone", jwt("j-gone"), exp);
    await revoker.recordIssued(SPACE, "did:plc:stays", jwt("j-stays"), exp);
    expect(await revoker.revoke(AUTHORITY, SPACE, ["did:plc:gone"])).toBe(1);
    expect(redis.keys.has(`at:space:revoked:${SPACE} j-gone`)).toBe(true);
    expect(redis.keys.has(`at:space:revoked:${SPACE} j-stays`)).toBe(false);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    // Only the member hosted elsewhere is told, with itself as the audience, as the reference PDS requires.
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      "https://pds.away.example/xrpc/com.atproto.space.notifyCredentialsRevoked",
    );
    expect(JSON.parse(String(init.body))).toEqual({
      space: SPACE,
      credentials: ["j-gone"],
    });
    expect(signServiceAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        aud: "did:plc:away",
        did: "did:plc:authority",
      }),
    );
  });

  it("takes back every outstanding credential when the whole space is revoked, public reads included", async () => {
    const { redis, revoker, exp } = setup();
    await revoker.recordIssued(SPACE, "did:plc:a", jwt("j-a"), exp);
    await revoker.recordIssued(SPACE, undefined, jwt("j-public"), exp);
    expect(await revoker.revoke(AUTHORITY, SPACE)).toBe(2);
    expect(redis.keys.has(`at:space:revoked:${SPACE} j-public`)).toBe(true);
    // Nothing left to revoke a second time.
    expect(await revoker.revoke(AUTHORITY, SPACE)).toBe(0);
  });
});
