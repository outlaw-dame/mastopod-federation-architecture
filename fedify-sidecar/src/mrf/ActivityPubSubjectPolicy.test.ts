import { describe, expect, it } from "vitest";
import { ensureDefaultModuleConfigs } from "../admin/mrf/bootstrap.js";
import { InMemoryMRFAdminStore } from "../admin/mrf/store.memory.js";
import { checkCurrentActivityPubSubjectAdmission, evaluateActivityPubSubjectPolicy } from "./ActivityPubSubjectPolicy.js";

describe("evaluateActivityPubSubjectPolicy", () => {
  it("rejects matching actor URIs in enforce mode", async () => {
    const now = () => "2026-04-21T12:00:00.000Z";
    const store = new InMemoryMRFAdminStore(now);
    await ensureDefaultModuleConfigs(store, now);

    const current = await store.getModuleConfig("activitypub-subject-policy");
    expect(current).not.toBeNull();
    if (!current) throw new Error("activitypub-subject-policy config missing");

    await store.setModuleConfig("activitypub-subject-policy", {
      ...current,
      mode: "enforce",
      config: {
        ...current.config,
        rules: [
          {
            id: "rule-reject-actor",
            action: "reject",
            actorUri: "https://blocked.example/users/spammer",
          },
        ],
      },
    });

    const decision = await evaluateActivityPubSubjectPolicy(store, {
      activityId: "https://blocked.example/activities/1",
      actorUri: "https://blocked.example/users/spammer",
      visibility: "public",
    }, { now, requestId: "req-ap-subject-1" });

    expect(decision?.desiredAction).toBe("reject");
    expect(decision?.appliedAction).toBe("reject");
    expect(decision?.matchedRuleId).toBe("rule-reject-actor");
    expect(decision?.matchedOn).toBe("actor-uri");
  });

  it("filters matching WebIDs in dry-run mode without applying", async () => {
    const now = () => "2026-04-21T12:00:00.000Z";
    const store = new InMemoryMRFAdminStore(now);
    await ensureDefaultModuleConfigs(store, now);

    const current = await store.getModuleConfig("activitypub-subject-policy");
    expect(current).not.toBeNull();
    if (!current) throw new Error("activitypub-subject-policy config missing");

    await store.setModuleConfig("activitypub-subject-policy", {
      ...current,
      mode: "dry-run",
      config: {
        ...current.config,
        rules: [
          {
            id: "rule-filter-webid",
            action: "filter",
            webId: "https://pod.example/alice/profile/card",
          },
        ],
      },
    });

    const decision = await evaluateActivityPubSubjectPolicy(store, {
      activityId: "https://remote.example/activities/2",
      actorUri: "https://remote.example/users/alice",
      actorWebId: "https://pod.example/alice/profile/card",
      visibility: "followers",
    }, { now, requestId: "req-ap-subject-2" });

    expect(decision?.desiredAction).toBe("filter");
    expect(decision?.appliedAction).toBe("accept");
    expect(decision?.matchedRuleId).toBe("rule-filter-webid");
    expect(decision?.matchedOn).toBe("webid");
  });

  it("prefers reject over filter when a stronger domain rule exists", async () => {
    const now = () => "2026-04-21T12:00:00.000Z";
    const store = new InMemoryMRFAdminStore(now);
    await ensureDefaultModuleConfigs(store, now);

    const current = await store.getModuleConfig("activitypub-subject-policy");
    expect(current).not.toBeNull();
    if (!current) throw new Error("activitypub-subject-policy config missing");

    await store.setModuleConfig("activitypub-subject-policy", {
      ...current,
      mode: "enforce",
      config: {
        ...current.config,
        rules: [
          {
            id: "rule-filter-actor",
            action: "filter",
            actorUri: "https://remote.example/users/alice",
          },
          {
            id: "rule-reject-domain",
            action: "reject",
            domain: "remote.example",
          },
        ],
      },
    });

    const decision = await evaluateActivityPubSubjectPolicy(store, {
      activityId: "https://remote.example/activities/3",
      actorUri: "https://remote.example/users/alice",
    }, { now, requestId: "req-ap-subject-3" });

    expect(decision?.desiredAction).toBe("reject");
    expect(decision?.matchedRuleId).toBe("rule-reject-domain");
    expect(decision?.matchedOn).toBe("domain");
    expect(decision?.matchedValue).toBe("remote.example");
  });

  it("returns null when no subject rule matches", async () => {
    const now = () => "2026-04-21T12:00:00.000Z";
    const store = new InMemoryMRFAdminStore(now);
    await ensureDefaultModuleConfigs(store, now);

    const decision = await evaluateActivityPubSubjectPolicy(store, {
      activityId: "https://remote.example/activities/4",
      actorUri: "https://remote.example/users/alice",
    }, { now, requestId: "req-ap-subject-4" });

    expect(decision).toBeNull();
  });
});

describe("current AP subject policy on read candidates", () => {
  const actor = "https://remote.example/users/alice";
  async function fixture() {
    const store = new InMemoryMRFAdminStore();
    await ensureDefaultModuleConfigs(store, () => "2026-12-14T00:00:00.000Z");
    const config = (await store.getModuleConfig("activitypub-subject-policy"))!;
    const blocked = new Set<string>();
    const deps = { store, isDomainBlocked: async (host: string) => blocked.has(host) };
    return { store, config, blocked, deps };
  }
  it("rechecks current account and content policy instead of relying on ingestion", async () => {
    const { store, config, deps } = await fixture();
    expect(await checkCurrentActivityPubSubjectAdmission(deps, { actorUri: actor })).toBe("allow");
    await store.setModuleConfig("activitypub-subject-policy", {
      ...config, enabled: true, mode: "enforce", config: {
        ...config.config, rules: [{ id: "actor", action: "reject", actorUri: actor }],
      },
    });
    for (const subject of [{ actorUri: actor }, { actorUri: actor, objectUri: actor + "/posts/1" }]) {
      expect(await checkCurrentActivityPubSubjectAdmission(deps, subject)).toBe("deny");
    }
  });
  it("honors current domain blocks and verified WebID rules without inferring aliases", async () => {
    const { store, config, deps, blocked } = await fixture();
    const webId = "https://pod.example/alice#me";
    await store.setModuleConfig("activitypub-subject-policy", {
      ...config, enabled: true, mode: "enforce", config: {
        ...config.config, rules: [{ id: "webid", action: "filter", webId }],
      },
    });
    expect(await checkCurrentActivityPubSubjectAdmission(deps, { actorUri: actor })).toBe("allow");
    expect(await checkCurrentActivityPubSubjectAdmission(deps, { actorUri: actor, actorWebId: webId })).toBe("deny");
    blocked.add("objects.example");
    expect(await checkCurrentActivityPubSubjectAdmission(deps, { actorUri: actor, objectUri: "https://objects.example/1" })).toBe("deny");
  });
  it("preserves dry-run policy and fails closed on unavailable authority or malformed subject", async () => {
    const { store, config, deps } = await fixture();
    await store.setModuleConfig("activitypub-subject-policy", {
      ...config, enabled: true, mode: "dry-run", config: {
        ...config.config, rules: [{ id: "actor", action: "reject", actorUri: actor }],
      },
    });
    expect(await checkCurrentActivityPubSubjectAdmission(deps, { actorUri: actor })).toBe("allow");
    expect(await checkCurrentActivityPubSubjectAdmission({ ...deps, store: { getModuleConfig: async () => null } }, { actorUri: actor })).toBe("unavailable");
    expect(await checkCurrentActivityPubSubjectAdmission({ ...deps, isDomainBlocked: async () => { throw Error("unavailable"); } }, { actorUri: actor })).toBe("unavailable");
    expect(await checkCurrentActivityPubSubjectAdmission(deps, { actorUri: "did:plc:alice" })).toBe("unavailable");
  });
});
