import { request } from "undici";
import { verifyOriginPost } from "../federation/conversation-backfill/ConversationBackfillService.js";

type Doc = Record<string, unknown>;
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

export interface MemoryProjection {
  schema: "memory.ap.v1";
  kind: "Create" | "Update" | "Delete" | "Withdraw" | "Announce";
  actor: string;
  subject: string;
  activityId?: string;
  published?: string;
  updated?: string;
  post?: Doc;
}

function ref(value: unknown): string | undefined {
  const raw = value && typeof value === "object" ? (value as Doc)["id"] : value;
  if (typeof raw !== "string" || raw.length > 3072) return;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" && !url.username && !url.password) return raw;
  } catch { /* Not an ActivityPub resource. */ }
  return undefined;
}

// Relay transport is not a user boost. Only the already screened, hydrated
// subject is projected. Never ask a client to hydrate an untrusted reference.
export function memoryProjection(
  activity: Doc, actor: string, source: "relay" | "author" | "confirmed",
): MemoryProjection | null {
  const subject = ref(activity["object"]);
  if (!subject || !ref(actor) || ref(activity["actor"]) !== actor) return null;
  const type = activity["type"];
  const base = { schema: "memory.ap.v1" as const, actor, subject };
  if (type === "Delete" && source === "confirmed") {
    return new URL(actor).origin === new URL(subject).origin ? { ...base, kind: "Delete" } : null;
  }
  if (type === "Announce" && source === "author") {
    const activityId = ref(activity["id"]);
    if (!activityId) return null;
    const published = activity["published"];
    return { ...base, kind: "Announce", activityId, ...(typeof published === "string" ? { published } : {}) };
  }
  if (type !== "Create" && !(type === "Announce" && source === "relay") &&
      !(type === "Update" && source === "confirmed")) return null;
  const verdict = verifyOriginPost(subject, activity["object"]);
  if (!verdict.ok) return null;
  const { object, authorUri } = verdict.post;
  if (source !== "relay" && authorUri !== actor) return null;
  if (new URL(authorUri).origin !== new URL(subject).origin) return null;
  const post: Doc = { id: subject, attributedTo: authorUri, to: [PUBLIC] };
  for (const field of ["type", "published", "updated", "content", "name", "summary", "url", "tag",
    "attachment", "sensitive", "inReplyTo", "quote", "quoteUrl", "quoteUri", "_misskey_quote"]) {
    if (object[field] !== undefined) post[field] = object[field];
  }
  return { ...base, actor: authorUri, kind: type === "Update" ? "Update" : "Create", post };
}

export async function postMemoryProjection(
  url: string, secret: string, projection: MemoryProjection, source: string,
): Promise<void> {
  const response = await request(url, {
    method: "POST", headers: {
      "content-type": "application/json", "x-bridge-secret": secret, "x-source-relay": source,
    },
    body: JSON.stringify(projection), bodyTimeout: 5000, headersTimeout: 5000,
    signal: AbortSignal.timeout(6000),
  });
  await response.body.dump();
  if (response.statusCode < 200 || response.statusCode >= 300) throw new Error("Memory projection rejected");
}
