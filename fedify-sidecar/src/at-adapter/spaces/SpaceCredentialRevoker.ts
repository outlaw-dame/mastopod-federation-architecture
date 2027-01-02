/**
 * Permissioned spaces, authority side: taking back the space credentials this server issued, before they expire.
 *
 * A credential lets its holder read every member's repo in a space for up to an hour (ten minutes by default), so
 * without this a removed member, or an app the policy no longer admits, keeps reading until it lapses. The field
 * guide's reference implementation revokes early, and com.atproto.space.notifyCredentialsRevoked is how an authority
 * tells a repo host; Bluesky's PDS receives it (pds/src/api/com/atproto/space/notifyCredentialsRevoked.ts).
 *
 *  - Each credential issued under a delegation is recorded against the member it was issued for; one issued without
 *    a delegation (a public read) is recorded with no member. Records expire with the credential.
 *  - Revoking for some members takes back theirs; revoking a whole space (its policy changed, or a moderator hid it)
 *    takes back every outstanding one, and holders simply authorize again under the new rules.
 *  - Repos hosted here learn at once, through the same Redis keys notifyCredentialsRevoked writes. Each member hosted
 *    elsewhere has its repo host told, under a service token from the authority with that member as the audience, as
 *    the reference PDS requires; up to 100 credential ids per call. Best effort: a host that misses it still refuses
 *    the credential when it expires.
 */

import type { Redis } from "ioredis";
import { fetch as undiciFetch } from "undici";
import { parsePublicHttpUrl, publicDispatcher } from "../../utils/safeHttp.js";
import { CLOCK_SKEW_SEC, SPACE_CREDENTIAL_MAX_AGE_SEC } from "@atproto/space";
import { NOTIFY_CREDENTIALS_REVOKED_LXM } from "./SpaceCredentials.js";

const ISSUED_PREFIX = "at:space:issued:";
const REVOKED_PREFIX = "at:space:revoked:";
const NO_MEMBER = "-";
/** As SpaceCredentials: a credential's longest life plus clock skew at issuance and expiry. */
const REVOKED_TTL_MS =
  (SPACE_CREDENTIAL_MAX_AGE_SEC + 2 * CLOCK_SKEW_SEC) * 1000;
const BATCH = 100;
const WRITER_PAGE = 500;
const REQUEST_TIMEOUT_MS = 10_000;
const DID_RE = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;

export interface SpaceCredentialRevokerOptions {
  redis: Pick<
    Redis,
    "zadd" | "zrangebyscore" | "zremrangebyscore" | "zrem" | "pexpire" | "set"
  >;
  podRepo: {
    spaceCall(
      did: string,
      method: "spaceListWriters",
      body: Record<string, unknown>,
    ): Promise<Record<string, unknown>>;
  };
  isLocalAccount(did: string): Promise<boolean>;
  resolvePdsEndpoint(did: string): Promise<string | null>;
  signServiceAuth(req: {
    canonicalAccountId: string;
    did: string;
    aud: string;
    lxm: string;
  }): Promise<{ token: string }>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

/** The `jti` of a credential this server signed (a compact JWT), or null when it has none. */
export function credentialJti(token: string): string | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const jti = (
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
        jti?: unknown;
      }
    ).jti;
    return typeof jti === "string" && jti.length >= 1 && jti.length <= 256
      ? jti
      : null;
  } catch {
    return null;
  }
}

export class SpaceCredentialRevoker {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  public constructor(private readonly options: SpaceCredentialRevokerOptions) {
    this.fetchImpl =
      options.fetchImpl ?? (undiciFetch as unknown as typeof fetch);
    this.now = options.now ?? Date.now;
  }

  /** Remember a credential just issued, for the member it was issued to (none for a public read), until it expires. */
  public async recordIssued(
    space: string,
    member: string | undefined,
    token: string,
    exp: number,
  ): Promise<void> {
    const jti = credentialJti(token);
    if (!jti) return;
    const key = `${ISSUED_PREFIX}${space}`;
    const expiresAt = exp * 1000;
    await this.options.redis.zadd(
      key,
      expiresAt,
      `${member ?? NO_MEMBER} ${jti}`,
    );
    await this.options.redis.zremrangebyscore(key, "-inf", this.now());
    await this.options.redis.pexpire(
      key,
      Math.max(expiresAt - this.now(), 1000) + REVOKED_TTL_MS,
    );
  }

  /**
   * Take back outstanding credentials for a space: those issued to `members`, or every one when `members` is omitted.
   * Answers how many were revoked. Never throws for a host that cannot be told.
   */
  public async revoke(
    authority: { did: string; canonicalAccountId: string },
    space: string,
    members?: readonly string[],
  ): Promise<number> {
    const key = `${ISSUED_PREFIX}${space}`;
    const outstanding = await this.options.redis.zrangebyscore(
      key,
      this.now(),
      "+inf",
    );
    const wanted = members ? new Set(members) : null;
    const chosen = outstanding.filter(
      (entry) => !wanted || wanted.has(entry.slice(0, entry.indexOf(" "))),
    );
    if (chosen.length === 0) return 0;
    const jtis = chosen.map((entry) => entry.slice(entry.indexOf(" ") + 1));
    // Repos hosted here refuse them at once.
    for (const jti of jtis)
      await this.options.redis.set(
        `${REVOKED_PREFIX}${space} ${jti}`,
        "1",
        "PX",
        REVOKED_TTL_MS,
      );
    await this.options.redis.zrem(key, ...chosen);
    void this.tellRemoteHosts(authority, space, jtis).catch((error: unknown) =>
      this.options.logger?.warn("Space credential revocation notice failed", {
        space,
        reason: (error as Error).message,
      }),
    );
    return jtis.length;
  }

  /** Every writer hosted elsewhere: its repo host is told, under a token whose audience is that writer. */
  private async tellRemoteHosts(
    authority: { did: string; canonicalAccountId: string },
    space: string,
    jtis: string[],
  ): Promise<void> {
    const writers = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const result = await this.options.podRepo.spaceCall(
        authority.did,
        "spaceListWriters",
        {
          space,
          limit: String(WRITER_PAGE),
          ...(cursor ? { cursor } : {}),
        },
      );
      for (const entry of Array.isArray(result["repos"])
        ? (result["repos"] as { repo?: unknown }[])
        : []) {
        if (typeof entry.repo === "string" && DID_RE.test(entry.repo))
          writers.add(entry.repo);
      }
      cursor =
        typeof result["cursor"] === "string" ? result["cursor"] : undefined;
      if (!cursor) break;
    }
    for (const member of writers) {
      if (
        member === authority.did ||
        (await this.options.isLocalAccount(member))
      )
        continue;
      try {
        await this.tell(authority, member, space, jtis);
      } catch (error) {
        this.options.logger?.warn("Space credential revocation not delivered", {
          space,
          member,
          reason: (error as Error).message,
        });
      }
    }
  }

  private async tell(
    authority: { did: string; canonicalAccountId: string },
    member: string,
    space: string,
    jtis: string[],
  ) {
    const endpoint = await this.options.resolvePdsEndpoint(member);
    const base = endpoint ? parsePublicHttpUrl(endpoint) : null;
    if (!base || base.protocol !== "https:")
      throw new Error("The repo host is not a public HTTPS address");
    const url = new URL(
      "/xrpc/com.atproto.space.notifyCredentialsRevoked",
      base,
    ).toString();
    const privateAllowed = process.env["ALLOW_PRIVATE_PREVIEW_FETCHES"] === "1";
    for (let i = 0; i < jtis.length; i += BATCH) {
      const { token } = await this.options.signServiceAuth({
        canonicalAccountId: authority.canonicalAccountId,
        did: authority.did,
        aud: member,
        lxm: NOTIFY_CREDENTIALS_REVOKED_LXM,
      });
      const response = (await this.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ space, credentials: jtis.slice(i, i + BATCH) }),
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...(privateAllowed || this.options.fetchImpl
          ? {}
          : { dispatcher: publicDispatcher() }),
      } as RequestInit)) as Response;
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok)
        throw new Error(`The repo host answered ${response.status}`);
    }
  }
}
