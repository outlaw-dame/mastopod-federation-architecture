import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { InMemoryMRFAdminStore } from "../mrf/store.memory.js";
import type { MRFAdminStore } from "../mrf/store.js";
import { registerServerDomainBlockRoute, serverDomainBlocks } from "./server-domain-blocks.js";

const TOKEN = "sidecar-token";

async function storeWith(rules: unknown[], options: { enabled?: boolean; mode?: "enforce" | "dry-run" } = {}) {
  const store = new InMemoryMRFAdminStore();
  await store.setModuleConfig("activitypub-subject-policy", {
    enabled: options.enabled ?? true,
    mode: options.mode ?? "enforce",
    priority: 1,
    stopOnMatch: true,
    config: { rules, traceReasons: true },
    updatedAt: "2026-12-20T00:00:00.000Z",
    updatedBy: "test",
    revision: 1,
  });
  return store;
}

describe("server-wide domain blocks", () => {
  it("lists rejected domains only, while the policy is on and enforcing", async () => {
    const rules = [
      { id: "1", action: "reject", domain: "spam.example" },
      { id: "2", action: "reject", domain: "bad.example" },
      { id: "3", action: "filter", domain: "noisy.example" },
      { id: "4", action: "reject", actorUri: "https://ok.example/users/x" },
      { id: "6", action: "reject", domain: "both.example", actorUri: "https://both.example/users/y" },
      { id: "5", action: "reject", domain: "spam.example" },
    ];
    expect(await serverDomainBlocks(await storeWith(rules))).toEqual(["bad.example", "both.example", "spam.example"]);
    expect(await serverDomainBlocks(await storeWith(rules, { mode: "dry-run" }))).toEqual([]);
    expect(await serverDomainBlocks(await storeWith(rules, { enabled: false }))).toEqual([]);
    expect(await serverDomainBlocks(null)).toEqual([]);
  });

  it("asks for the sidecar token, and answers 503 when the store cannot be read", async () => {
    let store: MRFAdminStore | null = await storeWith([{ id: "1", action: "reject", domain: "spam.example" }]);
    const app = Fastify();
    registerServerDomainBlockRoute(app, { sidecarToken: TOKEN, getStore: () => store });
    const get = (authorization?: string) =>
      app.inject({ method: "GET", url: "/internal/moderation/domain-blocks", headers: authorization ? { authorization } : {} });

    expect((await get()).statusCode).toBe(401);
    expect((await get("Bearer wrong-token-x")).statusCode).toBe(401);
    const ok = await get(`Bearer ${TOKEN}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ domains: ["spam.example"], servers: { rejected: ["spam.example"] } });

    store = { getModuleConfig: async () => { throw new Error("redis down"); } } as unknown as MRFAdminStore;
    expect((await get(`Bearer ${TOKEN}`)).statusCode).toBe(503);
    await app.close();
  });
});
