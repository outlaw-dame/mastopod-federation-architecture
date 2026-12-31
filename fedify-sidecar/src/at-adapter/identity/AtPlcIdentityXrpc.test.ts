/**
 * com.atproto.identity PLC methods: who may call them (as the reference PDS
 * decides it), the lexicon shapes, the call to ActivityPods and the mapping of
 * its answers to XRPC errors.
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerAtXrpcRoutes } from "../xrpc/AtXrpcFastifyBridge.js";
import type { AtSessionContext } from "../auth/AtSessionTypes.js";
import { AtPlcIdentityXrpc, HttpAtPodPlcIdentityClient } from "./AtPlcIdentityXrpc.js";

const ACCOUNT = "https://pod.example/alice";
const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const INTERNAL_TOKEN = "internal-secret";
const USER_KEY = "did:key:zDnaembgSGUhZULN2Caob4HLJPaxBh92N7rtH21TErzqf8HQo";
const PROVIDER_KEY = "did:key:zQ3shXjHeiBuRCKmM36cuYnm7YEMzhGnCmCyW92sRJ9pribSF";

const legacy = (scope: AtSessionContext["scope"]): AtSessionContext => ({
  canonicalAccountId: ACCOUNT,
  did: DID,
  handle: "alice.example.com",
  scope,
});
const oauth = (scopes: string[]): AtSessionContext => ({
  ...legacy(scopes.includes("transition:generic") ? "app_password_restricted" : "full"),
  oauthScopes: scopes,
});

const SESSIONS: Record<string, AtSessionContext> = {
  password: legacy("full"),
  "app-password": legacy("app_password_restricted"),
};
const OAUTH: Record<string, AtSessionContext> = {
  "oauth-identity": oauth(["atproto", "identity:*"]),
  "oauth-identity-attr": oauth(["atproto", "identity?attr=*"]),
  "oauth-handle": oauth(["atproto", "identity:handle"]),
  "oauth-plain": oauth(["atproto"]),
  "oauth-generic": oauth(["atproto", "transition:generic"]),
};

type PodAnswer = { status: number; body: Record<string, unknown> } | Error;

/** ActivityPods' internal route, behind a fetch stub: records each call, answers what the test queues. */
function server(answers: Record<string, PodAnswer> = {}) {
  const calls: Array<{ url: string; authorization: string; body: Record<string, unknown>; redirect?: string }> = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const method = url.split("/").pop() as string;
    calls.push({
      url,
      authorization: (init.headers as Record<string, string>)["authorization"] ?? "",
      body: JSON.parse(String(init.body)),
      ...(init.redirect ? { redirect: init.redirect } : {}),
    });
    const answer = answers[method] ?? { status: 200, body: {} };
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  });
  const pod = new HttpAtPodPlcIdentityClient({
    activityPodsBaseUrl: "http://activitypods:3000",
    bearerToken: INTERNAL_TOKEN,
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  const warn = vi.fn();
  const app = Fastify();
  registerAtXrpcRoutes(app, {
    xrpcServer: {} as any,
    sessionService: { verifyAccessToken: vi.fn(async (token: string) => SESSIONS[token] ?? null) } as any,
    oauthTokenVerifier: {
      verify: vi.fn(async (header: string | undefined) => {
        const token = header?.startsWith("Bearer ") ? header.slice(7) : "";
        return OAUTH[token] ? { session: OAUTH[token] } : { session: null, errorCode: "invalid_token" };
      }),
    } as any,
    plcIdentity: new AtPlcIdentityXrpc({ pod, logger: { warn } }),
  });
  return { app, calls, warn };
}

const as = (token: string) => ({ authorization: `Bearer ${token}` });
const post = (app: ReturnType<typeof Fastify>, method: string, token: string | null, payload?: unknown) =>
  app.inject({
    method: "POST",
    url: `/xrpc/com.atproto.identity.${method}`,
    headers: token ? as(token) : {},
    ...(payload === undefined ? {} : { payload: payload as any }),
  });

describe("com.atproto.identity PLC methods", () => {
  it("need a session", async () => {
    const { app, calls } = server();
    for (const method of ["requestPlcOperationSignature", "signPlcOperation", "submitPlcOperation"]) {
      expect((await post(app, method, null, {})).statusCode).toBe(401);
      expect((await post(app, method, "nope", {})).statusCode).toBe(401);
    }
    const get = await app.inject({ method: "GET", url: "/xrpc/com.atproto.identity.getRecommendedDidCredentials" });
    expect(get.statusCode).toBe(401);
    expect(calls).toHaveLength(0);
  });

  describe("requestPlcOperationSignature", () => {
    it("asks ActivityPods to mail a code for the session's own account and DID, with the internal token", async () => {
      const { app, calls } = server();
      const res = await post(app, "requestPlcOperationSignature", "password");
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe("");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(calls).toEqual([
        {
          url: "http://activitypods:3000/api/internal/atproto-identity/plc/request-signature",
          authorization: `Bearer ${INTERNAL_TOKEN}`,
          body: { canonicalAccountId: ACCOUNT, did: DID },
          // The internal token and the mailed code are never sent on to a redirect target.
          redirect: "error",
        },
      ]);
      // A client that sends a JSON content type with no body is fine too.
      const empty = await app.inject({
        method: "POST",
        url: "/xrpc/com.atproto.identity.requestPlcOperationSignature",
        headers: { ...as("password"), "content-type": "application/json" },
        payload: "",
      });
      expect(empty.statusCode).toBe(200);
    });

    it("refuses an app password and an OAuth token without the identity permission, as the reference PDS does", async () => {
      const { app, calls } = server();
      const appPassword = await post(app, "requestPlcOperationSignature", "app-password");
      expect(appPassword.statusCode).toBe(400);
      expect(appPassword.json()).toEqual({ error: "InvalidToken", message: "Bad token scope" });
      for (const token of ["oauth-plain", "oauth-generic"]) {
        const res = await post(app, "requestPlcOperationSignature", token);
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toBe("ScopeMissingError");
      }
      expect(calls).toHaveLength(0);
      for (const token of ["oauth-identity", "oauth-identity-attr"]) {
        expect((await post(app, "requestPlcOperationSignature", token)).statusCode).toBe(200);
      }
      expect(calls).toHaveLength(2);
    });

    it("passes on a refusal: no email address, rate limited", async () => {
      const noEmail = server({
        "request-signature": {
          status: 400,
          body: { name: "MoleculerError", message: "account does not have an email address", code: 400, type: "InvalidRequest" },
        },
      });
      const res = await post(noEmail.app, "requestPlcOperationSignature", "password");
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "InvalidRequest", message: "account does not have an email address" });
      const limited = server({
        "request-signature": { status: 429, body: { message: "Too many requests, please try again later", type: "RATE_LIMITED" } },
      });
      const tooMany = await post(limited.app, "requestPlcOperationSignature", "password");
      expect(tooMany.statusCode).toBe(429);
      expect(tooMany.json().error).toBe("RateLimitExceeded");
    });
  });

  describe("updateHandle", () => {
    it("passes the handle on for the session's own account", async () => {
      const { app, calls } = server();
      for (const token of ["password", "app-password", "oauth-identity", "oauth-handle"]) {
        const res = await post(app, "updateHandle", token, { handle: "alice.com" });
        expect([res.statusCode, res.body]).toEqual([200, ""]);
      }
      expect(calls).toHaveLength(4);
      expect(calls[0]).toMatchObject({
        url: "http://activitypods:3000/api/internal/atproto-identity/plc/update-handle",
        body: { canonicalAccountId: ACCOUNT, did: DID, handle: "alice.com" },
      });
    });

    it("needs the permission and a handle, and says why ActivityPods refused", async () => {
      const { app, calls } = server();
      for (const token of ["oauth-plain", "oauth-generic"]) {
        const res = await post(app, "updateHandle", token, { handle: "alice.com" });
        expect([res.statusCode, res.json().error]).toEqual([403, "ScopeMissingError"]);
      }
      for (const input of [{}, { handle: 1 }, { handle: "" }, { handle: "a".repeat(254) }]) {
        expect((await post(app, "updateHandle", "password", input)).statusCode).toBe(400);
      }
      expect((await post(app, "submitPlcOperation", "oauth-handle", { operation: {} })).statusCode).toBe(403);
      expect(calls).toHaveLength(0);
      const refused = server({
        "update-handle": {
          status: 400,
          body: { message: "External handle did not resolve to DID", type: "ATPROTO_HANDLE_NOT_PROVEN" },
        },
      });
      expect((await post(refused.app, "updateHandle", "password", { handle: "alice.com" })).json()).toEqual({
        error: "InvalidRequest",
        message: "External handle did not resolve to DID",
      });
    });
  });

  describe("signPlcOperation", () => {
    // What goat account plc add-rotation-key --first sends: the directory's /data with the key first, did dropped,
    // token added (agnostic.IdentitySignPlcOperation_Input).
    const goatBody = {
      alsoKnownAs: ["at://alice.example.com"],
      rotationKeys: [USER_KEY, PROVIDER_KEY],
      services: { atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: "https://pds.example.com" } },
      token: "ABCDE-FGHIJ",
      verificationMethods: { atproto: PROVIDER_KEY },
    };
    const operation = { type: "plc_operation", ...goatBody, token: undefined, prev: "bafyrei", sig: "sig" };

    it("passes goat's request on and answers the signed operation", async () => {
      const { app, calls } = server({ sign: { status: 200, body: { operation } } });
      const res = await post(app, "signPlcOperation", "password", goatBody);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ operation: JSON.parse(JSON.stringify(operation)) });
      expect(calls[0]!.url).toBe("http://activitypods:3000/api/internal/atproto-identity/plc/sign");
      expect(calls[0]!.body).toEqual({ canonicalAccountId: ACCOUNT, did: DID, ...goatBody });
    });

    it("refuses an app password and an OAuth token without the identity permission", async () => {
      const { app, calls } = server({ sign: { status: 200, body: { operation } } });
      expect((await post(app, "signPlcOperation", "app-password", goatBody)).json()).toEqual({
        error: "InvalidToken",
        message: "Bad token scope",
      });
      expect((await post(app, "signPlcOperation", "oauth-generic", goatBody)).statusCode).toBe(403);
      expect(calls).toHaveLength(0);
      expect((await post(app, "signPlcOperation", "oauth-identity", goatBody)).statusCode).toBe(200);
    });

    it("refuses input outside the lexicon before calling ActivityPods", async () => {
      const { app, calls } = server();
      for (const body of [{ token: 42 }, { rotationKeys: "did:key:z" }, { alsoKnownAs: [1] }, ["x"]]) {
        const res = await post(app, "signPlcOperation", "password", body);
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toBe("InvalidRequest");
      }
      expect(calls).toHaveLength(0);
    });

    it.each([
      [{ status: 400, body: { message: "Token is invalid", type: "InvalidToken" } }, 400, "InvalidToken"],
      [{ status: 400, body: { message: "Token is expired", type: "ExpiredToken" } }, 400, "ExpiredToken"],
      [
        { status: 400, body: { message: "email confirmation token required to sign PLC operations", type: "InvalidRequest" } },
        400,
        "InvalidRequest",
      ],
      [
        { status: 403, body: { message: "This host signs only these changes: ...", type: "PLC_TRANSITION_NOT_AUTHORIZED" } },
        400,
        "InvalidRequest",
      ],
      [{ status: 409, body: { message: "The requested operation changes nothing", type: "PLC_TRANSITION_NOT_AUTHORIZED" } }, 400, "InvalidRequest"],
      [{ status: 503, body: { message: "The PLC directory could not be read", type: "PLC_DIRECTORY_UNAVAILABLE" } }, 502, "UpstreamFailure"],
      [{ status: 401, body: { message: "Unauthorized", type: "INVALID_TOKEN" } }, 502, "UpstreamFailure"],
      [new Error("connect ECONNREFUSED"), 502, "UpstreamFailure"],
    ] as const)("maps ActivityPods' answer %# to an XRPC error", async (answer, status, error) => {
      const { app } = server({ sign: answer as PodAnswer });
      const res = await post(app, "signPlcOperation", "password", goatBody);
      expect(res.statusCode).toBe(status);
      expect(res.json().error).toBe(error);
      expect(JSON.stringify(res.json())).not.toContain(INTERNAL_TOKEN);
    });

    it("answers no internal detail of an ActivityPods failure", async () => {
      const internal = "connect ECONNREFUSED 10.0.0.7:6379 (redis://:hunter2@redis:6379)";
      for (const status of [500, 503]) {
        const { app } = server({ sign: { status, body: { name: "Error", message: internal } } });
        const res = await post(app, "signPlcOperation", "password", goatBody);
        expect(res.statusCode).toBe(502);
        expect(res.json().error).toBe("UpstreamFailure");
        expect(JSON.stringify(res.json())).not.toContain("ECONNREFUSED");
      }
      // ActivityPods' own refusals that say what to do are passed on.
      const { app } = server({
        "request-signature": {
          status: 503,
          body: { message: "The code could not be mailed; try again later", type: "MAIL_UNAVAILABLE" },
        },
      });
      const res = await post(app, "requestPlcOperationSignature", "password");
      expect(res.json()).toEqual({ error: "UpstreamFailure", message: "The code could not be mailed; try again later" });
    });

    it("never logs the code or the operation", async () => {
      const { app, warn } = server({ sign: { status: 500, body: { message: "boom", type: "X" } } });
      await post(app, "signPlcOperation", "password", goatBody);
      expect(warn).toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain(goatBody.token);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(USER_KEY);
    });
  });

  describe("submitPlcOperation", () => {
    const operation = { type: "plc_operation", rotationKeys: [USER_KEY, PROVIDER_KEY], prev: "bafyrei", sig: "sig" };

    it("passes the operation on; an app password may submit, as on the reference PDS", async () => {
      const { app, calls } = server({ submit: { status: 200, body: { did: DID, opCid: "bafyrei2", status: "confirmed" } } });
      for (const token of ["password", "app-password", "oauth-identity"]) {
        const res = await post(app, "submitPlcOperation", token, { operation });
        expect(res.statusCode).toBe(200);
        expect(res.body).toBe("");
      }
      expect(calls).toHaveLength(3);
      expect(calls[0]!.url).toBe("http://activitypods:3000/api/internal/atproto-identity/plc/submit");
      expect(calls[0]!.body).toEqual({ canonicalAccountId: ACCOUNT, did: DID, operation });
    });

    it("refuses an OAuth token without the identity permission, and a body without an operation", async () => {
      const { app, calls } = server();
      expect((await post(app, "submitPlcOperation", "oauth-generic", { operation })).statusCode).toBe(403);
      const missing = await post(app, "submitPlcOperation", "password", {});
      expect(missing.statusCode).toBe(400);
      expect(missing.json().error).toBe("InvalidRequest");
      expect(calls).toHaveLength(0);
    });

    it("passes on ActivityPods' refusal", async () => {
      const { app } = server({
        submit: { status: 400, body: { message: "Incorrect endpoint on atproto_pds service", type: "InvalidRequest" } },
      });
      const res = await post(app, "submitPlcOperation", "password", { operation });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "InvalidRequest", message: "Incorrect endpoint on atproto_pds service" });
    });
  });

  describe("getRecommendedDidCredentials", () => {
    it("answers the lexicon's fields for any session", async () => {
      const recommended = {
        rotationKeys: [PROVIDER_KEY],
        alsoKnownAs: ["at://alice.example.com"],
        verificationMethods: { atproto: PROVIDER_KEY },
        services: { atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: "https://pds.example.com" } },
      };
      const { app, calls } = server({ recommended: { status: 200, body: { ...recommended, extra: "dropped" } } });
      for (const token of ["password", "app-password", "oauth-generic"]) {
        const res = await app.inject({
          method: "GET",
          url: "/xrpc/com.atproto.identity.getRecommendedDidCredentials",
          headers: as(token),
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual(recommended);
      }
      expect(calls[0]!.body).toEqual({ canonicalAccountId: ACCOUNT, did: DID });
    });
  });

  it("are not served without ActivityPods' internal endpoint", async () => {
    const app = Fastify();
    registerAtXrpcRoutes(app, { xrpcServer: {} as any, sessionService: { verifyAccessToken: vi.fn() } as any });
    expect((await post(app, "requestPlcOperationSignature", "password")).statusCode).toBe(404);
  });

  it("the ActivityPods client needs a token and https or an internal host", () => {
    expect(() => new HttpAtPodPlcIdentityClient({ activityPodsBaseUrl: "http://activitypods:3000", bearerToken: " " })).toThrow();
    expect(
      () => new HttpAtPodPlcIdentityClient({ activityPodsBaseUrl: "http://pods.example.com", bearerToken: INTERNAL_TOKEN }),
    ).toThrow();
    expect(
      () => new HttpAtPodPlcIdentityClient({ activityPodsBaseUrl: "https://pods.example.com", bearerToken: INTERNAL_TOKEN }),
    ).not.toThrow();
  });
});
