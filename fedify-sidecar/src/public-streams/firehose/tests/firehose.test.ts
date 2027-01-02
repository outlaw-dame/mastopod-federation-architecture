import { AclOperationTypes, AclPermissionTypes, AclResourceTypes, ResourcePatternTypes } from "kafkajs";
import { describe, expect, it } from "vitest";
import { publicFirehoseConfigFromEnv, publicTopicName, streamOfPublicTopic } from "../config.js";
import { groupPrefix, newUsername, subscriberAcls } from "../PublicFirehoseAccess.js";
import { publicMessage } from "../PublicFirehoseMirror.js";

const env = {
  PUBLIC_FIREHOSE_BROKERS: "redpanda-public.railway.internal:9092",
  PUBLIC_FIREHOSE_ADMIN_URL: "http://redpanda-public.railway.internal:9644/",
  PUBLIC_FIREHOSE_SUPERUSER: "papel-writer",
  PUBLIC_FIREHOSE_SUPERUSER_PASSWORD: "x",
  PUBLIC_FIREHOSE_PUBLIC_ADDRESS: "a.proxy.example:12345",
  PUBLIC_FIREHOSE_CA_PEM: "-----BEGIN CERTIFICATE-----\\nabc\\n-----END CERTIFICATE-----",
};

describe("direct firehose settings", () => {
  it("stays off until the broker is named, and refuses half a setup", () => {
    expect(publicFirehoseConfigFromEnv({})).toBeNull();
    expect(publicFirehoseConfigFromEnv({ ...env, PUBLIC_FIREHOSE: "false" })).toBeNull();
    expect(() => publicFirehoseConfigFromEnv({ PUBLIC_FIREHOSE_BROKERS: "b:9092" })).toThrow(/PUBLIC_FIREHOSE_ADMIN_URL/);
    expect(() => publicFirehoseConfigFromEnv({ ...env, PUBLIC_FIREHOSE_PUBLIC_ADDRESS: "https://x" })).toThrow(/host:port/);
    const config = publicFirehoseConfigFromEnv(env)!;
    expect(config.adminUrl).toBe("http://redpanda-public.railway.internal:9644");
    expect(config.caPem).toContain("\nabc\n");
    expect(config.retentionMs).toBe(72 * 3_600_000);
    expect(config.retentionBytes).toBe(1_024 * 1_048_576);
    expect(publicFirehoseConfigFromEnv({ ...env, PUBLIC_FIREHOSE_RETENTION_HOURS: "500" })!.retentionMs).toBe(72 * 3_600_000);
  });

  it("names public topics and maps them back", () => {
    expect(publicTopicName("ap.firehose")).toBe("public.ap.firehose.v1");
    expect(streamOfPublicTopic("public.at.commit.v1")).toBe("at.commit");
    expect(streamOfPublicTopic("ap.firehose.v1")).toBeNull();
    expect(streamOfPublicTopic("public.ap.delivery.v1")).toBeNull();
  });
});

describe("subscriber accounts", () => {
  it("grants only reading its topics and its own group prefix", () => {
    const user = newUsername();
    expect(user).toMatch(/^fh-[0-9a-f]{18}$/);
    const acls = subscriberAcls(user, ["ap.firehose", "ap.tombstones"]);
    expect(acls.every((a) => a.permissionType === AclPermissionTypes.ALLOW && a.principal === `User:${user}`)).toBe(true);
    expect(new Set(acls.map((a) => a.operation))).toEqual(new Set([AclOperationTypes.READ, AclOperationTypes.DESCRIBE]));
    const topics = acls.filter((a) => a.resourceType === AclResourceTypes.TOPIC);
    expect(topics.every((a) => a.resourcePatternType === ResourcePatternTypes.LITERAL)).toBe(true);
    expect([...new Set(topics.map((a) => a.resourceName))].sort()).toEqual(["public.ap.firehose.v1", "public.ap.tombstones.v1"]);
    const groups = acls.filter((a) => a.resourceType === AclResourceTypes.GROUP);
    expect(groups.every((a) => a.resourceName === groupPrefix(user) && a.resourcePatternType === ResourcePatternTypes.PREFIXED)).toBe(true);
    expect(acls.some((a) => a.resourceType === AclResourceTypes.CLUSTER)).toBe(false);
  });

  it("writes the same envelope the SSE streams send", () => {
    const out = publicMessage("canonical", { eventId: "e1", occurredAtMs: 0, schema: "canonical.intent.v1", payload: { a: 1 } });
    expect(out.key).toBe("e1");
    expect(JSON.parse(out.value)).toEqual({ stream: "canonical", eventId: "e1", occurredAt: "1970-01-01T00:00:00.000Z", schema: "canonical.intent.v1", payload: { a: 1 } });
  });
});
