/**
 * Server-wide domain blocks, for the Pod provider.
 *
 * GET /internal/moderation/domain-blocks (sidecar token) lists the domains this server rejects: the
 * activitypub-subject-policy rules with action "reject" and a domain (made by moderation decisions that block or
 * suspend a domain), while that module is enabled and enforcing. The Pod provider checks a starter pack's accounts
 * against them and takes accounts on a newly blocked domain out of every pack.
 *
 * Servers suspended by an enforced block list (IFTAS and the like) are included. The answer is a sorted list of
 * hostnames; each covers its subdomains too, as the inbound check does. `servers` says the same exactly, for callers
 * that check a host themselves: what is rejected by a rule, suspended or limited by a list, and never blocked by one. When the policy store cannot be read the
 * answer is 503, so the caller never takes an unreadable list for an empty one.
 */
import type { FastifyInstance } from "fastify";
import type { MRFAdminStore } from "../mrf/store.js";
import {
  activityPubSubjectPolicyRegistration,
  type ActivityPubSubjectPolicyConfig,
} from "../mrf/registry/modules/activitypub-subject-policy.js";
import { bearerAuthorized } from "../../discovery/routes.js";
import { activeFederationBlockSet, isEnforcedEntry } from "../../federation-blocks/active.js";

const MODULE_ID = "activitypub-subject-policy";

/** The domains rejected server-wide, sorted and without duplicates (empty when the policy is off or dry-run). */
export async function serverDomainBlocks(store: MRFAdminStore | null): Promise<string[]> {
  const domains = new Set<string>();
  // Block lists (IFTAS and the like) suspend servers too, while they are enforced.
  const blockSet = activeFederationBlockSet();
  for (const entry of blockSet.list()) {
    // This answer is read as covering subdomains, so entries that don't (shared hosting, or a domain with an
    // allowed host under it) are left out; the sidecar still enforces them itself.
    if (entry.severity !== "suspend" || entry.exactOnly || !isEnforcedEntry(entry)) continue;
    if (blockSet.hasAllowedSubdomain(entry.domain)) continue;
    domains.add(entry.domain);
  }
  for (const domain of await rejectedByRules(store)) domains.add(domain);
  return [...domains].sort();
}

/** The domains this server's own rules reject, while that module is on and enforcing. */
async function rejectedByRules(store: MRFAdminStore | null): Promise<string[]> {
  const domains = new Set<string>();
  if (!store) return [];
  const moduleConfig = await store.getModuleConfig(MODULE_ID);
  if (!moduleConfig || !moduleConfig.enabled || moduleConfig.mode !== "enforce") return [];
  const parsed = activityPubSubjectPolicyRegistration.validateAndNormalizeConfig(moduleConfig.config, {
    existingConfig: activityPubSubjectPolicyRegistration.getDefaultConfig(),
    partial: true,
  });
  const config = parsed.config as ActivityPubSubjectPolicyConfig;
  for (const rule of config.rules) {
    // A domain selector rejects every actor there, whatever the rule also names (selectors match independently).
    if (rule.action === "reject" && rule.domain) domains.add(rule.domain);
  }
  return [...domains].sort();
}

export interface ServerBlocks {
  /** Rejected by this server's own rules, subdomains included; the allow list doesn't change that. */
  rejected: string[];
  /** From the enforced block lists. `exact`: that host alone, not its subdomains (shared hosting). */
  suspended: Array<{ domain: string; exact?: true }>;
  limited: Array<{ domain: string; exact?: true }>;
  /** Never blocked by a list, subdomains included. */
  allowed: string[];
}

export async function serverBlocks(store: MRFAdminStore | null): Promise<ServerBlocks> {
  const blockSet = activeFederationBlockSet();
  const inForce = blockSet.list().filter((entry) => isEnforcedEntry(entry));
  const of = (severity: "suspend" | "silence") => inForce.filter((entry) => entry.severity === severity)
    .map(({ domain, exactOnly }) => ({ domain, ...(exactOnly ? { exact: true as const } : {}) }));
  return { rejected: await rejectedByRules(store), suspended: of("suspend"), limited: of("silence"), allowed: blockSet.allowed() };
}

export function registerServerDomainBlockRoute(
  app: FastifyInstance,
  deps: {
    sidecarToken: string;
    getStore: () => MRFAdminStore | null;
    logger?: { error(message: string, meta?: Record<string, unknown>): void };
  },
): void {
  app.get("/internal/moderation/domain-blocks", async (req, reply) => {
    if (!bearerAuthorized(req, deps.sidecarToken)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    try {
      const store = deps.getStore();
      const [domains, servers] = await Promise.all([serverDomainBlocks(store), serverBlocks(store)]);
      return reply.header("cache-control", "no-store").send({ domains, servers });
    } catch (error) {
      deps.logger?.error("Server-wide domain blocks could not be read", {
        error: error instanceof Error ? error.message : String(error),
      });
      return reply.code(503).send({ error: "unavailable" });
    }
  });
}
