import { describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import {
  handleCreateMediaTakedown,
  handleListMediaTakedowns,
  handleRevokeMediaTakedown,
  InMemoryMediaTakedownStore,
  type MediaTakedownDeps,
} from "./media-takedowns.js";
import { registerModerationBridgeFastifyRoutes } from "./fastify-routes.js";
import { forbidden } from "../mrf/errors.js";
import { errorToResponse } from "../mrf/utils.js";
import { rawBlobCidFromSha256Hex } from "../../at-adapter/blob/BlobCid.js";

const LOCAL_DID = "did:plc:alicelocal23456789abcdefg";
const REMOTE_DID = "did:plc:bobremote234567890abcdefg";
const SHA_OF_CID = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const CID = rawBlobCidFromSha256Hex(SHA_OF_CID);
const REMOTE_URL = "https://mastodon.example/system/media/a.jpg";

function setup(overrides: Partial<MediaTakedownDeps> = {}) {
  const pipelineCalls: Array<{ action: string; body: Record<string, unknown> }> = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    pipelineCalls.push({ action: String(url).split("/").pop()!, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  const pdsCalls: Array<[string, string, string | null]> = [];
  const deps: MediaTakedownDeps = {
    adminToken: "admin-token",
    store: new InMemoryMediaTakedownStore(),
    authorize: (req, permission) => {
      const granted = (req.headers.get("x-provider-permissions") || "").split(",");
      if (!granted.includes(permission)) throw forbidden(`Missing ${permission}`);
    },
    actorFromRequest: () => "provider:admin",
    now: () => "2026-12-03T22:00:00.000Z",
    pipelineBaseUrl: "http://media-pipeline:8090",
    pipelineToken: "pipeline-token",
    setLocalBlobTakedown: async (did, cid, ref) => {
      pdsCalls.push([did, cid, ref]);
      return did === LOCAL_DID;
    },
    fetchImpl: fetchImpl as unknown as typeof fetch,
    retryDelaysMs: [0, 0],
    ...overrides,
  };
  return { deps, pipelineCalls, pdsCalls };
}

const request = (method: string, body?: unknown, permission = "provider:write", path = "/internal/admin/moderation/media-takedowns") =>
  new Request(`http://localhost${path}`, {
    method,
    headers: { authorization: "Bearer admin-token", "content-type": "application/json", "x-provider-permissions": permission },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe("media takedowns from the moderation dashboard", () => {
  it("a remote fediverse file: the pipeline blocks its URL", async () => {
    const { deps, pipelineCalls, pdsCalls } = setup();
    const response = await handleCreateMediaTakedown(request("POST", { target: { sourceUrl: REMOTE_URL }, reason: "graphic" }), deps);
    expect(response.status).toBe(201);
    const { takedown } = (await response.json()) as { takedown: { id: string; effects: unknown } };
    expect(pipelineCalls).toEqual([{ action: "block", body: { sourceUrl: REMOTE_URL, reason: `media-takedown:${takedown.id}` } }]);
    expect(pdsCalls).toEqual([]);
    expect(takedown.effects).toEqual({ pipelineBlocked: true, pdsBlobTakendown: false });
  });

  it("an ATProto blob on another PDS is blocked by its content hash; one hosted here is also taken down on our PDS", async () => {
    const { deps, pipelineCalls, pdsCalls } = setup();
    await handleCreateMediaTakedown(request("POST", { target: { atDid: REMOTE_DID, atCid: CID } }), deps);
    expect(pipelineCalls[0]!.body).toMatchObject({ sha256: SHA_OF_CID });

    const response = await handleCreateMediaTakedown(request("POST", { target: { atDid: LOCAL_DID, atCid: CID } }), deps);
    const { takedown } = (await response.json()) as { takedown: { id: string; effects: unknown } };
    expect(pdsCalls.at(-1)).toEqual([LOCAL_DID, CID, `media-takedown:${takedown.id}`]);
    expect(takedown.effects).toEqual({ pipelineBlocked: true, pdsBlobTakendown: true });
  });

  it("refuses a takedown nothing could enforce instead of recording one that did nothing", async () => {
    const { deps } = setup({ pipelineBaseUrl: undefined, pipelineToken: undefined });
    await expect(handleCreateMediaTakedown(request("POST", { target: { sourceUrl: REMOTE_URL } }), deps)).rejects.toMatchObject({ status: 500 });
    const list = (await (await handleListMediaTakedowns(request("GET", undefined, "provider:read"), deps)).json()) as { takedowns: unknown[] };
    expect(list.takedowns).toEqual([]);
  });

  it("a pipeline call that fails after it may have applied still leaves a takedown that can be revoked", async () => {
    const failing = vi.fn(async () => { throw new Error("timeout"); });
    const { deps } = setup({ fetchImpl: failing as unknown as typeof fetch });
    await expect(handleCreateMediaTakedown(request("POST", { target: { sourceUrl: REMOTE_URL } }), deps)).rejects.toThrow();
    const list = (await (await handleListMediaTakedowns(request("GET", undefined, "provider:read"), deps)).json()) as { takedowns: Array<{ effects: { pipelineBlocked: boolean } }> };
    expect(list.takedowns[0]?.effects.pipelineBlocked).toBe(true);
  });

  it("revoking restores exactly what the takedown did", async () => {
    const { deps, pipelineCalls, pdsCalls } = setup();
    const created = await handleCreateMediaTakedown(request("POST", { target: { atDid: LOCAL_DID, atCid: CID } }), deps);
    const { takedown } = (await created.json()) as { takedown: { id: string } };
    const revoked = await handleRevokeMediaTakedown(request("POST", undefined), deps, takedown.id);
    expect(revoked.status).toBe(200);
    expect(pipelineCalls.at(-1)).toEqual({ action: "unblock", body: { sha256: SHA_OF_CID, reason: `media-takedown:${takedown.id}` } });
    expect(pdsCalls.at(-1)).toEqual([LOCAL_DID, CID, null]);
    const again = (await (await handleRevokeMediaTakedown(request("POST", undefined), deps, takedown.id)).json()) as { message: string };
    expect(again.message).toBe("Already revoked");

    const list = (await (await handleListMediaTakedowns(request("GET", undefined, "provider:read"), deps)).json()) as { takedowns: Array<{ revoked: boolean }> };
    expect(list.takedowns).toEqual([expect.objectContaining({ revoked: true, revokedBy: "provider:admin" })]);
  });

  it("refuses bad targets, missing permission and a wrong token", async () => {
    const { deps } = setup();
    for (const target of [{}, { sourceUrl: "file:///etc/passwd" }, { sourceUrl: "https://u:p@x.example/a" }, { sha256: "ABC" }, { atDid: REMOTE_DID }]) {
      await expect(handleCreateMediaTakedown(request("POST", { target }), deps)).rejects.toMatchObject({ status: 400 });
    }
    await expect(handleCreateMediaTakedown(request("POST", { target: { sourceUrl: REMOTE_URL } }, "provider:read"), deps)).rejects.toMatchObject({ status: 403 });
    const wrongToken = new Request("http://localhost/x", { method: "POST", headers: { authorization: "Bearer nope" }, body: "{}" });
    await expect(handleCreateMediaTakedown(wrongToken, deps)).rejects.toMatchObject({ status: 401 });
  });

  it("a pipeline failure is an error, never a silent success", async () => {
    const { deps } = setup({ fetchImpl: (async () => new Response("down", { status: 503 })) as unknown as typeof fetch });
    const error = await handleCreateMediaTakedown(request("POST", { target: { sourceUrl: REMOTE_URL } }), deps).catch((e) => e);
    expect(errorToResponse(error).status).toBe(500);
  });

  it("a pipeline call that fails in transit or with 5xx is tried again; a refusal is not", async () => {
    let calls = 0;
    const flaky = vi.fn(async () => (++calls === 1 ? new Response("busy", { status: 503 }) : new Response("{}", { status: 200 })));
    const { deps } = setup({ fetchImpl: flaky as unknown as typeof fetch });
    const created = await handleCreateMediaTakedown(request("POST", { target: { sourceUrl: REMOTE_URL } }), deps);
    expect(created.status).toBe(201);
    expect(flaky).toHaveBeenCalledTimes(2);

    const refused = vi.fn(async () => new Response("bad", { status: 400 }));
    const second = setup({ fetchImpl: refused as unknown as typeof fetch });
    await expect(handleCreateMediaTakedown(request("POST", { target: { sourceUrl: REMOTE_URL } }), second.deps)).rejects.toThrow();
    expect(refused).toHaveBeenCalledTimes(1);

    const down = vi.fn(async () => { throw new Error("ECONNREFUSED"); });
    const third = setup({ fetchImpl: down as unknown as typeof fetch });
    await expect(handleCreateMediaTakedown(request("POST", { target: { sourceUrl: REMOTE_URL } }), third.deps)).rejects.toThrow(/ECONNREFUSED/);
    expect(down).toHaveBeenCalledTimes(3);
  });

  it("is reachable through the moderation routes", async () => {
    const { deps } = setup();
    const app = Fastify();
    registerModerationBridgeFastifyRoutes(app, { adminToken: deps.adminToken, authorize: deps.authorize, actorFromRequest: deps.actorFromRequest, now: deps.now } as never, {
      mediaTakedowns: { store: deps.store, pipelineBaseUrl: deps.pipelineBaseUrl, pipelineToken: deps.pipelineToken, fetchImpl: deps.fetchImpl },
    });
    const response = await app.inject({
      method: "POST",
      url: "/internal/admin/moderation/media-takedowns",
      headers: { authorization: "Bearer admin-token", "x-provider-permissions": "provider:write", "content-type": "application/json" },
      payload: { target: { sourceUrl: REMOTE_URL } },
    });
    expect(response.statusCode).toBe(201);
    await app.close();
  });
});
