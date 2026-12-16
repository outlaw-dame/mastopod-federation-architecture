import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateOutboundWebhookBackpressure,
  normalizeAndDedupeOutboundTargets,
  OutboundWebhookValidationError,
  resolveOutboundWebhookBackpressureConfigFromEnv,
  resolveOutboxWebhookAdmission,
  validateApdmWebhookIdentity,
} from "../outbound-webhook.js";

const AUTHORITY = {
  schema: "ap.delivery-plan.v1",
  intentId: "apdm-phase6-test-intent",
};

const originalNodeEnv = process.env["NODE_ENV"];
const originalInteropHosts = process.env["APDM_INTEROP_PRIVATE_HOSTS"];

afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env["NODE_ENV"];
  else process.env["NODE_ENV"] = originalNodeEnv;
  if (originalInteropHosts === undefined) delete process.env["APDM_INTEROP_PRIVATE_HOSTS"];
  else process.env["APDM_INTEROP_PRIVATE_HOSTS"] = originalInteropHosts;
});

function target(input: Record<string, unknown>): Record<string, unknown> {
  return { ...input, apdmAuthority: AUTHORITY };
}

function webhookConfig(maxTargetsPerRequest = 100) {
  return {
    maxPending: 25_000,
    maxQueueDepth: 0,
    retryAfterSeconds: 5,
    maxTargetsPerRequest,
  };
}

function normalizedAuthority() {
  return normalizeAndDedupeOutboundTargets(
    [target({ inboxUrl: "https://one.example/inbox" })],
    webhookConfig(),
  );
}

function deliveryPlanMeta(intentId = AUTHORITY.intentId) {
  return {
    deliveryPlanSchema: "ap.delivery-plan.v1",
    deliveryPlanIntentId: intentId,
  };
}

describe("normalizeAndDedupeOutboundTargets", () => {
  it("dedupes repeated shared inbox targets and records Delivery Plan authority provenance", () => {
    const result = normalizeAndDedupeOutboundTargets(
      [
        target({
          inboxUrl: "https://mastodon.example/users/alice/inbox",
          sharedInboxUrl: "https://mastodon.example/inbox",
          targetDomain: "mastodon.example",
        }),
        target({
          inboxUrl: "https://mastodon.example/users/bob/inbox",
          sharedInboxUrl: "https://mastodon.example/inbox",
          targetDomain: "mastodon.example",
        }),
        target({
          inboxUrl: "http://10.0.0.5/inbox",
          targetDomain: "10.0.0.5",
        }),
      ],
      webhookConfig(),
    );

    expect(result.targets).toEqual([
      {
        inboxUrl: "https://mastodon.example/users/alice/inbox",
        sharedInboxUrl: "https://mastodon.example/inbox",
        deliveryUrl: "https://mastodon.example/inbox",
        targetDomain: "mastodon.example",
      },
    ]);
    expect(result.inputTargetCount).toBe(3);
    expect(result.duplicateTargetCount).toBe(1);
    expect(result.invalidTargetCount).toBe(1);
    expect(result.apdmAuthorityIntentId).toBe(AUTHORITY.intentId);
    expect(result.apdmAuthoritySource).toBe("delivery_plan");
  });

  it("preserves already-normalized durable intent targets without transport authority metadata", () => {
    delete process.env["APDM_INTEROP_PRIVATE_HOSTS"];
    process.env["NODE_ENV"] = "production";

    const result = normalizeAndDedupeOutboundTargets(
      [
        {
          inboxUrl: "https://remote.example/users/alice/inbox",
          deliveryUrl: "https://remote.example/users/alice/inbox",
          targetDomain: "remote.example",
        },
      ],
      { maxTargetsPerRequest: 100 },
    );

    expect(result.targets).toEqual([
      {
        inboxUrl: "https://remote.example/users/alice/inbox",
        deliveryUrl: "https://remote.example/users/alice/inbox",
        targetDomain: "remote.example",
      },
    ]);
    expect(result.apdmAuthorityIntentId).toBeUndefined();
    expect(result.apdmAuthoritySource).toBeUndefined();
  });

  it("does not let raw callers bypass authority by supplying normalized-looking target fields", () => {
    delete process.env["APDM_INTEROP_PRIVATE_HOSTS"];
    process.env["NODE_ENV"] = "production";

    expect(() =>
      normalizeAndDedupeOutboundTargets(
        [
          {
            inboxUrl: "https://one.example/inbox",
            deliveryUrl: "https://one.example/inbox",
            targetDomain: "one.example",
          },
        ],
        webhookConfig(),
      ),
    ).toThrowError(/ap\.delivery-plan\.v1 APDM authority marker/u);
  });

  it("rejects the retired legacy raw-routing target shape by default", () => {
    delete process.env["APDM_INTEROP_PRIVATE_HOSTS"];
    expect(() =>
      normalizeAndDedupeOutboundTargets(
        [{ inboxUrl: "https://one.example/inbox" }],
        webhookConfig(),
      ),
    ).toThrowError(/ap\.delivery-plan\.v1 APDM authority marker/u);
  });

  it("permits only explicitly allowlisted unmarked interop hosts in test/development", () => {
    process.env["NODE_ENV"] = "development";
    process.env["APDM_INTEROP_PRIVATE_HOSTS"] = "gotosocial,mastodon";

    const result = normalizeAndDedupeOutboundTargets(
      [{ inboxUrl: "https://gotosocial/users/interop/inbox" }],
      webhookConfig(),
    );
    expect(result.apdmAuthorityIntentId).toBe("apdm-interop-legacy-fixture");
    expect(result.apdmAuthoritySource).toBe("interop_legacy");
    expect(
      validateApdmWebhookIdentity({
        normalizedTargets: result,
        headerIntentId: undefined,
        meta: undefined,
      }),
    ).toBeUndefined();

    expect(() =>
      normalizeAndDedupeOutboundTargets(
        [{ inboxUrl: "https://attacker.example/inbox" }],
        webhookConfig(),
      ),
    ).toThrowError(OutboundWebhookValidationError);
  });

  it("applies the interop allowlist to the actual normalized delivery URL", () => {
    process.env["NODE_ENV"] = "development";
    process.env["APDM_INTEROP_PRIVATE_HOSTS"] = "gotosocial";

    expect(() =>
      normalizeAndDedupeOutboundTargets(
        [
          {
            inboxUrl: "https://attacker.example/inbox",
            sharedInboxUrl: "http://gotosocial/inbox",
          },
        ],
        webhookConfig(),
      ),
    ).toThrowError(OutboundWebhookValidationError);
  });

  it("keeps the interop allowlist fail-closed in production and unknown environments", () => {
    process.env["APDM_INTEROP_PRIVATE_HOSTS"] = "gotosocial";
    for (const environment of ["production", "staging", ""]) {
      process.env["NODE_ENV"] = environment;
      expect(() =>
        normalizeAndDedupeOutboundTargets(
          [{ inboxUrl: "https://gotosocial/users/interop/inbox" }],
          webhookConfig(),
        ),
      ).toThrowError(OutboundWebhookValidationError);
    }
  });

  it("rejects wrong schemas, blank intent IDs, and mixed Delivery Plan authority", () => {
    delete process.env["APDM_INTEROP_PRIVATE_HOSTS"];
    for (const apdmAuthority of [
      { schema: "ap.delivery-plan.v0", intentId: AUTHORITY.intentId },
      { schema: "ap.delivery-plan.v1", intentId: "" },
      { schema: "ap.delivery-plan.v1", intentId: " padded " },
      null,
    ]) {
      expect(() =>
        normalizeAndDedupeOutboundTargets(
          [{ inboxUrl: "https://one.example/inbox", apdmAuthority }],
          webhookConfig(),
        ),
      ).toThrowError(OutboundWebhookValidationError);
    }

    expect(() =>
      normalizeAndDedupeOutboundTargets(
        [
          target({ inboxUrl: "https://one.example/inbox" }),
          {
            inboxUrl: "https://two.example/inbox",
            apdmAuthority: { schema: "ap.delivery-plan.v1", intentId: "different-intent" },
          },
        ],
        webhookConfig(),
      ),
    ).toThrowError(/same APDM Delivery Plan authority/u);
  });

  it("rejects requests that exceed the configured maximum target count", () => {
    expect(() =>
      normalizeAndDedupeOutboundTargets(
        [
          target({ inboxUrl: "https://one.example/inbox" }),
          target({ inboxUrl: "https://two.example/inbox" }),
        ],
        webhookConfig(1),
      ),
    ).toThrowError(OutboundWebhookValidationError);
  });
});

describe("validateApdmWebhookIdentity", () => {
  it("returns the authoritative intent only when marker, header, schema, and metadata agree", () => {
    expect(
      validateApdmWebhookIdentity({
        normalizedTargets: normalizedAuthority(),
        headerIntentId: AUTHORITY.intentId,
        meta: deliveryPlanMeta(),
      }),
    ).toBe(AUTHORITY.intentId);
  });

  it("reserves sidecar-owned durable intent namespaces from Delivery Plan handoffs", () => {
    for (const reservedIntentId of [
      "apdm-observation:01TESTEVENT",
      "moderation-report:01TESTREPORT",
    ]) {
      const result = normalizeAndDedupeOutboundTargets(
        [
          {
            inboxUrl: "https://one.example/inbox",
            apdmAuthority: { schema: "ap.delivery-plan.v1", intentId: reservedIntentId },
          },
        ],
        webhookConfig(),
      );

      expect(() =>
        validateApdmWebhookIdentity({
          normalizedTargets: result,
          headerIntentId: reservedIntentId,
          meta: deliveryPlanMeta(reservedIntentId),
        }),
      ).toThrowError(/sidecar-reserved durable intent namespace/u);
    }
  });

  it("rejects missing and padded X-APDM-Intent-Id headers", () => {
    for (const headerIntentId of [undefined, "", ` ${AUTHORITY.intentId} `]) {
      expect(() =>
        validateApdmWebhookIdentity({
          normalizedTargets: normalizedAuthority(),
          headerIntentId,
          meta: deliveryPlanMeta(),
        }),
      ).toThrowError(OutboundWebhookValidationError);
    }
  });

  it("rejects missing or wrong Delivery Plan metadata schema", () => {
    for (const meta of [
      undefined,
      { deliveryPlanIntentId: AUTHORITY.intentId },
      { deliveryPlanSchema: "ap.delivery-plan.v0", deliveryPlanIntentId: AUTHORITY.intentId },
    ]) {
      expect(() =>
        validateApdmWebhookIdentity({
          normalizedTargets: normalizedAuthority(),
          headerIntentId: AUTHORITY.intentId,
          meta,
        }),
      ).toThrowError(OutboundWebhookValidationError);
    }
  });

  it("rejects marker/header/meta intent mismatches", () => {
    expect(() =>
      validateApdmWebhookIdentity({
        normalizedTargets: normalizedAuthority(),
        headerIntentId: "different-header-intent",
        meta: deliveryPlanMeta(),
      }),
    ).toThrowError(/must match/u);

    expect(() =>
      validateApdmWebhookIdentity({
        normalizedTargets: normalizedAuthority(),
        headerIntentId: AUTHORITY.intentId,
        meta: deliveryPlanMeta("different-meta-intent"),
      }),
    ).toThrowError(/must match/u);
  });

  it("does not treat the interop sentinel literal as an exception without interop provenance", () => {
    process.env["NODE_ENV"] = "production";
    process.env["APDM_INTEROP_PRIVATE_HOSTS"] = "gotosocial";
    const sentinel = "apdm-interop-legacy-fixture";
    const result = normalizeAndDedupeOutboundTargets(
      [
        {
          inboxUrl: "https://gotosocial/users/attacker/inbox",
          apdmAuthority: { schema: "ap.delivery-plan.v1", intentId: sentinel },
        },
      ],
      webhookConfig(),
    );

    expect(result.apdmAuthorityIntentId).toBe(sentinel);
    expect(result.apdmAuthoritySource).toBe("delivery_plan");
    expect(() =>
      validateApdmWebhookIdentity({
        normalizedTargets: result,
        headerIntentId: undefined,
        meta: undefined,
      }),
    ).toThrowError(OutboundWebhookValidationError);
  });
});

describe("evaluateOutboundWebhookBackpressure", () => {
  it("rejects when pending jobs exceed the configured threshold", () => {
    const result = evaluateOutboundWebhookBackpressure(
      { pendingCount: 200, streamLength: 50 },
      { maxPending: 200, maxQueueDepth: 500, retryAfterSeconds: 5, maxTargetsPerRequest: 100 },
    );
    expect(result).toEqual({ reject: true, reason: "pending", retryAfterSeconds: 5 });
  });

  it("rejects when queue depth exceeds the configured threshold", () => {
    const result = evaluateOutboundWebhookBackpressure(
      { pendingCount: 10, streamLength: 500 },
      { maxPending: 200, maxQueueDepth: 500, retryAfterSeconds: 7, maxTargetsPerRequest: 100 },
    );
    expect(result).toEqual({ reject: true, reason: "queue_depth", retryAfterSeconds: 7 });
  });

  it("does not reject on queue depth alone when there is no pending backlog", () => {
    const result = evaluateOutboundWebhookBackpressure(
      { pendingCount: 0, streamLength: 500 },
      { maxPending: 200, maxQueueDepth: 500, retryAfterSeconds: 7, maxTargetsPerRequest: 100 },
    );
    expect(result).toEqual({ reject: false });
  });

  it("does not reject on stream length when queue-depth gate is disabled", () => {
    const result = evaluateOutboundWebhookBackpressure(
      { pendingCount: 10, streamLength: 500_000 },
      { maxPending: 200, maxQueueDepth: 0, retryAfterSeconds: 7, maxTargetsPerRequest: 100 },
    );
    expect(result).toEqual({ reject: false });
  });
});

describe("resolveOutboundWebhookBackpressureConfigFromEnv", () => {
  it("defaults queue-depth gate to disabled to avoid stream-history false positives", () => {
    const previous = process.env["OUTBOUND_WEBHOOK_MAX_QUEUE_DEPTH"];
    delete process.env["OUTBOUND_WEBHOOK_MAX_QUEUE_DEPTH"];
    const config = resolveOutboundWebhookBackpressureConfigFromEnv();
    expect(config.maxQueueDepth).toBe(0);
    if (previous === undefined) delete process.env["OUTBOUND_WEBHOOK_MAX_QUEUE_DEPTH"];
    else process.env["OUTBOUND_WEBHOOK_MAX_QUEUE_DEPTH"] = previous;
  });

  it("allows explicit queue-depth thresholds via env when desired", () => {
    const previous = process.env["OUTBOUND_WEBHOOK_MAX_QUEUE_DEPTH"];
    process.env["OUTBOUND_WEBHOOK_MAX_QUEUE_DEPTH"] = "75000";
    const config = resolveOutboundWebhookBackpressureConfigFromEnv();
    expect(config.maxQueueDepth).toBe(75_000);
    if (previous === undefined) delete process.env["OUTBOUND_WEBHOOK_MAX_QUEUE_DEPTH"];
    else process.env["OUTBOUND_WEBHOOK_MAX_QUEUE_DEPTH"] = previous;
  });
});

describe("shared inbox only when it saves requests", () => {
  const bob = { inboxUrl: "https://inkwell.example/users/bob/inbox", sharedInboxUrl: "https://inkwell.example/inbox" };
  const carol = { inboxUrl: "https://inkwell.example/users/carol/inbox", sharedInboxUrl: "https://inkwell.example/inbox" };
  const dan = { inboxUrl: "https://mastodon.example/users/dan/inbox", sharedInboxUrl: "https://mastodon.example/inbox" };

  it("sends a one-to-one activity (a Follow) to the recipient's own inbox", () => {
    const result = normalizeAndDedupeOutboundTargets([bob], { maxTargetsPerRequest: 10, sharedInboxMinRecipients: 2 });
    expect(result.targets).toEqual([
      { inboxUrl: bob.inboxUrl, sharedInboxUrl: bob.sharedInboxUrl, deliveryUrl: bob.inboxUrl, targetDomain: "inkwell.example" },
    ]);
  });

  it("uses a shared inbox once two recipients share it, and own inboxes elsewhere", () => {
    const result = normalizeAndDedupeOutboundTargets([bob, carol, dan], { maxTargetsPerRequest: 10, sharedInboxMinRecipients: 2 });
    expect(result.targets.map((t) => t.deliveryUrl)).toEqual(["https://inkwell.example/inbox", dan.inboxUrl]);
    expect(result.duplicateTargetCount).toBe(1);
  });

  it("counts a recipient listed twice once", () => {
    const result = normalizeAndDedupeOutboundTargets([bob, { ...bob }], { maxTargetsPerRequest: 10, sharedInboxMinRecipients: 2 });
    expect(result.targets.map((t) => t.deliveryUrl)).toEqual([bob.inboxUrl]);
  });

  it("keeps a shared-inbox decision made upstream with the whole recipient set (Bob and Carol both still reached)", () => {
    // The webhook boundary sees Bob and Carol, picks the shared inbox, and keeps one target for it.
    const boundary = normalizeAndDedupeOutboundTargets([bob, carol], { maxTargetsPerRequest: 10, sharedInboxMinRecipients: 2 });
    expect(boundary.targets.map((t) => t.deliveryUrl)).toEqual(["https://inkwell.example/inbox"]);
    // The worker re-normalizes that durable snapshot, which now shows one recipient behind /inbox.
    const worker = normalizeAndDedupeOutboundTargets(boundary.targets, {
      maxTargetsPerRequest: 10,
      sharedInboxMinRecipients: 2,
      honorDecidedDeliveryUrl: true,
    });
    expect(worker.targets.map((t) => t.deliveryUrl)).toEqual(["https://inkwell.example/inbox"]);
  });

  it("keeps a personal-inbox decision too, and re-decides only targets without one", () => {
    const worker = normalizeAndDedupeOutboundTargets(
      [{ ...bob, deliveryUrl: bob.inboxUrl }, carol],
      { maxTargetsPerRequest: 10, sharedInboxMinRecipients: 2, honorDecidedDeliveryUrl: true },
    );
    expect(worker.targets.map((t) => t.deliveryUrl)).toEqual([bob.inboxUrl, "https://inkwell.example/inbox"]);
  });

  it("ignores a recorded deliveryUrl that names neither of the target's inboxes", () => {
    const worker = normalizeAndDedupeOutboundTargets(
      [{ ...bob, deliveryUrl: "https://elsewhere.example/inbox" }],
      { maxTargetsPerRequest: 10, sharedInboxMinRecipients: 2, honorDecidedDeliveryUrl: true },
    );
    expect(worker.targets).toEqual([
      { inboxUrl: bob.inboxUrl, sharedInboxUrl: bob.sharedInboxUrl, deliveryUrl: bob.inboxUrl, targetDomain: "inkwell.example" },
    ]);
  });

  it("never honours a raw target's deliveryUrl unless asked (raw ActivityPods targets)", () => {
    const result = normalizeAndDedupeOutboundTargets(
      [{ ...bob, deliveryUrl: bob.sharedInboxUrl }],
      { maxTargetsPerRequest: 10, sharedInboxMinRecipients: 2 },
    );
    expect(result.targets[0]?.deliveryUrl).toBe(bob.inboxUrl);
  });

  it("keeps the old behaviour at 1 (and by default for other callers)", () => {
    expect(normalizeAndDedupeOutboundTargets([bob], { maxTargetsPerRequest: 10, sharedInboxMinRecipients: 1 }).targets[0]?.deliveryUrl)
      .toBe(bob.sharedInboxUrl);
    expect(normalizeAndDedupeOutboundTargets([bob], { maxTargetsPerRequest: 10 }).targets[0]?.deliveryUrl).toBe(bob.sharedInboxUrl);
  });
});

describe("outbox webhook admission role", () => {
  it.each([
    [true, undefined, true],
    [false, undefined, false],
    [true, "true", true],
    [false, "true", true],
    [true, "false", false],
    [false, "false", false],
  ] as const)("worker=%s override=%s -> %s", (worker, explicit, expected) => {
    expect(resolveOutboxWebhookAdmission(worker, explicit)).toBe(expected);
  });
  it.each(["", "TRUE", " false", "1", "typo"])("rejects ambiguous override %s", (value) => {
    expect(() => resolveOutboxWebhookAdmission(true, value)).toThrow("ENABLE_OUTBOX_WEBHOOK_ADMISSION");
  });
});
