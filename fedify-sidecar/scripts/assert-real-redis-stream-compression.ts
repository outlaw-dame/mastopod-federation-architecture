import fs from "node:fs";
import path from "node:path";
import { createClient } from "redis";
import {
  REDIS_STREAM_PAYLOAD_ENVELOPE_PREFIX,
  RedisStreamPayloadCodec,
} from "../src/queue/redis-stream-payload-codec.js";

type StreamEvidence = {
  stream: string;
  messageId: string;
  activityId: string;
  activityCompressed: boolean;
  sourceBytes: number;
  storedBytes: number;
  storageReduction: number;
};

const activityId = process.argv[2];
const outputPath = process.argv[3];

if (!activityId) {
  throw new Error("Usage: assert-real-redis-stream-compression.ts <activity-id> [output-path]");
}

const redisUrl = process.env["REDIS_URL"] ?? "redis://127.0.0.1:6379";
const streamKeys = [
  process.env["OUTBOX_INTENT_STREAM_KEY"] ?? "ap:queue:outbox-intent:v1",
  process.env["OUTBOUND_STREAM_KEY"] ?? "ap:queue:outbound:v1",
];
const codec = new RedisStreamPayloadCodec();
const client = createClient({ url: redisUrl });

type StoredRow = { stream: string; id: string; message: Record<string, string> };

/**
 * Work streams delete entries once acknowledged, so a delivered Activity is
 * usually gone from XRANGE by the time this runs. With REDIS_AOF_STDIN=1 the
 * server's append-only file is read from stdin and every XADD it recorded is
 * checked too, which proves what was actually stored even after deletion.
 */
function parseAppendOnlyXadds(buffer: Buffer, streams: Set<string>): StoredRow[] {
  const rows: StoredRow[] = [];
  let at = 0;
  const line = (): string => {
    const end = buffer.indexOf("\r\n", at, "latin1");
    if (end < 0) throw new Error("Truncated append-only file");
    const text = buffer.toString("latin1", at, end);
    at = end + 2;
    return text;
  };
  while (at < buffer.length) {
    const header = line();
    if (!header.startsWith("*")) continue;
    const args: string[] = [];
    for (let index = Number(header.slice(1)); index > 0; index -= 1) {
      const size = Number(line().slice(1));
      args.push(buffer.toString("utf8", at, at + size));
      at += size + 2;
    }
    if (args[0]?.toUpperCase() !== "XADD" || !args[1] || !streams.has(args[1])) continue;
    let idIndex = 2;
    while (idIndex < args.length && !/^(\d+-\d+|\*)$/u.test(args[idIndex] ?? "")) idIndex += 1;
    const message: Record<string, string> = {};
    for (let index = idIndex + 1; index + 1 < args.length; index += 2) {
      message[args[index] as string] = args[index + 1] as string;
    }
    rows.push({ stream: args[1], id: args[idIndex] ?? "", message });
  }
  return rows;
}

async function readStdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function activityObjectId(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const id = (value as Record<string, unknown>)["id"];
  if (typeof id === "string") return id;
  if (id && typeof id === "object" && typeof (id as Record<string, unknown>)["id"] === "string") {
    return (id as Record<string, string>)["id"];
  }
  return undefined;
}

await client.connect();
try {
  const matches: StreamEvidence[] = [];

  const stored: StoredRow[] = [];
  for (const stream of streamKeys) {
    const rows = await client.xRange(stream, "-", "+", { COUNT: 10_000 });
    for (const row of rows) stored.push({ stream, id: row.id, message: row.message as Record<string, string> });
  }
  if (process.env["REDIS_AOF_STDIN"] === "1") {
    stored.push(...parseAppendOnlyXadds(await readStdin(), new Set(streamKeys)));
  }

  const seen = new Set<string>();
  {
    for (const row of stored) {
      const { stream, message } = row;
      // An entry still queued appears both live and in the append-only file.
      const rowKey = `${stream}\u0000${row.id}`;
      if (seen.has(rowKey)) continue;
      seen.add(rowKey);
      if (message["activityId"] !== activityId) continue;

      const storedActivity = message["activity"];
      if (typeof storedActivity !== "string" || !storedActivity.startsWith(REDIS_STREAM_PAYLOAD_ENVELOPE_PREFIX)) {
        continue;
      }

      const decoded = codec.decode(storedActivity);
      const parsed = JSON.parse(decoded) as unknown;
      const decodedId = activityObjectId(parsed);
      if (decodedId !== activityId) {
        throw new Error(
          `Compressed Redis Stream activity decoded to unexpected id ${decodedId ?? "<missing>"}; expected ${activityId}`,
        );
      }

      const sourceBytes = Buffer.byteLength(decoded);
      const storedBytes = Buffer.byteLength(storedActivity);
      if (storedBytes >= sourceBytes) {
        throw new Error("Compressed Redis Stream envelope did not reduce stored bytes");
      }

      matches.push({
        stream,
        messageId: row.id,
        activityId,
        activityCompressed: true,
        sourceBytes,
        storedBytes,
        storageReduction: sourceBytes / storedBytes,
      });
    }
  }

  if (matches.length === 0) {
    throw new Error(`No compressed Redis Stream activity was found for ${activityId}`);
  }

  const evidence = {
    schema: "activitypods.activitypub.real-sidecar-redis-compression.v1",
    ok: true,
    activityId,
    codecEnvelope: REDIS_STREAM_PAYLOAD_ENVELOPE_PREFIX,
    matches,
  };
  const json = `${JSON.stringify(evidence, null, 2)}\n`;

  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, json);
  }
  process.stdout.write(json);
} finally {
  await client.quit();
}
