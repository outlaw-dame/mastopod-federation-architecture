import Fastify from "fastify";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { registerMrfAdminIntegration } from "./integration.js";
import { ensureDefaultModuleConfigs, readEffectiveCommunityProfile } from "./bootstrap.js";
import { InMemoryMRFAdminStore } from "./store.memory.js";
import { evaluateKeywordFilter } from "../../mrf/KeywordFilterPolicy.js";
import { COMMUNITY_SAFETY_PROFILE, COMMUNITY_SEMANTIC_PROFILE, resolveMrfBootstrapProfile } from "./community-safety-profile.js";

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
  it("migrates untouched v1 exactly once into AP-only review mode", async () => {
    const store = new InMemoryMRFAdminStore(now);
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SAFETY_PROFILE);
    const v1 = (await store.getModuleConfig("keyword-filter"))!;
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SEMANTIC_PROFILE);
    const v2 = (await store.getModuleConfig("keyword-filter"))!;
    expect(v2).toMatchObject({ revision: 1, updatedBy: "system:community-safety-v2", mode: "dry-run", config: { action: "label", matchStrategy: "best" } });
    expect(v2.config["rules"]).not.toEqual(v1.config["rules"]);
    expect((v2.config["rules"] as Array<{ protocol: string }>).every(rule => rule.protocol === "ap")).toBe(true);
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SEMANTIC_PROFILE);
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SAFETY_PROFILE);
    expect(await store.getModuleConfig("keyword-filter")).toEqual(v2);
  });
  it("preserves changed revision, mode, enablement, and rules", async () => {
    for (const edit of [
      { revision: 1 }, { mode: "enforce" as const }, { enabled: false }, { updatedBy: "operator" },
      { priority: 99 }, { stopOnMatch: true }, { config: { rules: [], action: "label" } },
    ]) {
      const store = new InMemoryMRFAdminStore(now);
      await ensureDefaultModuleConfigs(store, now, COMMUNITY_SAFETY_PROFILE);
      const before = { ...(await store.getModuleConfig("keyword-filter"))!, ...edit };
      await store.setModuleConfig("keyword-filter", before);
      await ensureDefaultModuleConfigs(store, now, COMMUNITY_SEMANTIC_PROFILE);
      expect(await store.getModuleConfig("keyword-filter")).toEqual(before);
    }
  });
  it("preserves an operator edit between a missing read and first boot", async () => {
    const store = new InMemoryMRFAdminStore(now);
    const initialize = store.initializeModuleConfig.bind(store);
    store.initializeModuleConfig = async (id, config) => {
      if (id === "keyword-filter") {
        await store.setModuleConfig(id, { ...config, enabled: false, revision: 2, updatedBy: "operator" });
      }
      await initialize(id, config);
    };
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SEMANTIC_PROFILE);
    expect(await store.getModuleConfig("keyword-filter")).toMatchObject({ enabled: false, revision: 2, updatedBy: "operator" });
  });
  it("does not overwrite a concurrent configuration change", async () => {
    const store = new InMemoryMRFAdminStore(now);
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SAFETY_PROFILE);
    const cas = store.compareAndSetModuleConfig.bind(store);
    store.compareAndSetModuleConfig = async (moduleId, expected, next) => {
      await store.setModuleConfig(moduleId, { ...expected, enabled: false, revision: 1, updatedBy: "operator" });
      return cas(moduleId, expected, next);
    };
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SEMANTIC_PROFILE);
    expect(await store.getModuleConfig("keyword-filter")).toMatchObject({ enabled: false, revision: 1, updatedBy: "operator" });
  });
  it("reports persisted profile without confusing requested and active settings", async () => {
    const store = new InMemoryMRFAdminStore(now);
    expect(await readEffectiveCommunityProfile(store)).toBe("missing");
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SAFETY_PROFILE);
    expect(await readEffectiveCommunityProfile(store)).toBe(COMMUNITY_SAFETY_PROFILE);
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SEMANTIC_PROFILE);
    expect(await readEffectiveCommunityProfile(store)).toBe(COMMUNITY_SEMANTIC_PROFILE);
    const v2 = (await store.getModuleConfig("keyword-filter"))!;
    await store.setModuleConfig("keyword-filter", { ...v2, enabled: false });
    expect(await readEffectiveCommunityProfile(store)).toBe("custom-or-disabled");
    await store.setModuleConfig("keyword-filter", { ...v2, mode: "enforce" });
    expect(await readEffectiveCommunityProfile(store)).toBe("custom-or-disabled");
    await store.setModuleConfig("keyword-filter", { ...v2, config: { ...v2.config, rules: [] } });
    expect(await readEffectiveCommunityProfile(store)).toBe("custom-or-disabled");
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SEMANTIC_PROFILE);
    expect(await readEffectiveCommunityProfile(store)).toBe("custom-or-disabled");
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
