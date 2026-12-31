/**
 * Live conversation backfill proof, run inside the AP interop network.
 *
 *   seed-akkoma  The Akkoma account answers a Mastodon post: it looks the
 *                post up through Akkoma (which reads it from Mastodon) and
 *                replies, so the thread spans two real servers.
 *   verify       Reads Stream2 from the start and the sidecar's metrics, and
 *                checks that the posts only the backfill could bring in are
 *                there, each read from its own server, that the blocked
 *                account's post is not, and that the reply under it is.
 *
 * The thread itself is seeded on Mastodon by
 * interop/ap/mastodon/conversation-thread-seed.rb; see
 * conversationBackfillEvidence.ts for its shape.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Kafka, logLevel } from "kafkajs";
import { resolveRedpandaCompression } from "../../streams/kafka-compression.js";
import { measureConversationBudget } from "./conversationBackfillBudgetEvidence.js";
import {
  BACKFILL_EXPECTATIONS,
  eventObjectId,
  evaluateConversationBackfill,
  type ConversationThreadManifest,
  type Stream2Event,
} from "./conversationBackfillEvidence.js";

const MODE = process.argv[2] ?? "";
const RUNTIME = process.env["AP_BACKFILL_RUNTIME_DIR"] || "/interop/runtime";
const AKKOMA_BASE = process.env["AP_BACKFILL_AKKOMA_BASE"] || "https://akkoma";
const AKKOMA_USERNAME = process.env["AP_BACKFILL_AKKOMA_USERNAME"] || "interop";
const AKKOMA_PASSWORD = process.env["AP_BACKFILL_AKKOMA_PASSWORD"] || "InteropPassword!123";
const BROKERS = (process.env["AP_BACKFILL_REDPANDA_BROKERS"] || "redpanda:9092").split(",");
const STREAM2_TOPIC = process.env["AP_BACKFILL_STREAM2_TOPIC"] || "ap.stream2.remote-public.v1";
const METRICS_URL = process.env["AP_BACKFILL_METRICS_URL"] || "http://fedify-sidecar:8080/metrics";
const TIMEOUT_MS = Number.parseInt(process.env["AP_BACKFILL_TIMEOUT_MS"] || "240000", 10);
const RESULT_PATH = process.env["AP_BACKFILL_RESULT_PATH"] || `${RUNTIME}/conversation-backfill-result.json`;

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function akkomaJson(
  path: string,
  init: { method?: string; token?: string; form?: Record<string, string> } = {},
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (init.token) headers["authorization"] = `Bearer ${init.token}`;
  let body: string | undefined;
  if (init.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(init.form).toString();
  }
  const response = await fetch(`${AKKOMA_BASE}${path}`, {
    method: init.method ?? (body ? "POST" : "GET"),
    headers,
    ...(body ? { body } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Akkoma ${path} answered ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as Record<string, unknown>;
}

async function seedAkkoma(): Promise<void> {
  const part1 = await readJson<{ marker: string; first: string }>(`${RUNTIME}/conversation-thread-1.json`);

  const app = await akkomaJson("/api/v1/apps", {
    form: { client_name: `backfill-proof-${randomUUID()}`, redirect_uris: "urn:ietf:wg:oauth:2.0:oob", scopes: "read write" },
  });
  const token = await akkomaJson("/oauth/token", {
    form: {
      grant_type: "password",
      username: AKKOMA_USERNAME,
      password: AKKOMA_PASSWORD,
      client_id: String(app["client_id"]),
      client_secret: String(app["client_secret"]),
      scope: "read write",
    },
  });
  const accessToken = String(token["access_token"] ?? "");
  if (!accessToken) throw new Error("Akkoma gave no access token");

  // Akkoma reads the Mastodon post from Mastodon; retry while it settles.
  let parentId = "";
  const deadline = Date.now() + 120_000;
  for (let attempt = 0; !parentId && Date.now() < deadline; attempt++) {
    const query = new URLSearchParams({ q: part1.first, resolve: "true", type: "statuses", limit: "5" });
    const found = await akkomaJson(`/api/v2/search?${query.toString()}`, { token: accessToken }).catch((error) => {
      console.warn(`[backfill-proof] Akkoma search attempt ${attempt + 1}: ${error instanceof Error ? error.message : String(error)}`);
      return { statuses: [] } as Record<string, unknown>;
    });
    const statuses = Array.isArray(found["statuses"]) ? (found["statuses"] as Array<Record<string, unknown>>) : [];
    const match = statuses.find((status) => status["uri"] === part1.first || status["url"] === part1.first);
    if (match) parentId = String(match["id"]);
    else await sleep(Math.min(2_000 * (attempt + 1), 8_000));
  }
  if (!parentId) throw new Error(`Akkoma never resolved ${part1.first}`);

  const reply = await akkomaJson("/api/v1/statuses", {
    token: accessToken,
    form: { status: `Reply from Akkoma ${part1.marker}`, in_reply_to_id: parentId, visibility: "public" },
  });
  const remote = String(reply["uri"] ?? "");
  if (!/^https:\/\/akkoma\//.test(remote)) throw new Error(`Akkoma reply has no AP id: ${JSON.stringify(reply).slice(0, 300)}`);
  await writeJson(`${RUNTIME}/conversation-thread-akkoma.json`, { remote });
  console.log(JSON.stringify({ remote }));
}

async function readMetrics(): Promise<string> {
  const response = await fetch(METRICS_URL, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`metrics answered ${response.status}`);
  return response.text();
}

async function verify(): Promise<void> {
  const part1 = await readJson<Omit<ConversationThreadManifest, "remote" | "answer" | "delivered">>(
    `${RUNTIME}/conversation-thread-1.json`,
  );
  const akkoma = await readJson<{ remote: string }>(`${RUNTIME}/conversation-thread-akkoma.json`);
  const part2 = await readJson<{ answer: string; delivered: string }>(`${RUNTIME}/conversation-thread-2.json`);
  const manifest: ConversationThreadManifest = { ...part1, ...akkoma, ...part2 };

  // Same codecs as the sidecar's producer.
  resolveRedpandaCompression("zstd");
  resolveRedpandaCompression("gzip");

  // Disposable fixture topic: collect all Create candidates, so the evaluator
  // can find unexpected descendants instead of filtering them out in advance.
  const MAX_PROOF_EVENTS = 20_000;
  const events: Stream2Event[] = [];
  let proofOverflow = false;
  const verificationStartedAt = Date.now();
  const kafka = new Kafka({ clientId: "conversation-backfill-proof", brokers: BROKERS, logLevel: logLevel.WARN });
  const consumer = kafka.consumer({ groupId: `conversation-backfill-proof-${randomUUID()}` });
  await consumer.connect();
  await consumer.subscribe({ topic: STREAM2_TOPIC, fromBeginning: true });
  await consumer.run({
    eachMessage: async ({ message }) => {
      if (!message.value) return;
      try {
        const event = JSON.parse(message.value.toString("utf8")) as Stream2Event;
        const objectId = eventObjectId(event);
        if (objectId && event.activity?.type === "Create") {
          if (events.length >= MAX_PROOF_EVENTS) proofOverflow = true;
          else events.push(event);
        }
      } catch {
        // not ours
      }
    },
  });

  const backfillRoles = BACKFILL_EXPECTATIONS.map((expectation) => manifest[expectation.role]);
  const deadline = Date.now() + TIMEOUT_MS;
  const complete = () =>
    backfillRoles.every((objectId) =>
      events.some((event) => eventObjectId(event) === objectId && event.meta?.originFetch?.via === "conversation-backfill"),
    ) && events.some((event) => eventObjectId(event) === manifest.delivered);
  while (Date.now() < deadline && !complete()) await sleep(2_000);
  // A little longer, so a late publication of the blocked post would be seen.
  await sleep(10_000);
  await consumer.disconnect().catch(() => undefined);

  const metricsText = await readMetrics().catch((error) => {
    console.warn(`[backfill-proof] metrics: ${error instanceof Error ? error.message : String(error)}`);
    return "";
  });
  const verdict = evaluateConversationBackfill(manifest, events, metricsText);
  if (proofOverflow) {
    verdict.failures.push("fixture observation limit exceeded; membership precision is not qualified");
    verdict.ok = false;
    verdict.quality.grade = "F";
  }
  const result = {
    ...verdict, manifest, eventsSeen: verdict.quality.observedCreateEvents,
    streamCreateEventsInspected: events.length, verificationWallMs: Date.now() - verificationStartedAt,
    controlledBudget: await measureConversationBudget(),
    checkedAt: new Date().toISOString(),
  };
  await writeJson(RESULT_PATH, result);
  console.log(JSON.stringify(result, null, 2));
  if (!verdict.ok) {
    throw new Error(`conversation backfill proof failed:\n- ${verdict.failures.join("\n- ")}`);
  }
  if (result.controlledBudget.paged.resumptionGrade !== "A") {
    throw new Error("controlled public page resumption grade is not A");
  }
}

async function main(): Promise<void> {
  if (MODE === "seed-akkoma") return seedAkkoma();
  if (MODE === "verify") return verify();
  throw new Error("usage: ApConversationBackfillProof.ts seed-akkoma|verify");
}

main().catch((error) => {
  console.error("[conversation-backfill-proof] failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
