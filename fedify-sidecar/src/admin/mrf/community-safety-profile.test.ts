import Fastify from "fastify";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { registerMrfAdminIntegration } from "./integration.js";
import { countRetiredKeywordRules, ensureDefaultModuleConfigs, readEffectiveCommunityProfile } from "./bootstrap.js";
import { InMemoryMRFAdminStore } from "./store.memory.js";
import { evaluateKeywordFilter } from "../../mrf/KeywordFilterPolicy.js";
import { COMMUNITY_HASHTAG_PROFILE, COMMUNITY_SAFETY_PROFILE, communitySafetyKeywordDefaults, resolveMrfBootstrapProfile } from "./community-safety-profile.js";

const now = () => "2026-12-14T00:00:00.000Z";

/** The keyword policy as earlier versions stored it: every rule with its meaning settings, and for v2
 * the 16 phrases a second time, matched by meaning. */
function storedByEarlierVersion(profile: "v1" | "v2") {
  const old = (rule: object) => ({ ...rule, semantic: false, similarityThreshold: 0.75 });
  const v1 = communitySafetyKeywordDefaults(false);
  if (profile === "v1") return { ...v1, rules: v1.rules.map(old) };
  const hashtags = communitySafetyKeywordDefaults(true).rules.slice(v1.rules.length);
  return { ...v1, matchStrategy: "best", rules: [
    ...v1.rules.map(old),
    ...v1.rules.map(rule => ({ ...rule, wholeWord: false, semantic: true, similarityThreshold: 0.78 })),
    ...hashtags.map(old),
  ] };
}
async function storeWith(config: Record<string, unknown>, edit: object = {}) {
  const store = new InMemoryMRFAdminStore(now);
  await ensureDefaultModuleConfigs(store, now, COMMUNITY_SAFETY_PROFILE);
  await store.setModuleConfig("keyword-filter", { ...(await store.getModuleConfig("keyword-filter"))!, config, ...edit });
  return store;
}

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
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_HASHTAG_PROFILE);
    const v3 = (await store.getModuleConfig("keyword-filter"))!;
    expect(v3).toMatchObject({ revision: 1, updatedBy: "system:community-safety-v3", mode: "dry-run", config: { action: "label" } });
    expect(v3.config["rules"]).not.toEqual(v1.config["rules"]);
    expect((v3.config["rules"] as Array<{ protocol: string }>).every(rule => rule.protocol === "ap")).toBe(true);
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_HASHTAG_PROFILE);
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SAFETY_PROFILE);
    expect(await store.getModuleConfig("keyword-filter")).toEqual(v3);
  });
  it("moves an untouched v2 to v3 whichever profile is asked for, keeping its phrases and hashtags", async () => {
    expect(resolveMrfBootstrapProfile("community-safety-v2")).toBe(COMMUNITY_HASHTAG_PROFILE);
    for (const requested of [resolveMrfBootstrapProfile("community-safety-v2"), COMMUNITY_SAFETY_PROFILE, "standard"] as const) {
      for (const written of [{ updatedBy: "system", revision: 0 }, { updatedBy: "system:community-safety-v2", revision: 1 }]) {
        const store = await storeWith(storedByEarlierVersion("v2"), written);
        expect(await countRetiredKeywordRules(store)).toBe(16);
        await ensureDefaultModuleConfigs(store, now, requested);
        const v3 = (await store.getModuleConfig("keyword-filter"))!;
        expect(v3).toMatchObject({ revision: written.revision + 1, updatedBy: "system:community-safety-v3", mode: "dry-run", enabled: true });
        expect(v3.config).toEqual(communitySafetyKeywordDefaults(true));
        expect(await countRetiredKeywordRules(store)).toBe(0);
        expect(await readEffectiveCommunityProfile(store)).toBe(COMMUNITY_HASHTAG_PROFILE);
        await ensureDefaultModuleConfigs(store, now, requested);
        expect(await store.getModuleConfig("keyword-filter")).toEqual(v3);
      }
    }
  });
  it("moves a v1 stored by an earlier version only when v3 is asked for", async () => {
    const store = await storeWith(storedByEarlierVersion("v1"));
    const before = await store.getModuleConfig("keyword-filter");
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SAFETY_PROFILE);
    expect(await store.getModuleConfig("keyword-filter")).toEqual(before);
    expect(await readEffectiveCommunityProfile(store)).toBe(COMMUNITY_SAFETY_PROFILE);
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_HASHTAG_PROFILE);
    expect(await readEffectiveCommunityProfile(store)).toBe(COMMUNITY_HASHTAG_PROFILE);
  });
  it("leaves an edited v2 as the operator stored it", async () => {
    const v2 = storedByEarlierVersion("v2");
    for (const edit of [
      { revision: 2 }, { mode: "enforce" as const }, { enabled: false }, { updatedBy: "operator" },
      { config: { ...v2, action: "filter" } }, { config: { ...v2, rules: v2.rules.slice(1) } },
    ]) {
      const store = await storeWith(v2, { updatedBy: "system:community-safety-v2", revision: 1, ...edit });
      const before = await store.getModuleConfig("keyword-filter");
      await ensureDefaultModuleConfigs(store, now, COMMUNITY_HASHTAG_PROFILE);
      expect(await store.getModuleConfig("keyword-filter")).toEqual(before);
    }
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
      await ensureDefaultModuleConfigs(store, now, COMMUNITY_HASHTAG_PROFILE);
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
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_HASHTAG_PROFILE);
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
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_HASHTAG_PROFILE);
    expect(await store.getModuleConfig("keyword-filter")).toMatchObject({ enabled: false, revision: 1, updatedBy: "operator" });
  });
  it("reports persisted profile without confusing requested and active settings", async () => {
    const store = new InMemoryMRFAdminStore(now);
    expect(await readEffectiveCommunityProfile(store)).toBe("missing");
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_SAFETY_PROFILE);
    expect(await readEffectiveCommunityProfile(store)).toBe(COMMUNITY_SAFETY_PROFILE);
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_HASHTAG_PROFILE);
    expect(await readEffectiveCommunityProfile(store)).toBe(COMMUNITY_HASHTAG_PROFILE);
    const v3 = (await store.getModuleConfig("keyword-filter"))!;
    await store.setModuleConfig("keyword-filter", { ...v3, enabled: false });
    expect(await readEffectiveCommunityProfile(store)).toBe("custom-or-disabled");
    await store.setModuleConfig("keyword-filter", { ...v3, mode: "enforce" });
    expect(await readEffectiveCommunityProfile(store)).toBe("custom-or-disabled");
    await store.setModuleConfig("keyword-filter", { ...v3, config: { ...v3.config, rules: [] } });
    expect(await readEffectiveCommunityProfile(store)).toBe("custom-or-disabled");
    await ensureDefaultModuleConfigs(store, now, COMMUNITY_HASHTAG_PROFILE);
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
