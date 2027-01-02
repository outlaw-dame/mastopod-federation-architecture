import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildConfigEntries,
  buildTopicDefinitions,
} from "../redpanda-topic-governance.js";

describe("optional Redpanda topic governance", () => {
  it("does not require disabled Jetstream and notification quarantine topics", () => {
    const topics = buildTopicDefinitions("production");
    const names = topics.map(topic => topic.topic);
    expect(names).toContain("canonical.v1");
    expect(names).not.toContain("at.jetstream.unverified.v1");
    expect(names).not.toContain("canonical.notifications.dlq.v1");
  });
  it("requires the unverified Jetstream topic only when ingress is enabled", () => {
    const topics = buildTopicDefinitions("production", {
      enableUnverifiedJetstream: true,
    });
    const jetstream = topics.find(topic => topic.topic === "at.jetstream.unverified.v1");
    expect(jetstream).toMatchObject({
      partitions:3,replicationFactor:3,
      cleanupPolicy:"delete",retentionMs:24*60*60*1000
    });
    expect(topics.some(topic => topic.topic === "canonical.notifications.dlq.v1"))
      .toBe(false);
  });
  it("requires the private notification DLQ only when enabled", () => {
    const topics = buildTopicDefinitions("production", {
      enableNotificationDlq:true,
    });
    const dlq = topics.find(topic => topic.topic === "canonical.notifications.dlq.v1");
    expect(dlq).toMatchObject({
      partitions:3,replicationFactor:3,
      cleanupPolicy:"delete",retentionMs:7*24*60*60*1000
    });
    expect(topics.some(topic => topic.topic === "at.jetstream.unverified.v1"))
      .toBe(false);
  });
  it("keeps both optional topics disabled on developer profiles unless opted in", () => {
    const base = buildTopicDefinitions("development");
    expect(base.some(topic=>topic.topic==="at.jetstream.unverified.v1")).toBe(false);
    const enabled = buildTopicDefinitions("development", {
      enableUnverifiedJetstream:true,enableNotificationDlq:true
    });
    expect(enabled.filter(topic=>["at.jetstream.unverified.v1","canonical.notifications.dlq.v1"].includes(topic.topic)))
      .toHaveLength(2);
    expect(enabled.find(topic=>topic.topic==="at.jetstream.unverified.v1")?.replicationFactor)
      .toBe(1);
  });
});

describe("raw relay topic size cap", () => {
  const rawTopic = (options = { enableVerifiedExternalFirehose: true }) =>
    buildTopicDefinitions("staging", options).find(topic => topic.topic === "at.firehose.raw.v1")!;
  afterEach(() => vi.unstubAllEnvs());

  it("caps the raw topic and the events made from it, and keeps the time limits", () => {
    vi.stubEnv("AT_EXTERNAL_FIREHOSE_RAW_RETENTION_BYTES", "536870912");
    expect(buildConfigEntries(rawTopic(), "staging")).toEqual(expect.arrayContaining([
      { name: "retention.bytes", value: "536870912" },
      { name: "retention.ms", value: String(3 * 24 * 60 * 60 * 1000) },
    ]));
    const capped = buildTopicDefinitions("staging", { enableVerifiedExternalFirehose: true })
      .filter(topic => topic.retentionBytes !== undefined);
    expect(capped.map(({ topic, retentionBytes, retentionMs }) => ({ topic, retentionBytes, retentionMs }))).toEqual([
      { topic: "at.ingress.v1", retentionBytes: 536870912, retentionMs: 7 * 24 * 60 * 60 * 1000 },
      { topic: "at.firehose.raw.v1", retentionBytes: 536870912, retentionMs: 3 * 24 * 60 * 60 * 1000 },
      { topic: "at.verify-failed.v1", retentionBytes: 536870912, retentionMs: 30 * 24 * 60 * 60 * 1000 },
    ]);
  });
  it.each([undefined, "", " "])("sets no size cap when unset (%j)", (value) => {
    vi.stubEnv("AT_EXTERNAL_FIREHOSE_RAW_RETENTION_BYTES", value);
    expect(buildConfigEntries(rawTopic(), "staging").map(entry => entry.name)).not.toContain("retention.bytes");
  });
  it.each(["-1", "0", "512MB", "1e9", "67108863", "99999999999999999999"])("refuses %j", (value) => {
    vi.stubEnv("AT_EXTERNAL_FIREHOSE_RAW_RETENTION_BYTES", value);
    expect(() => rawTopic()).toThrow(/AT_EXTERNAL_FIREHOSE_RAW_RETENTION_BYTES/);
  });
  it("ignores the setting while the relay is off", () => {
    vi.stubEnv("AT_EXTERNAL_FIREHOSE_RAW_RETENTION_BYTES", "bad");
    expect(rawTopic({ enableVerifiedExternalFirehose: false }).retentionBytes).toBeUndefined();
  });
});

describe("fediverse topic size cap", () => {
  const capped = () => buildTopicDefinitions("staging").filter(topic => topic.retentionBytes !== undefined);
  afterEach(() => vi.unstubAllEnvs());

  it("caps the topics that carry other servers' posts, and keeps their time limits", () => {
    vi.stubEnv("AP_REMOTE_RETENTION_BYTES", "134217728");
    expect(capped().map(({ topic, retentionBytes, retentionMs }) => ({ topic, retentionBytes, retentionMs }))).toEqual([
      { topic: "ap.stream2.remote-public.v1", retentionBytes: 134217728, retentionMs: 7 * 24 * 60 * 60 * 1000 },
      { topic: "ap.firehose.v1", retentionBytes: 134217728, retentionMs: 30 * 24 * 60 * 60 * 1000 },
    ]);
  });
  it.each([undefined, "", " "])("sets no size cap when unset (%j)", (value) => {
    vi.stubEnv("AP_REMOTE_RETENTION_BYTES", value);
    expect(capped()).toEqual([]);
  });
  it.each(["-1", "128MB", "67108863"])("refuses %j", (value) => {
    vi.stubEnv("AP_REMOTE_RETENTION_BYTES", value);
    expect(capped).toThrow(/AP_REMOTE_RETENTION_BYTES/);
  });
});
