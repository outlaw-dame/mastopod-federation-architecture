import { isDeepStrictEqual } from "node:util";
import { getRegistration, listRegistrations } from "./registry/index.js";
import type { MRFAdminStore } from "./store.js";
import { withoutRetiredKeywordSettings } from "./registry/modules/keyword-filter.js";
import type { MRFModuleConfig } from "./types.js";
import {
  COMMUNITY_HASHTAG_PROFILE, COMMUNITY_SAFETY_PROFILE, RETIRED_SEMANTIC_PROFILE,
  communitySafetyKeywordDefaults, type MrfBootstrapProfile,
} from "./community-safety-profile.js";

/** Whether the stored keyword policy is one this file wrote, unedited, that v3 replaces: v1 when v3 is
 * asked for, and v2 always, since the rules that set it apart are retired. */
function isReplacedByHashtagProfile(existing: MRFModuleConfig, profile: MrfBootstrapProfile, defaultPriority: number,
  defaults: (hashtags: boolean) => Record<string, unknown>): boolean {
  if (existing.enabled !== true || existing.mode !== "dry-run" ||
      existing.priority !== defaultPriority || existing.stopOnMatch !== false) return false;
  const seeded = existing.updatedBy === "system" && existing.revision === 0;
  const migrated = existing.updatedBy === `system:${RETIRED_SEMANTIC_PROFILE}` && existing.revision === 1;
  if (!seeded && !migrated) return false;
  const { config, retiredRules } = withoutRetiredKeywordSettings(existing.config);
  if (retiredRules > 0) return isDeepStrictEqual(config, defaults(true));
  return seeded && profile === COMMUNITY_HASHTAG_PROFILE && isDeepStrictEqual(config, defaults(false));
}

export async function ensureDefaultModuleConfigs(
  store: MRFAdminStore,
  now: () => string,
  profile: MrfBootstrapProfile = "standard",
): Promise<void> {
  for (const registration of listRegistrations()) {
    const existing = await store.getModuleConfig(registration.manifest.id);
    if (existing) {
      // Move only an untouched, review-only system default to v3. Never reinterpret a custom or
      // enforcement policy.
      if (registration.manifest.id === "keyword-filter" && store.compareAndSetModuleConfig) {
        const defaults = (hashtags: boolean) => registration.validateAndNormalizeConfig(communitySafetyKeywordDefaults(hashtags)).config;
        if (isReplacedByHashtagProfile(existing, profile, registration.manifest.defaultPriority, defaults)) {
          const expected = structuredClone(existing);
          await store.compareAndSetModuleConfig(registration.manifest.id, expected, {
            ...expected,
            config: defaults(true),
            updatedAt: now(),
            updatedBy: `system:${COMMUNITY_HASHTAG_PROFILE}`,
            revision: expected.revision + 1,
          });
        }
      }
      continue;
    }

    const communityKeyword = profile !== "standard" && registration.manifest.id === "keyword-filter";
    const config = communityKeyword
      ? registration.validateAndNormalizeConfig(communitySafetyKeywordDefaults(profile === COMMUNITY_HASHTAG_PROFILE)).config
      : registration.getDefaultConfig();
    await store.initializeModuleConfig(registration.manifest.id, {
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

/** Read persisted policy rather than treating a requested profile as active.
 * Return only a fixed classification; never log operator rules or content.
 */
export async function readEffectiveCommunityProfile(store: MRFAdminStore):
  Promise<typeof COMMUNITY_SAFETY_PROFILE | typeof COMMUNITY_HASHTAG_PROFILE | "custom-or-disabled" | "missing"> {
  const current = await store.getModuleConfig("keyword-filter");
  if (!current) return "missing";
  const registration = getRegistration("keyword-filter");
  if (!registration || current.enabled !== true || current.mode !== "dry-run" ||
      current.priority !== registration.manifest.defaultPriority || current.stopOnMatch !== false) {
    return "custom-or-disabled";
  }
  const { config } = withoutRetiredKeywordSettings(current.config);
  for (const hashtags of [false, true]) {
    const expected = registration.validateAndNormalizeConfig(communitySafetyKeywordDefaults(hashtags)).config;
    if (isDeepStrictEqual(config, expected)) return hashtags ? COMMUNITY_HASHTAG_PROFILE : COMMUNITY_SAFETY_PROFILE;
  }
  return "custom-or-disabled";
}

/** How many stored keyword rules matched by meaning and so no longer do anything. */
export async function countRetiredKeywordRules(store: MRFAdminStore): Promise<number> {
  const current = await store.getModuleConfig("keyword-filter");
  return current ? withoutRetiredKeywordSettings(current.config).retiredRules : 0;
}
