import Fastify from "fastify";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { registerMrfAdminIntegration } from "./integration.js";
import { ensureDefaultModuleConfigs } from "./bootstrap.js";
import { InMemoryMRFAdminStore } from "./store.memory.js";
import { evaluateKeywordFilter } from "../../mrf/KeywordFilterPolicy.js";
import { COMMUNITY_SAFETY_PROFILE, resolveMrfBootstrapProfile } from "./community-safety-profile.js";

const now = () => "2026-12-14T00:00:00.000Z";
describe("community moderation bootstrap", () => {
  it("seeds AP-only review signals and never blocks literal discussion", async () => {
    const store = new InMemoryMRFAdminStore(now);
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SAFETY_PROFILE);
    const config = (await store.getModuleConfig("keyword-filter"))!;
    expect(config.mode).toBe("dry-run");
    expect(config.config["action"]).toBe("label");
    const input = { activityId: "https://example.test/activities/1", actorUri: "https://example.test/alice", text: "We condemn anti-black harassment." };
    expect(await evaluateKeywordFilter(store, { ...input, protocol: "ap" })).toMatchObject({ desiredAction: "label", appliedAction: "accept" });
    expect(await evaluateKeywordFilter(store, { ...input, protocol: "at" })).toBeNull();
  });
  it("does not overwrite any existing operator configuration", async () => {
    const store = new InMemoryMRFAdminStore(now);
    await ensureDefaultModuleConfigs(store, now);
    const before = await store.getModuleConfig("keyword-filter");
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SAFETY_PROFILE);
    expect(await store.getModuleConfig("keyword-filter")).toEqual(before);
    expect(() => resolveMrfBootstrapProfile("typo")).toThrow();
  });
  it("initializes policy without registering admin or public label endpoints", async () => {
    const app = Fastify();
    try {
      const runtime = await registerMrfAdminIntegration({ app, logger: pino({ level: "silent" }), enabled: true,
        registerAdminRoutes: false, adminToken: "", storeMode: "memory", redisUrl: "", redisPrefix: "test",
        bootstrapProfile: COMMUNITY_SAFETY_PROFILE });
      expect(await runtime.store.getModuleConfig("keyword-filter")).toMatchObject({ enabled: true, mode: "dry-run" });
      expect((await app.inject({ method: "GET", url: "/internal/admin/mrf/registry" })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: "/xrpc/com.atproto.label.queryLabels" })).statusCode).toBe(404);
    } finally { await app.close(); }
  });
});
