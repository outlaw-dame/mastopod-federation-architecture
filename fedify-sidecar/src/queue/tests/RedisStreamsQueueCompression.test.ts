vi.mock("../../utils/logger.js", () => {
  const noop = () => {};
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { RedisStreamPayloadCodec } from "../redis-stream-payload-codec.js";

type FakeRedisClient = {
  connect: ReturnType<typeof vi.fn>;
  quit: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  xGroupCreate: ReturnType<typeof vi.fn>;
  xInfoGroups: ReturnType<typeof vi.fn>;
  xAutoClaim: ReturnType<typeof vi.fn>;
  xReadGroup: ReturnType<typeof vi.fn>;
  xAdd: ReturnType<typeof vi.fn>;
  eval: ReturnType<typeof vi.fn>;
};

const fakeClients: FakeRedisClient[] = [];

vi.mock("redis", () => ({
  createClient: vi.fn(() => {
    const client = fakeClients.shift();
    if (!client) throw new Error("No fake Redis client available for test");
    return client;
  }),
}));

import {
  RedisStreamsQueue,
  type OutboundJob,
  type OutboxIntent,
} from "../sidecar-redis-queue-core.js";

/** Redis eval double: admission appends return one ID per record. */
function fakeEval(): ReturnType<typeof vi.fn> {
  return vi.fn(async (script: string, options: { keys: string[]; arguments: string[] }) => {
    if (script.includes("ids[i] = redis.call('XADD'")) {
      return Array.from({ length: Number(options.arguments[1]) }, (_, index) => `${index + 1}-0`);
    }
    if (script.includes("'XINFO', 'GROUPS'")) return [0, ""];
    return 1;
  });
}

function makeClient(overrides: Partial<FakeRedisClient> = {}): FakeRedisClient {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    quit: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    xGroupCreate: vi.fn().mockResolvedValue("OK"),
    xInfoGroups: vi.fn().mockResolvedValue([{ name: "sidecar-workers" }]),
    xAutoClaim: vi.fn().mockResolvedValue({ messages: [] }),
    xReadGroup: vi.fn().mockResolvedValue([]),
    xAdd: vi.fn().mockResolvedValue("1-0"),
    eval: fakeEval(),
    ...overrides,
  };
}

/** Field map written by the admission script for the first append to a stream. */
function appendedFields(client: FakeRedisClient, streamKey: string): Record<string, string> {
  const call = client.eval.mock.calls.find(([script, options]) =>
    String(script).includes("ids[i] = redis.call('XADD'") &&
    (options as { keys: string[] }).keys[0] === streamKey);
  if (!call) throw new Error(`No admission append for ${streamKey}`);
  const args = (call[1] as { arguments: string[] }).arguments;
  const fieldCount = Number(args[2]);
  const fields: Record<string, string> = {};
  for (let index = 0; index < fieldCount; index += 1) {
    fields[args[3 + index * 2] as string] = args[4 + index * 2] as string;
  }
  return fields;
}

function installClients(overrides: {
  admin?: Partial<FakeRedisClient>;
  outbound?: Partial<FakeRedisClient>;
  outboxIntent?: Partial<FakeRedisClient>;
} = {}): {
  admin: FakeRedisClient;
  outbound: FakeRedisClient;
  outboxIntent: FakeRedisClient;
} {
  const admin = makeClient(overrides.admin);
  const inbound = makeClient();
  const outbound = makeClient(overrides.outbound);
  const outboxIntent = makeClient(overrides.outboxIntent);
  const origin = makeClient();
  fakeClients.push(admin, inbound, outbound, outboxIntent, origin);
  return { admin, outbound, outboxIntent };
}

const activity = JSON.stringify({
  id: "https://local.example/activities/1",
  type: "Create",
  actor: "https://local.example/users/alice",
  object: { type: "Note", content: "activitypub ".repeat(3000) },
});

const targets = Array.from({ length: 128 }, (_, index) => ({
  inboxUrl: `https://remote-${index % 8}.example/users/user-${index}/inbox`,
  deliveryUrl: `https://remote-${index % 8}.example/inbox`,
  sharedInboxUrl: `https://remote-${index % 8}.example/inbox`,
  targetDomain: `remote-${index % 8}.example`,
}));

function makeIntent(): OutboxIntent {
  return {
    intentId: "intent-1",
    activityId: "https://local.example/activities/1",
    actorUri: "https://local.example/users/alice",
    activity,
    targets,
    createdAt: 1,
    attempt: 0,
    maxAttempts: 8,
    notBeforeMs: 0,
  };
}

function makeJob(index: number): OutboundJob {
  return {
    jobId: `job-${index}`,
    activityId: "https://local.example/activities/1",
    actorUri: "https://local.example/users/alice",
    activity,
    targetInbox: `https://remote-${index}.example/inbox`,
    targetDomain: `remote-${index}.example`,
    attempt: 0,
    maxAttempts: 10,
    notBeforeMs: 0,
  };
}

function outboundFields(jobId: string, encodedActivity: string): Record<string, string> {
  return {
    jobId,
    activityId: "https://local.example/activities/1",
    actorUri: "https://local.example/users/alice",
    activity: encodedActivity,
    targetInbox: "https://remote.example/inbox",
    targetDomain: "remote.example",
    attempt: "0",
    maxAttempts: "10",
    notBeforeMs: "0",
    deferCount: "0",
    lastError: "",
    meta: "",
  };
}

describe("RedisStreamsQueue compression boundary", () => {
  beforeEach(() => {
    fakeClients.length = 0;
  });

  it("keeps ready Stream writes plaintext by default", async () => {
    const { admin } = installClients();
    const queue = new RedisStreamsQueue();
    await queue.connect();

    await queue.enqueueOutboxIntent(makeIntent());

    const fields = appendedFields(admin, "ap:queue:outbox-intent:v1");
    expect(fields["activity"]).toBe(activity);
    expect(fields["targets"]).toBe(JSON.stringify(targets));
    await queue.disconnect();
  });

  it("compresses large Activity and target fields only when explicitly enabled", async () => {
    const { admin } = installClients();
    const queue = new RedisStreamsQueue({
      payloadCompression: { writeEnabled: true, minBytes: 1 },
    });
    await queue.connect();

    await queue.enqueueOutboxIntent(makeIntent());

    const fields = appendedFields(admin, "ap:queue:outbox-intent:v1");
    expect(fields["activity"]).toMatch(/^apq1:br:/u);
    expect(fields["targets"]).toMatch(/^apq1:br:/u);
    await queue.disconnect();
  });

  it("decodes compressed outbox-intent fields back into the unchanged in-memory contract", async () => {
    const encoder = new RedisStreamPayloadCodec({ writeEnabled: true, minBytes: 1 });
    const compressedActivity = encoder.encode(activity).value;
    const compressedTargets = encoder.encode(JSON.stringify(targets)).value;
    const { outboxIntent } = installClients({
      outboxIntent: {
        xAutoClaim: vi.fn().mockResolvedValue({
          messages: [["1-0", {
            intentId: "intent-1",
            activityId: "https://local.example/activities/1",
            actorUri: "https://local.example/users/alice",
            activity: compressedActivity,
            targets: compressedTargets,
            createdAt: "1",
            attempt: "0",
            maxAttempts: "8",
            notBeforeMs: "0",
            lastError: "",
            meta: "",
            bridgeHints: "",
          }]],
        }),
      },
    });
    const queue = new RedisStreamsQueue();
    await queue.connect();

    const iterator = queue.consumeOutboxIntents()[Symbol.asyncIterator]();
    const result = await iterator.next();

    expect(result.value?.intent.activity).toBe(activity);
    expect(result.value?.intent.targets).toEqual(targets);
    expect(outboxIntent.xAutoClaim).toHaveBeenCalled();
    await queue.disconnect();
  });

  it("decodes compressed outbound jobs for workers that never see the storage envelope", async () => {
    const encoder = new RedisStreamPayloadCodec({ writeEnabled: true, minBytes: 1 });
    const compressedActivity = encoder.encode(activity).value;
    installClients({
      outbound: {
        xAutoClaim: vi.fn().mockResolvedValue({
          messages: [["1-0", outboundFields("job-1", compressedActivity)]],
        }),
      },
    });
    const queue = new RedisStreamsQueue();
    await queue.connect();

    const iterator = queue.consumeOutbound()[Symbol.asyncIterator]();
    const result = await iterator.next();

    expect(result.value?.job.activity).toBe(activity);
    await queue.disconnect();
  });

  it("does not let one corrupt compressed outbound message block later valid work", async () => {
    const encoder = new RedisStreamPayloadCodec({ writeEnabled: true, minBytes: 1 });
    const compressedActivity = encoder.encode(activity).value;
    const corruptActivity = `apq1:br:${"0".repeat(64)}:bm90LWJyb3RsaQ`;
    installClients({
      outbound: {
        xAutoClaim: vi.fn().mockResolvedValueOnce({
          messages: [
            ["1-0", outboundFields("job-corrupt", corruptActivity)],
            ["2-0", outboundFields("job-valid", compressedActivity)],
          ],
        }).mockResolvedValue({ messages: [] }),
      },
    });
    const queue = new RedisStreamsQueue();
    await queue.connect();

    const iterator = queue.consumeOutbound()[Symbol.asyncIterator]();
    const result = await iterator.next();

    expect(result.value?.messageId).toBe("2-0");
    expect(result.value?.job.jobId).toBe("job-valid");
    expect(result.value?.job.activity).toBe(activity);
    await queue.disconnect();
  });

  it("does not let one corrupt compressed outbox intent block later valid work", async () => {
    const encoder = new RedisStreamPayloadCodec({ writeEnabled: true, minBytes: 1 });
    const compressedActivity = encoder.encode(activity).value;
    const compressedTargets = encoder.encode(JSON.stringify(targets)).value;
    const corruptActivity = `apq1:br:${"0".repeat(64)}:bm90LWJyb3RsaQ`;
    const fields = (intentId: string, encodedActivity: string): Record<string, string> => ({
      intentId,
      activityId: "https://local.example/activities/1",
      actorUri: "https://local.example/users/alice",
      activity: encodedActivity,
      targets: compressedTargets,
      createdAt: "1",
      attempt: "0",
      maxAttempts: "8",
      notBeforeMs: "0",
      lastError: "",
      meta: "",
      bridgeHints: "",
    });
    installClients({
      outboxIntent: {
        xAutoClaim: vi.fn().mockResolvedValueOnce({
          messages: [
            ["1-0", fields("intent-corrupt", corruptActivity)],
            ["2-0", fields("intent-valid", compressedActivity)],
          ],
        }).mockResolvedValue({ messages: [] }),
      },
    });
    const queue = new RedisStreamsQueue();
    await queue.connect();

    const iterator = queue.consumeOutboxIntents()[Symbol.asyncIterator]();
    const result = await iterator.next();

    expect(result.value?.messageId).toBe("2-0");
    expect(result.value?.intent.intentId).toBe("intent-valid");
    expect(result.value?.intent.activity).toBe(activity);
    await queue.disconnect();
  });

  it("uses one identical encoded Activity representation across atomic fanout arguments", async () => {
    const { admin } = installClients();
    const queue = new RedisStreamsQueue({
      payloadCompression: { writeEnabled: true, minBytes: 1 },
    });
    await queue.connect();
    admin.eval.mockClear();
    admin.eval.mockResolvedValue(["1", "2"]);

    await queue.enqueueOutboundBatchForIntent("intent-1", [makeJob(1), makeJob(2)]);

    const options = admin.eval.mock.calls[0]?.[1] as { arguments: string[] };
    const args = options.arguments;
    const firstActivity = args[6];
    const secondActivity = args[18];
    expect(firstActivity).toMatch(/^apq1:br:/u);
    expect(secondActivity).toBe(firstActivity);
    await queue.disconnect();
  });
});
