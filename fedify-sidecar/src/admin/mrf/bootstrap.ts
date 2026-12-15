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
    if (existing) continue;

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
