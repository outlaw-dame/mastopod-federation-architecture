import { StreamEnvelopeSchema, type StreamEnvelope } from "./DurableStreamContracts.js";

const PUBLIC_CONTENT_KINDS = new Set([
  "PostCreate", "PostEdit", "PostDelete", "PostInteractionPolicyUpdate",
  "PollCreate", "PollEdit", "PollDelete", "ReactionAdd", "ReactionRemove",
  "ShareAdd", "ShareRemove", "ProfileUpdate",
]);
const PUBLIC_EVENT_FIELDS = new Set([
  "canonicalIntentId", "kind", "sourceProtocol", "sourceEventId", "visibility",
  "actor", "object", "mentions", "content", "createdAt", "observedAt", "timestamp",
]);
export function publicObservationRecord(input: unknown): Record<string, unknown> | null {
  return input !== null && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown> : null;
}

/** Public observation is not the internal canonical log. Require explicit
 * public content, not private reports, DMs, votes or unknown audiences.
 * Current origin freshness, viewer policy and durable replay remain gates. */
export function buildPublicCanonicalEnvelope(input: unknown, stream: 'canonical' | 'unified', cursor: string): StreamEnvelope | null {
  const event = publicObservationRecord(input);
  if (!event || event["visibility"] !== "public" || typeof event["kind"] !== "string" ||
      !PUBLIC_CONTENT_KINDS.has(event["kind"]) ||
      typeof event["sourceProtocol"] !== "string" ||
      !["activitypub", "atproto", "activitypods"].includes(event["sourceProtocol"]) ||
      typeof event["sourceEventId"] !== "string" || !event["sourceEventId"] || !publicObservationRecord(event["actor"]) ||
      Object.keys(event).some(key => !PUBLIC_EVENT_FIELDS.has(key))) return null;
  const envelope = StreamEnvelopeSchema.safeParse({
    stream, eventId: event["canonicalIntentId"], cursor,
    occurredAt: event["createdAt"], schema: "canonical.intent.v1", payload: input,
  });
  return envelope.success ? envelope.data : null;
}

/** Recheck the normalized event before any additional public fan-out. */
export function isPublicCanonicalObservation(envelope: StreamEnvelope): boolean {
  if (envelope.stream !== "canonical" && envelope.stream !== "unified") return false;
  const admitted = buildPublicCanonicalEnvelope(envelope.payload, envelope.stream, envelope.cursor);
  return admitted !== null && admitted.eventId === envelope.eventId &&
    admitted.occurredAt === envelope.occurredAt && admitted.schema === envelope.schema;
}
