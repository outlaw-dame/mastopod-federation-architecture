import { randomUUID } from "node:crypto";
import type { MRFAdminStore } from "../admin/mrf/store.js";
import type { MRFDecisionTrace, MRFMode } from "../admin/mrf/types.js";
import {
  activityPubSubjectPolicyRegistration,
  type ActivityPubSubjectPolicyConfig,
  type ActivityPubSubjectRule,
} from "../admin/mrf/registry/modules/activitypub-subject-policy.js";

export interface ActivityPubSubjectPolicyInput {
  activityId: string;
  actorUri: string;
  actorWebId?: string;
  originHost?: string;
  visibility?: "public" | "unlisted" | "followers" | "direct" | "unknown";
}

export interface ActivityPubSubjectPolicyDecision {
  moduleId: "activitypub-subject-policy";
  traceId: string;
  mode: MRFMode;
  desiredAction: "accept" | "filter" | "reject";
  appliedAction: "accept" | "filter" | "reject";
  matchedRuleId: string;
  matchedOn: "actor-uri" | "webid" | "domain";
  matchedValue: string;
  reason?: string;
}

interface MatchResult {
  rule: ActivityPubSubjectRule;
  action: "filter" | "reject";
  matchedOn: "actor-uri" | "webid" | "domain";
  matchedValue: string;
}

function extractDomain(uri: string): string | undefined {
  try {
    return new URL(uri).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

function rankRule(rule: ActivityPubSubjectRule): number {
  if (rule.action === "reject" && rule.actorUri) return 0;
  if (rule.action === "reject" && rule.webId) return 1;
  if (rule.action === "reject" && rule.domain) return 2;
  if (rule.action === "filter" && rule.actorUri) return 3;
  if (rule.action === "filter" && rule.webId) return 4;
  return 5;
}

function findMatch(
  config: ActivityPubSubjectPolicyConfig,
  input: ActivityPubSubjectPolicyInput,
): MatchResult | null {
  const actorUri = input.actorUri;
  const actorWebId = input.actorWebId;
  // "bad.social." is the same server as "bad.social".
  const actorDomain = (input.originHost?.toLowerCase() || extractDomain(actorUri))?.replace(/\.$/, "");
  const rules = [...config.rules].sort((left, right) => rankRule(left) - rankRule(right));

  for (const rule of rules) {
    if (rule.actorUri && rule.actorUri === actorUri) {
      return { rule, action: rule.action, matchedOn: "actor-uri", matchedValue: actorUri };
    }
    if (rule.webId && actorWebId && rule.webId === actorWebId) {
      return { rule, action: rule.action, matchedOn: "webid", matchedValue: actorWebId };
    }
    // A domain rule covers its subdomains, as server blocks do everywhere else (Mastodon included).
    if (rule.domain && actorDomain && (rule.domain === actorDomain || actorDomain.endsWith(`.${rule.domain}`))) {
      return { rule, action: rule.action, matchedOn: "domain", matchedValue: actorDomain };
    }
  }

  return null;
}

async function appendTrace(store: MRFAdminStore, trace: MRFDecisionTrace): Promise<void> {
  await store.appendTrace(trace);
}

export async function evaluateActivityPubSubjectPolicy(
  store: MRFAdminStore | null,
  input: ActivityPubSubjectPolicyInput,
  options?: {
    now?: () => string;
    requestId?: string;
  },
): Promise<ActivityPubSubjectPolicyDecision | null> {
  if (!store) return null;

  const moduleConfig = await store.getModuleConfig("activitypub-subject-policy");
  if (!moduleConfig || !moduleConfig.enabled) {
    return null;
  }

  const parsed = activityPubSubjectPolicyRegistration.validateAndNormalizeConfig(moduleConfig.config, {
    existingConfig: activityPubSubjectPolicyRegistration.getDefaultConfig(),
    partial: true,
  });
  const config = parsed.config as ActivityPubSubjectPolicyConfig;
  const match = findMatch(config, input);
  if (!match) {
    return null;
  }

  const now = options?.now ?? (() => new Date().toISOString());
  const requestId = options?.requestId ?? randomUUID();
  const traceId = randomUUID();
  const reason = match.rule.reason
    ?? `${match.action === "reject" ? "Rejected" : "Filtered"} ActivityPub subject matched by ${match.matchedOn}: ${match.matchedValue}`;
  const desiredAction = match.action;
  const appliedAction = moduleConfig.mode === "enforce" ? desiredAction : "accept";

  await appendTrace(store, {
    traceId,
    requestId,
    activityId: input.activityId,
    actorId: input.actorUri,
    originHost: input.originHost ?? extractDomain(input.actorUri),
    visibility: input.visibility,
    moduleId: "activitypub-subject-policy",
    mode: moduleConfig.mode,
    action: desiredAction,
    reason: config.traceReasons ? reason : undefined,
    createdAt: now(),
    redacted: false,
  });

  return {
    moduleId: "activitypub-subject-policy",
    traceId,
    mode: moduleConfig.mode,
    desiredAction,
    appliedAction,
    matchedRuleId: match.rule.id,
    matchedOn: match.matchedOn,
    matchedValue: match.matchedValue,
    reason: config.traceReasons ? reason : undefined,
  };
}


/** Current AP subject-policy contribution for an already verified account or
 * object. This is not an object visibility/ACL or complete hosting decision.
 * The caller establishes actor and WebID binding; never infer identity from
 * a client assertion or apply this AP policy to a native AT record.
 * Reuses the existing rule matcher, with no per-item trace writes or new store.
 */
export async function checkCurrentActivityPubSubjectAdmission(
  deps: {
    store: Pick<MRFAdminStore, "getModuleConfig">;
    isDomainBlocked(host: string): Promise<boolean>;
  },
  subject: { actorUri: string; actorWebId?: string; objectUri?: string },
): Promise<"allow" | "deny" | "unavailable"> {
  try {
    const normalize = (value: string, allowFragment: boolean): URL => {
      if (typeof value !== "string" || value.length > 2048 || /[\s\x00-\x1f\x7f]/u.test(value)) {
        throw Error("Invalid verified subject identifier");
      }
      const url = new URL(value);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
          (!allowFragment && url.hash)) throw Error("Invalid verified subject URI");
      return url;
    };
    const actor = normalize(subject.actorUri, false);
    const webId = subject.actorWebId === undefined ? undefined : normalize(subject.actorWebId, true);
    const object = subject.objectUri === undefined ? undefined : normalize(subject.objectUri, true);
    const hosts = new Set([actor.hostname, ...(webId ? [webId.hostname] : []), ...(object ? [object.hostname] : [])]);
    for (const host of hosts) {
      const blocked = await deps.isDomainBlocked(host);
      if (blocked === true) return "deny";
      if (blocked !== false) return "unavailable";
    }
    const config = await deps.store.getModuleConfig("activitypub-subject-policy");
    if (!config || typeof config.enabled !== "boolean" ||
        !["disabled", "dry-run", "enforce"].includes(config.mode)) return "unavailable";
    const parsed = activityPubSubjectPolicyRegistration.validateAndNormalizeConfig(config.config);
    if (!config.enabled || config.mode !== "enforce") return "allow";
    for (const host of hosts) {
      const match = findMatch(parsed.config, {
        activityId: object?.href ?? actor.href,
        actorUri: actor.href, actorWebId: webId?.href, originHost: host,
      });
      if (match) return "deny";
    }
    return "allow";
  } catch {
    return "unavailable";
  }
}
