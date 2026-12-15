import { isDeepStrictEqual } from "node:util";
import { listRegistrations } from "./registry/index.js";
import type { MRFAdminStore } from "./store.js";
import { COMMUNITY_SAFETY_PROFILE, COMMUNITY_SEMANTIC_PROFILE, communitySafetyKeywordDefaults, resolveMrfBootstrapProfile } from "./community-safety-profile.js";

export async function ensureDefaultModuleConfigs(
  store: MRFAdminStore,
  now: () => string,
  profile: ReturnType<typeof resolveMrfBootstrapProfile> = "standard",
): Promise<void> {
  for (const registration of listRegistrations()) {
    const existing = await store.getModuleConfig(registration.manifest.id);
    if (existing) {
      // An explicit v2 request may migrate only an untouched, review-only
      // system v1 default. Never reinterpret a custom or enforcement policy.
      if (profile === COMMUNITY_SEMANTIC_PROFILE && registration.manifest.id === "keyword-filter" &&
          existing.updatedBy === "system" && existing.revision === 0 &&
          existing.enabled === true && existing.mode === "dry-run" &&
          existing.priority === registration.manifest.defaultPriority && existing.stopOnMatch === false &&
          store.compareAndSetModuleConfig) {
        const v1 = registration.validateAndNormalizeConfig(communitySafetyKeywordDefaults(false)).config;
        if (isDeepStrictEqual(existing.config, v1)) {
          const expected = structuredClone(existing);
          const next = {
            ...expected,
            config: registration.validateAndNormalizeConfig(communitySafetyKeywordDefaults(true)).config,
            updatedAt: now(),
            updatedBy: "system:community-safety-v2",
            revision: 1,
          };
          await store.compareAndSetModuleConfig(registration.manifest.id, expected, next);
        }
      }
      continue;
    }

    const communityKeyword = (profile === COMMUNITY_SAFETY_PROFILE || profile === COMMUNITY_SEMANTIC_PROFILE) && registration.manifest.id === "keyword-filter";
    const config = communityKeyword
      ? registration.validateAndNormalizeConfig(communitySafetyKeywordDefaults(profile === COMMUNITY_SEMANTIC_PROFILE)).config
      : registration.getDefaultConfig();
    await store.setModuleConfig(registration.manifest.id, {
      enabled: registration.manifest.defaultMode !== "disabled",
      mode: communityKeyword ? "dry-run" : registration.manifest.defaultMode,
      priority: registration.manifest.defaultPriority,
      stopOnMatch: false,
      config,
      updatedAt: now(),
      updatedBy: "system",
      revision: 0,
    });
  }
}
