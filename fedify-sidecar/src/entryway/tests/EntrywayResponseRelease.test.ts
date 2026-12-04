import { describe, expect, it, vi } from "vitest";
import { AccountBundleVerifier } from "../AccountBundleVerifier.js";
import { ActivityPodsAppBootstrapClient } from "../ActivityPodsAppBootstrapClient.js";
import { ActivityPodsProvisioningClient } from "../ActivityPodsProvisioningClient.js";
import type { AccountRoute } from "../types.js";

// A response whose body keeps streaming until it is cancelled, as a slow or
// hostile upstream would. Unread error bodies must be cancelled, otherwise the
// connection stays open after the client clears its abort timer.
function streamingResponse(status: number, headers: Record<string, string> = {}) {
  let cancelled = false;
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls < 3) controller.enqueue(new TextEncoder().encode("secret-chunk "));
      // Never closes: the upstream keeps the transfer open.
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, { status, headers }),
    wasCancelled: () => cancelled,
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

const base = "http://localhost:3000";
const provider = {
  providerId: "default",
  baseUrl: base,
  provisioningBearerToken: "provider-backend-secret",
  appClientId: "https://memory.example/app",
  appBootstrapEnabled: true,
  appBootstrapPath: "/api/internal/entryway/app-bootstrap",
};

function route(): AccountRoute {
  return {
    accountId: "acct_11111111-1111-4111-8111-111111111111",
    canonicalAccountId: `${base}/alice/profile/card#me`,
    username: "alice",
    handle: "@alice@localhost",
    webId: `${base}/alice/profile/card#me`,
    actorId: `${base}/alice`,
    podStorageUrl: `${base}/alice/data/`,
    providerId: "default",
    providerBaseUrl: base,
    oidcIssuer: base,
    status: "provisioning",
    provisioning: {
      phase: "ACTOR_VALIDATED",
      attempts: 1,
      idempotencyKeyHash: "hash",
      requestFingerprint: "fingerprint",
      checks: [],
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

const oneAttempt = { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 };

describe("Entryway upstream clients release unread response bodies", () => {
  it.each([503, 403, 302])("provisioning client cancels a streaming HTTP %i body before throwing", async (status) => {
    const tracked = streamingResponse(status);
    const client = new ActivityPodsProvisioningClient({
      fetchFn: vi.fn().mockResolvedValue(tracked.response) as unknown as typeof fetch,
      retryPolicy: oneAttempt,
    });
    await expect(client.getProviderCapabilities(provider)).rejects.toMatchObject({
      code: "provider_request_failed",
      details: { providerStatus: status },
    });
    await flush();
    expect(tracked.wasCancelled()).toBe(true);
  });

  it("provisioning client cancels every failed attempt's body across retries", async () => {
    const attempts = [streamingResponse(503), streamingResponse(503), streamingResponse(503)];
    let index = 0;
    const client = new ActivityPodsProvisioningClient({
      fetchFn: vi.fn(async () => attempts[index++]!.response) as unknown as typeof fetch,
      retryPolicy: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    });
    await expect(client.getProviderCapabilities(provider)).rejects.toMatchObject({
      code: "provider_request_failed",
    });
    await flush();
    expect(attempts.map((attempt) => attempt.wasCancelled())).toEqual([true, true, true]);
  });

  it.each([428, 503])("app bootstrap client cancels a streaming HTTP %i body before throwing", async (status) => {
    const tracked = streamingResponse(status);
    const client = new ActivityPodsAppBootstrapClient({
      fetchFn: vi.fn().mockResolvedValue(tracked.response) as unknown as typeof fetch,
      retryPolicy: oneAttempt,
    });
    await expect(client.bootstrap({ provider, route: route() })).rejects.toBeDefined();
    await flush();
    expect(tracked.wasCancelled()).toBe(true);
  });

  it("bundle verifier cancels unread WebID, error and transient bodies", async () => {
    const webId = streamingResponse(200);
    const oidc = streamingResponse(404);
    const actor = streamingResponse(503);
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href === `${base}/alice/profile/card`) return webId.response;
      if (href === `${base}/.well-known/openid-configuration`) return oidc.response;
      if (href === `${base}/alice`) return actor.response;
      throw new Error("Unexpected destination");
    });
    const verifier = new AccountBundleVerifier({
      fetchFn: fetchMock as unknown as typeof fetch,
      retryPolicy: oneAttempt,
    });
    const result = await verifier.verify(route());
    expect(result.checks.find((check) => check.name === "webid_resolves")?.status).toBe("passed");
    expect(result.passed).toBe(false);
    await flush();
    expect(webId.wasCancelled()).toBe(true);
    expect(oidc.wasCancelled()).toBe(true);
    expect(actor.wasCancelled()).toBe(true);
  });
});
