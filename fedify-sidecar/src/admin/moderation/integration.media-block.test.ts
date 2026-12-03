import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerModerationBridgeIntegration } from "./integration.js";

const PIPELINE = "http://media-pipeline.test";

async function suspendWithPipeline(responses: number[]) {
  const pipelineCalls: string[] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(PIPELINE)) return realFetch(input, init);
    pipelineCalls.push(url);
    const status = responses[Math.min(pipelineCalls.length - 1, responses.length - 1)]!;
    return new Response(status === 200 ? "{}" : "unavailable", { status });
  });

  const app = Fastify();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  await registerModerationBridgeIntegration({
    app,
    logger: logger as never,
    enabled: true,
    adminToken: "admin-token",
    storeMode: "memory",
    redisUrl: "redis://unused",
    redisPrefix: "test",
    identityBindingRepository: {
      getByWebId: async () => null,
      getByAtprotoDid: async () => null,
      getByActivityPubActorUri: async () => null,
    } as never,
    labelerDid: "did:web:labeler.test",
    mediaTakedowns: { pipelineBaseUrl: PIPELINE, pipelineToken: "pipeline-token" },
  });
  const response = await app.inject({
    method: "POST",
    url: "/internal/admin/moderation/decisions",
    headers: {
      authorization: "Bearer admin-token",
      "content-type": "application/json",
      "x-provider-permissions": "provider:write",
    },
    payload: { targetAtDid: "did:plc:examplebob12345678", action: "suspend" },
  });
  await app.close();
  return { response, pipelineCalls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("suspension media blocking through the media pipeline", () => {
  it("retries a failed block-account call and records the media as blocked once it succeeds", async () => {
    const { response, pipelineCalls } = await suspendWithPipeline([503, 200]);
    expect(response.statusCode).toBe(201);
    expect(pipelineCalls).toEqual([`${PIPELINE}/internal/remote-media/block-account`, `${PIPELINE}/internal/remote-media/block-account`]);
    expect(response.json().decision.accountMediaBlocked).toBe(true);
  });

  it("records the media as not blocked when every try fails", async () => {
    const { response, pipelineCalls } = await suspendWithPipeline([503]);
    expect(response.statusCode).toBe(201);
    expect(pipelineCalls.length).toBeGreaterThan(1);
    expect(response.json().decision.accountMediaBlocked).toBe(false);
  });
});
