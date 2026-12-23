/**
 * Against the real public broker image (deploy/railway/redpanda-public), started
 * by the Public firehose broker workflow: proves each account reads only its
 * own public topics, can write nothing, and stops working once removed.
 */
import { readFileSync } from "node:fs";
import { Kafka, logLevel } from "kafkajs";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PublicFirehoseAccess } from "../PublicFirehoseAccess.js";
import { publicBrokerClient, publicMessage } from "../PublicFirehoseMirror.js";
import type { PublicFirehoseConfig } from "../config.js";

const run = process.env["PUBLIC_FIREHOSE_BROKER_TEST"] === "1";

describe.skipIf(!run)("public broker accounts", () => {
  let config: PublicFirehoseConfig;
  let redis: Redis;
  let access: PublicFirehoseAccess;
  let caPem: string;

  beforeAll(async () => {
    caPem = readFileSync(process.env["PUBLIC_FIREHOSE_TEST_CA_FILE"]!, "utf8");
    config = {
      brokers: ["127.0.0.1:9092"],
      adminUrl: "http://127.0.0.1:9644",
      superuser: process.env["PUBLIC_FIREHOSE_SUPERUSER"]!,
      superuserPassword: process.env["PUBLIC_FIREHOSE_SUPERUSER_PASSWORD"]!,
      publicAddress: "localhost:9093",
      caPem,
      retentionMs: 3_600_000,
      retentionBytes: 64 * 1_048_576,
      mirrorGroupId: "test-mirror",
    };
    redis = new Redis(process.env["REDIS_URL"] || "redis://127.0.0.1:6379");
    access = new PublicFirehoseAccess(config, publicBrokerClient(config, "test-access"), redis, fetch, `pubfirehose-test:${Date.now()}`);
    const admin = publicBrokerClient(config, "test-admin").admin();
    await admin.connect();
    await admin.createTopics({ topics: ["public.ap.firehose.v1", "public.at.commit.v1"].map((topic) => ({ topic, numPartitions: 1 })), waitForLeaders: true });
    await admin.disconnect();
    const producer = publicBrokerClient(config, "test-writer").producer();
    await producer.connect();
    for (const [topic, stream] of [["public.ap.firehose.v1", "ap.firehose"], ["public.at.commit.v1", "at.commit"]] as const) {
      await producer.send({ topic, messages: [publicMessage(stream, { eventId: `${stream}-1`, occurredAtMs: Date.now(), schema: "test", payload: { stream } })] });
    }
    await producer.disconnect();
  }, 60_000);

  afterAll(() => redis?.disconnect());

  function asSubscriber(username: string, password: string, ssl = true): Kafka {
    return new Kafka({
      clientId: `sub-${username}`,
      brokers: ["localhost:9093"],
      ssl: ssl ? { ca: [caPem], servername: "localhost" } : false,
      sasl: { mechanism: "scram-sha-512", username, password },
      logLevel: logLevel.NOTHING,
      retry: { retries: 0 },
      connectionTimeout: 5_000,
    });
  }

  async function readOne(kafka: Kafka, topic: string, groupId: string): Promise<string> {
    const consumer = kafka.consumer({ groupId, retry: { retries: 0 } });
    await consumer.connect();
    try {
      await consumer.subscribe({ topic, fromBeginning: true });
      return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no message")), 20_000);
        consumer.on(consumer.events.CRASH, (event) => { clearTimeout(timer); reject(event.payload.error); });
        void consumer.run({ eachMessage: async ({ message }) => { clearTimeout(timer); resolve(message.value!.toString()); } }).catch(reject);
      });
    } finally {
      await consumer.disconnect().catch(() => undefined);
    }
  }

  it("reads its own stream over TLS, and nothing else", async () => {
    const made = await access.create({ kind: "server", label: "AP server", streams: ["ap.firehose"] });
    const { username, password } = made.connection;
    expect(made.connection.topics).toEqual(["public.ap.firehose.v1"]);
    const kafka = asSubscriber(username, password);

    expect(JSON.parse(await readOne(kafka, "public.ap.firehose.v1", `${username}.main`)).eventId).toBe("ap.firehose-1");
    await expect(readOne(kafka, "public.at.commit.v1", `${username}.other`)).rejects.toThrow();
    await expect(readOne(kafka, "public.ap.firehose.v1", "someone-elses-group")).rejects.toThrow();

    const producer = kafka.producer({ retry: { retries: 0 } });
    await producer.connect();
    await expect(producer.send({ topic: "public.ap.firehose.v1", messages: [{ value: "spoof" }] })).rejects.toThrow();
    await producer.disconnect();

    const admin = kafka.admin({ retry: { retries: 0 } });
    await admin.connect();
    await expect(admin.createTopics({ topics: [{ topic: "public.made-up.v1" }] })).rejects.toThrow();
    await admin.disconnect();

    expect(await access.remove(username)).toBe(true);
    const gone = asSubscriber(username, password);
    await expect(readOne(gone, "public.ap.firehose.v1", `${username}.again`)).rejects.toThrow();
  }, 120_000);

  it("refuses wrong passwords and connections without SASL or TLS", async () => {
    const made = await access.create({ kind: "server", label: "Checker", streams: ["at.commit"] });
    await expect(readOne(asSubscriber(made.connection.username, "wrong-password"), "public.at.commit.v1", `${made.connection.username}.x`)).rejects.toThrow();
    await expect(readOne(asSubscriber(made.connection.username, made.connection.password, false), "public.at.commit.v1", `${made.connection.username}.y`)).rejects.toThrow();
    const anonymous = new Kafka({ clientId: "anon", brokers: ["127.0.0.1:9092"], logLevel: logLevel.NOTHING, retry: { retries: 0 }, connectionTimeout: 5_000 });
    await expect(readOne(anonymous, "public.at.commit.v1", "anon")).rejects.toThrow();
    await access.remove(made.connection.username);
  }, 120_000);

  it("lets a Pod remove only its own app account", async () => {
    const made = await access.create({ kind: "app", label: "App", streams: ["ap.firehose"], approvedBy: "https://pod.example/alice", appId: "https://app.example" });
    expect(await access.remove(made.connection.username, { approvedBy: "https://pod.example/mallory" })).toBe(false);
    expect(await access.remove(made.connection.username, { approvedBy: "https://pod.example/alice", appId: "https://app.example" })).toBe(true);
  }, 60_000);
});
