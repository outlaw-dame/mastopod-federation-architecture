/**
 * Public streams: which Redpanda topics other apps and servers may subscribe
 * to through the sidecar, grouped by protocol, and how each topic's records
 * are cut down to their public part before they leave.
 *
 * Only these five are ever offered. Delivery plans, outbound queues,
 * dead-letter topics, moderation, admin and media topics never are: they hold
 * internal or private data.
 */
import { buildActivityEnvelope } from "../feed/FeedStreamKafkaConsumer.js";
import { buildPublicCanonicalEnvelope } from "../feed/PublicCanonicalObservation.js";
import { audienceIncludesPublic } from "../utils/searchConsent.js";

export const PUBLIC_STREAM_NAMES = ["ap.firehose", "ap.tombstones", "at.commit", "at.ingress", "canonical"] as const;
export type PublicStreamName = (typeof PUBLIC_STREAM_NAMES)[number];

export type PublicStreamProfile = "activitypub" | "atproto" | "both";

export const PUBLIC_STREAM_PROFILES: Readonly<Record<PublicStreamProfile, readonly PublicStreamName[]>> = {
  activitypub: ["ap.firehose", "ap.tombstones"],
  atproto: ["at.commit", "at.ingress"],
  both: ["canonical"],
};

export interface PublicStreamDefinition {
  name: PublicStreamName;
  group: "activitypub" | "atproto" | "both";
  schema: string;
  description: string;
}

export const PUBLIC_STREAMS: readonly PublicStreamDefinition[] = [
  { name: "ap.firehose", group: "activitypub", schema: "ap.activity.v1", description: "Public ActivityPub activities, local and remote: posts, edits, boosts, likes and their undos. Unlisted, followers-only and direct activities are never included." },
  { name: "ap.tombstones", group: "activitypub", schema: "ap.tombstone.v1", description: "ActivityPub deletes and posts made private, by id only." },
  { name: "at.commit", group: "atproto", schema: "at.commit.v1", description: "Repo commits by this provider's own ATProto accounts." },
  { name: "at.ingress", group: "atproto", schema: "at.ingress.v1", description: "Verified ATProto events this provider took in from outside relays (empty while that intake is off)." },
  { name: "canonical", group: "both", schema: "canonical.intent.v1", description: "Protocol-neutral public events for apps that handle both protocols." },
];

export function isPublicStreamName(value: unknown): value is PublicStreamName {
  return typeof value === "string" && (PUBLIC_STREAM_NAMES as readonly string[]).includes(value);
}

export function isPublicStreamProfile(value: unknown): value is PublicStreamProfile {
  return value === "activitypub" || value === "atproto" || value === "both";
}

/** Streams named directly, or a profile's streams. Unknown names are an error, never ignored. */
export function parseStreamSelection(input: { streams?: unknown; profile?: unknown }): PublicStreamName[] {
  const out = new Set<PublicStreamName>();
  if (input.profile !== undefined && input.profile !== "") {
    if (!isPublicStreamProfile(input.profile)) throw new Error(`Unknown profile: ${String(input.profile).slice(0, 40)}`);
    for (const name of PUBLIC_STREAM_PROFILES[input.profile]) out.add(name);
  }
  const raw = input.streams;
  const list = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw])
    .flatMap((entry) => (typeof entry === "string" ? entry.split(",") : [entry]));
  if (list.length > 32) throw new Error("Too many streams named");
  for (const entry of list) {
    const name = typeof entry === "string" ? entry.trim() : entry;
    if (name === "") continue;
    if (!isPublicStreamName(name)) throw new Error(`Unknown stream: ${String(name).slice(0, 40)}`);
    out.add(name);
  }
  return PUBLIC_STREAM_NAMES.filter((name) => out.has(name));
}

export interface PublicStreamRecord {
  /** The source event's own id, for deduplication. */
  eventId: string;
  occurredAtMs: number;
  schema: string;
  payload: Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown, max = 2048): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function time(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0 && value < 8.64e15) return value;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

const CONTENT_TYPES = new Set(["Create", "Update", "Announce"]);

/** Visibilities that never leave, whatever the addressing says. */
const PRIVATE_VISIBILITIES = new Set(["followers", "direct", "unlisted"]);

function apFirehose(parsed: unknown): PublicStreamRecord | null {
  const event = record(parsed);
  const activity = record(event?.["activity"]);
  if (!event || !activity) return null;
  const meta = record(event["meta"]);
  if (meta && typeof meta["visibility"] === "string" && PRIVATE_VISIBILITIES.has(meta["visibility"])) return null;
  // The same admission the live feed applies: drops unlisted and bad timestamps.
  const admitted = buildActivityEnvelope("firehose", 0, "0", parsed);
  if (!admitted) return null;
  const id = str(activity["id"]);
  if (!id) return null;
  // A post, edit or boost leaves only when it is addressed to Public, in `to`
  // on the activity or its object. Likes, undos and deletes carry no audience.
  if (CONTENT_TYPES.has(String(activity["type"]))) {
    const object = record(activity["object"]);
    if (!audienceIncludesPublic(activity["to"]) && !(object && audienceIncludesPublic(object["to"]))) return null;
  }
  const actor = str(event["actorUri"]);
  const hashtags = Array.isArray(meta?.["hashtags"])
    ? (meta!["hashtags"] as unknown[]).filter((tag): tag is string => typeof tag === "string").slice(0, 64)
    : undefined;
  // Blind copies name private recipients; senders must strip them, and so do we.
  const { bto: _bto, bcc: _bcc, ...publicActivity } = activity;
  const object = record(publicActivity["object"]);
  if (object && ("bto" in object || "bcc" in object)) {
    const { bto: _obto, bcc: _obcc, ...publicObject } = object;
    publicActivity["object"] = publicObject;
  }
  // Delivery counts, outbox intent ids, inbox paths and verification internals stay behind.
  return {
    eventId: id,
    occurredAtMs: Date.parse(admitted.occurredAt),
    schema: "ap.activity.v1",
    payload: {
      activity: publicActivity,
      ...(actor ? { actor } : {}),
      ...(event["origin"] === "local" || event["origin"] === "remote" ? { origin: event["origin"] } : {}),
      ...(hashtags && hashtags.length ? { hashtags } : {}),
    },
  };
}

function apTombstone(parsed: unknown): PublicStreamRecord | null {
  const event = record(parsed);
  if (!event) return null;
  const activityId = str(event["activityId"]);
  const actor = str(event["actorUri"]);
  const deletedAt = time(event["deletedAt"]) ?? time(event["streamTimestamp"]);
  if (!activityId || !actor || deletedAt === null) return null;
  const objectId = str(event["objectId"]);
  return {
    eventId: activityId,
    occurredAtMs: deletedAt,
    schema: "ap.tombstone.v1",
    payload: {
      activityId,
      ...(objectId ? { objectId } : {}),
      actor,
      deletedAt: new Date(deletedAt).toISOString(),
      ...(event["reason"] === "made_private" ? { reason: "made_private" } : {}),
    },
  };
}

function atOps(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 200) return null;
  const out: Record<string, unknown>[] = [];
  for (const entry of value) {
    const op = record(entry);
    if (!op) return null;
    const action = op["action"];
    const collection = str(op["collection"], 512);
    const rkey = str(op["rkey"], 512);
    if ((action !== "create" && action !== "update" && action !== "delete") || !collection || !rkey) return null;
    const uri = str(op["uri"]);
    const cid = str(op["cid"], 256);
    const rec = record(op["record"]);
    // canonicalRefId and canonicalAccountId are this provider's internal ids.
    out.push({ action, collection, rkey, ...(uri ? { uri } : {}), ...(cid ? { cid } : {}), ...(action !== "delete" && rec ? { record: rec } : {}) });
  }
  return out;
}

function atCommit(parsed: unknown): PublicStreamRecord | null {
  const event = record(parsed);
  if (!event) return null;
  const did = str(event["did"], 512);
  const rev = str(event["rev"], 128);
  const at = time(event["emittedAt"]);
  const ops = atOps(event["ops"]);
  if (!did?.startsWith("did:") || !rev || at === null || !ops) return null;
  const commitCid = str(event["commitCid"], 256);
  return {
    eventId: `${did}/${rev}`,
    occurredAtMs: at,
    schema: "at.commit.v1",
    payload: { did, rev, ...(commitCid ? { commitCid } : {}), ops, emittedAt: new Date(at).toISOString() },
  };
}

function atIngress(parsed: unknown): PublicStreamRecord | null {
  const event = record(parsed);
  if (!event) return null;
  const did = str(event["did"], 512);
  const at = time(event["verifiedAt"]);
  const type = event["eventType"];
  if (!did?.startsWith("did:") || at === null || (type !== "#commit" && type !== "#identity" && type !== "#account")) return null;
  const seq = typeof event["seq"] === "number" && Number.isSafeInteger(event["seq"]) ? event["seq"] : undefined;
  const base = { did, eventType: type, verifiedAt: new Date(at).toISOString(), ...(seq !== undefined ? { seq } : {}) };
  if (type === "#commit") {
    const commit = record(event["commit"]);
    const ops = atOps(commit ? [{ ...commit, action: commit["operation"] }] : null);
    const rev = str(commit?.["rev"], 128);
    if (!ops || !rev) return null;
    const op = ops[0]!;
    return { eventId: `${did}/${rev}/${String(op["collection"])}/${String(op["rkey"])}`, occurredAtMs: at, schema: "at.ingress.v1", payload: { ...base, commit: { rev, operation: op["action"], ...op, action: undefined } } };
  }
  if (type === "#identity") {
    const identity = record(event["identity"]);
    const handle = str(identity?.["handle"], 253);
    return { eventId: `${did}/identity/${at}`, occurredAtMs: at, schema: "at.ingress.v1", payload: { ...base, identity: handle ? { handle } : {} } };
  }
  const account = record(event["account"]);
  if (!account || typeof account["active"] !== "boolean") return null;
  const status = str(account["status"], 64);
  return { eventId: `${did}/account/${at}`, occurredAtMs: at, schema: "at.ingress.v1", payload: { ...base, account: { active: account["active"], ...(status ? { status } : {}) } } };
}

function canonical(parsed: unknown): PublicStreamRecord | null {
  const envelope = buildPublicCanonicalEnvelope(parsed, "canonical", "0");
  const payload = record(envelope?.payload);
  if (!envelope || !payload) return null;
  const at = Date.parse(envelope.occurredAt);
  return Number.isFinite(at) ? { eventId: envelope.eventId, occurredAtMs: at, schema: envelope.schema, payload } : null;
}

const SANITIZERS: Record<PublicStreamName, (parsed: unknown) => PublicStreamRecord | null> = {
  "ap.firehose": apFirehose,
  "ap.tombstones": apTombstone,
  "at.commit": atCommit,
  "at.ingress": atIngress,
  canonical,
};

/** The public part of one topic record, or null when nothing of it may leave. */
export function toPublicRecord(stream: PublicStreamName, parsed: unknown): PublicStreamRecord | null {
  try {
    const out = SANITIZERS[stream](parsed);
    if (!out || !out.eventId || out.eventId.length > 4096 || !Number.isFinite(out.occurredAtMs)) return null;
    return JSON.parse(JSON.stringify(out)) as PublicStreamRecord;
  } catch {
    return null;
  }
}
