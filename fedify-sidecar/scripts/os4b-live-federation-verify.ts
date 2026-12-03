import { readFile } from 'node:fs/promises';
import { Client } from '@opensearch-project/opensearch';
import { createClient } from 'redis';
import { Kafka, logLevel } from 'kafkajs';
import { ensureRedpandaCompressionCodec } from '../src/streams/kafka-compression.js';

const opensearchUrl = process.env.OPENSEARCH_URL ?? 'http://127.0.0.1:19200';
const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:16379';
const brokers = (process.env.REDPANDA_BROKERS ?? '127.0.0.1:19092').split(',');
const marker = process.env.OS4B_FEDERATION_MARKER;
const expected = Number(process.env.OS4B_FEDERATION_COUNT ?? 240);
const timeoutMs = Number(process.env.OS4B_FEDERATION_TIMEOUT_MS ?? 120000);
const sidecarLogPath = process.env.OS4B_SIDECAR_LOG_PATH ?? '../artifacts/os4b-live/sidecar.log';
if (!marker) throw new Error('OS4B_FEDERATION_MARKER is required');
const warmupMarker = `${marker}-valid-warmup`;
const invalidMarker = `${marker}-invalid-signature`;

const os = new Client({ node: opensearchUrl });
const redis = createClient({ url: redisUrl });
await redis.connect();
ensureRedpandaCompressionCodec();
const kafka = new Kafka({ clientId: `os4b-live-verify-${Date.now()}`, brokers, logLevel: logLevel.NOTHING });
const consumer = kafka.consumer({ groupId: `os4b-live-verify-${Date.now()}` });
await consumer.connect();
await consumer.subscribe({ topic: 'ap.stream2.remote-public.v1', fromBeginning: true });
let stream2Matched = 0;
let stream2Warmup = 0;
let stream2Invalid = 0;
const observed = new Set<string>();
await consumer.run({ eachMessage: async ({ message }) => {
  const raw = message.value?.toString() ?? '';
  if (raw.includes(invalidMarker)) {
    stream2Invalid++;
    return;
  }
  if (raw.includes(warmupMarker)) {
    stream2Warmup++;
    return;
  }
  if (!raw.includes(marker)) return;
  try {
    const event = JSON.parse(raw);
    const id = event?.activity?.id;
    if (typeof id === 'string' && !observed.has(id)) {
      observed.add(id);
      stream2Matched++;
    }
  } catch {}
} });

const firehoseConsumer = kafka.consumer({ groupId: `os4b-live-firehose-verify-${Date.now()}` });
await firehoseConsumer.connect();
await firehoseConsumer.subscribe({ topic: 'ap.firehose.v1', fromBeginning: true });
const firehoseIds = new Set<string>();
let firehoseMatched = 0;
let firehoseWarmup = 0;
let firehoseInvalid = 0;
await firehoseConsumer.run({ eachMessage: async ({ message }) => {
  const raw = message.value?.toString() ?? '';
  if (raw.includes(invalidMarker)) {
    firehoseInvalid++;
    return;
  }
  if (raw.includes(warmupMarker)) {
    firehoseWarmup++;
    return;
  }
  if (!raw.includes(marker)) return;
  try {
    const event = JSON.parse(raw);
    const id = event?.activity?.id;
    if (typeof id === 'string' && !firehoseIds.has(id)) {
      firehoseIds.add(id);
      firehoseMatched++;
    }
  } catch {}
} });

async function searchCount(text: string, excludeText?: string): Promise<number> {
  await os.indices.refresh({ index: 'public-content-v1' }).catch(() => undefined);
  const query = excludeText
    ? {
        bool: {
          must: [{ match_phrase: { text } }],
          must_not: [{ match_phrase: { text: excludeText } }],
        },
      }
    : { match_phrase: { text } };
  const response: any = await os.search({
    index: 'public-content-v1',
    body: { size: 0, query },
  }).catch(() => null);
  return Number(response?.body?.hits?.total?.value ?? 0);
}

function countMarkers(rows: any[]) {
  let valid = 0;
  let warmup = 0;
  let invalid = 0;
  for (const row of rows) {
    const raw = JSON.stringify(row?.message ?? {});
    if (raw.includes(invalidMarker)) invalid++;
    else if (raw.includes(warmupMarker)) warmup++;
    else if (raw.includes(marker)) valid++;
  }
  return { valid, warmup, invalid };
}

/** XINFO STREAM entries-added: every entry ever admitted, including deleted ones. */
async function entriesAdded(streamKey: string): Promise<number> {
  const reply = await redis.sendCommand(['XINFO', 'STREAM', streamKey]).catch(() => null) as unknown;
  if (Array.isArray(reply)) {
    for (let index = 0; index + 1 < reply.length; index += 2) {
      if (String(reply[index]) === 'entries-added') return Number(reply[index + 1]);
    }
  } else if (reply instanceof Map) {
    return Number(reply.get('entries-added') ?? 0);
  }
  return 0;
}

// The inbound stream is a work queue: entries are deleted once acknowledged
// (delete-on-ack), so processed activities are no longer in XRANGE. Admission
// is proven by the stream's entries-added counter (the fixture's only inbound
// traffic is the marked run plus one warmup), completion by an empty PEL and
// no remaining entries, and per-marker routing by the downstream Stream2,
// firehose and search counts below. Rejections are checked in the inbound DLQ.
async function inboundEvidence() {
  const remaining = await redis.xRange('ap:queue:inbound:v1', '-', '+').catch(() => [] as any[]);
  const deadLetters = await redis.xRange('ap:queue:dlq:inbound:v1', '-', '+').catch(() => [] as any[]);
  const left = countMarkers(remaining as any[]);
  const dead = countMarkers(deadLetters as any[]);
  return {
    admitted: await entriesAdded('ap:queue:inbound:v1'),
    remaining: remaining.length,
    invalid: left.invalid + dead.invalid,
    deadLettered: dead.valid + dead.warmup + dead.invalid,
  };
}

async function batchingEvidence() {
  const text = await readFile(sidecarLogPath, 'utf8').catch(() => '');
  let observedBatchCalls = 0;
  let maxObservedBatchSize = 0;
  let totalBatchedDocuments = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (entry['msg'] !== '[SearchIndexerService] Applied OpenSearch content batch') continue;
      const size = Number(entry['contentBatchSize']);
      if (!Number.isSafeInteger(size) || size < 1) continue;
      observedBatchCalls++;
      totalBatchedDocuments += size;
      maxObservedBatchSize = Math.max(maxObservedBatchSize, size);
    } catch {}
  }
  return { observedBatchCalls, maxObservedBatchSize, totalBatchedDocuments };
}

const startedAt = Date.now();
let searchHits = 0;
let warmupSearchHits = Number.POSITIVE_INFINITY;
let invalidSearchHits = Number.POSITIVE_INFINITY;
let inboundPending = Number.POSITIVE_INFINITY;
let inboundAdmitted = 0;
let inboundRemaining = Number.POSITIVE_INFINITY;
let inboundInvalid = Number.POSITIVE_INFINITY;
let inboundDeadLettered = Number.POSITIVE_INFINITY;
let batching = { observedBatchCalls: 0, maxObservedBatchSize: 0, totalBatchedDocuments: 0 };
while (Date.now() - startedAt < timeoutMs) {
  searchHits = await searchCount(marker, warmupMarker);
  warmupSearchHits = await searchCount(warmupMarker);
  invalidSearchHits = await searchCount(invalidMarker);
  const pendingRows = await redis.xPending('ap:queue:inbound:v1', 'sidecar-workers').catch(() => null as any);
  inboundPending = typeof pendingRows?.pending === 'number' ? pendingRows.pending : Number.POSITIVE_INFINITY;
  const inbound = await inboundEvidence();
  inboundAdmitted = inbound.admitted;
  inboundRemaining = inbound.remaining;
  inboundInvalid = inbound.invalid;
  inboundDeadLettered = inbound.deadLettered;
  batching = await batchingEvidence();

  if (
    searchHits === expected
    && stream2Matched === expected
    && firehoseMatched === expected
    && inboundAdmitted === expected + 1
    && inboundRemaining === 0
    && inboundDeadLettered === 0
    && inboundPending === 0
    && warmupSearchHits === 1
    && stream2Warmup === 1
    && firehoseWarmup === 1
    && invalidSearchHits === 0
    && inboundInvalid === 0
    && stream2Invalid === 0
    && firehoseInvalid === 0
    && batching.observedBatchCalls > 0
    && batching.maxObservedBatchSize >= 2
  ) break;
  await new Promise((resolve) => setTimeout(resolve, 500));
}

await consumer.disconnect();
await firehoseConsumer.disconnect();
await redis.quit();
await os.close();

const result = {
  ok:
    searchHits === expected
    && stream2Matched === expected
    && firehoseMatched === expected
    && inboundAdmitted === expected + 1
    && inboundRemaining === 0
    && inboundDeadLettered === 0
    && inboundPending === 0
    && warmupSearchHits === 1
    && stream2Warmup === 1
    && firehoseWarmup === 1
    && invalidSearchHits === 0
    && inboundInvalid === 0
    && stream2Invalid === 0
    && firehoseInvalid === 0
    && batching.observedBatchCalls > 0
    && batching.maxObservedBatchSize >= 2,
  marker,
  warmupMarker,
  invalidMarker,
  expected,
  searchHits,
  stream2Matched,
  firehoseMatched,
  inboundAdmitted,
  inboundRemaining,
  inboundDeadLettered,
  inboundPending,
  batching,
  warmupControl: {
    stream2Warmup,
    firehoseWarmup,
    warmupSearchHits,
  },
  negativeControl: {
    inboundInvalid,
    stream2Invalid,
    firehoseInvalid,
    invalidSearchHits,
  },
  searchableWithinMs: Date.now() - startedAt,
};
console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exit(1);
