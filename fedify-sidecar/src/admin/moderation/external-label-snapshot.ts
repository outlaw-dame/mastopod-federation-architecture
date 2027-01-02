import type { Dispatcher } from "undici";
import { CID } from "multiformats/cid";
import { securePublicHttpsRequest } from "../../security/activitypub-egress-policy.js";
import { releaseUndiciBody } from "../../utils/releaseUndiciBody.js";
import { sanitizeJsonObject } from "../../utils/safe-json.js";
import { isValidDid } from "../../at-adapter/identity/HandleResolutionReader.js";
import { isNativeAtDocumentUri, isNativeAtPostUri } from "../../feed/NativeFeedReferences.js";
import { labelerDidDocumentUrl, resolveFreshLabelerAuthority } from "./labeler-did-resolution.js";
import type { LabelerAuthority } from "./labeler-authority.js";
import { evaluateVerifiedAccountLabels, evaluateVerifiedSubjectLabels, type SubjectLabelResult, type SubjectLabelSnapshot } from "./verified-subject-labels.js";
import type { AtLabel } from "./types.js";

const MAX_SOURCES = 8;
const MAX_PAGE = 250;
const MAX_BYTES = 256 * 1024;
const DEADLINE_MS = 12_000;
const MAX_ACTIVE = 4;
const MAX_SOURCE_WORKERS = 2;
type Transport = typeof securePublicHttpsRequest;
export type PublicLabelSubject = { authorDid: string; record?: { uri: string; cid: string } };

export interface ExternalLabelSnapshotDeps {
  /** Current public disclosure authority. Must independently verify the
   * exact account/record, not just accept an index hit or viewer topic grant.
   * Never send a private subject or caller/viewer identity to a labeler. */
  confirmPublic(subject: PublicLabelSubject, signal: AbortSignal): Promise<boolean>;
  /** Injected only for deterministic tests; production uses fresh DID
   * resolution and pinned public HTTPS with no redirects or credentials. */
  resolve?: (did: string) => Promise<Readonly<LabelerAuthority>>;
  request?: Transport;
  now?: () => number;
}

function header(response: Dispatcher.ResponseData, key: string): string | undefined {
  const value = response.headers[key];
  if (Array.isArray(value)) throw Error("Ambiguous external label response header");
  return value;
}

function parseWireLabel(input: unknown): AtLabel {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("Invalid external label");
  const row = input as Record<string, unknown>;
  if (Object.keys(row).some(key => !["$type","ver","src","uri","cid","val","neg","cts","exp","sig"].includes(key)) ||
      (row["$type"] !== undefined && row["$type"] !== "com.atproto.label.defs#label") ||
      row["ver"] !== 1 || typeof row["src"] !== "string" || typeof row["uri"] !== "string" ||
      typeof row["val"] !== "string" || typeof row["cts"] !== "string" ||
      (row["cid"] !== undefined && typeof row["cid"] !== "string") ||
      (row["neg"] !== undefined && typeof row["neg"] !== "boolean") ||
      (row["exp"] !== undefined && typeof row["exp"] !== "string")) throw Error("Invalid label fields");
  const sig = row["sig"];
  if (!sig || typeof sig !== "object" || Array.isArray(sig) || Object.keys(sig).length !== 1) throw Error("Missing label signature");
  const bytes = (sig as Record<string, unknown>)["$bytes"];
  if (typeof bytes !== "string" || !/^[A-Za-z0-9+/]{86}(?:==)?$/u.test(bytes) ||
      Buffer.from(bytes, "base64").toString("base64").replace(/=+$/u, "") !== bytes.replace(/=+$/u, "")) throw Error("Noncanonical label signature bytes");
  return { ver: 1, src: row["src"], uri: row["uri"], val: row["val"], cts: row["cts"], sig: bytes,
    ...(typeof row["cid"] === "string" ? { cid: row["cid"] } : {}),
    ...(typeof row["neg"] === "boolean" ? { neg: row["neg"] } : {}),
    ...(typeof row["exp"] === "string" ? { exp: row["exp"] } : {}) };
}

async function readPage(response: Dispatcher.ResponseData, signal: AbortSignal): Promise<AtLabel[]> {
  return (await readLabelPageBody(response, signal, "terminal")).labels;
}

/**
 * One queryLabels page for display lookups. Bluesky's labeler (Ozone) returns a
 * cursor with every non-empty page (the last row's id), so a page with fewer
 * than MAX_PAGE labels is the last one whatever its cursor says; a full page
 * reports `more` with its cursor. Labels are parsed and bounded exactly as the
 * terminal snapshot reader parses them (signatures are verified by the caller).
 */
export async function readLabelQueryPage(
  response: Dispatcher.ResponseData,
  signal: AbortSignal,
): Promise<{ labels: AtLabel[]; more: boolean; cursor: string | null }> {
  return readLabelPageBody(response, signal, "paged");
}

export const LABEL_QUERY_PAGE_LIMIT = MAX_PAGE;

async function readLabelPageBody(
  response: Dispatcher.ResponseData,
  signal: AbortSignal,
  mode: "terminal" | "paged",
): Promise<{ labels: AtLabel[]; more: boolean; cursor: string | null }> {
  const abort = () => releaseUndiciBody(response.body);
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    if (response.statusCode !== 200 ||
        header(response, "content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
        (header(response, "content-encoding") ?? "identity").trim().toLowerCase() !== "identity") throw Error("External label query unavailable");
    const declared = header(response, "content-length");
    if (declared !== undefined && (!/^\d+$/u.test(declared) || Number(declared) > MAX_BYTES)) throw Error("External label byte bound");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      if (!(chunk instanceof Uint8Array)) throw Error("Invalid external label body");
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw Error("External label byte bound");
      chunks.push(Buffer.from(chunk));
    }
    signal.throwIfAborted();
    if (declared !== undefined && size !== Number(declared)) throw Error("Incomplete external label body");
    const page = sanitizeJsonObject(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))),
      { maxBytes: MAX_BYTES, maxDepth: 6, maxNodes: 8000, maxArrayLength: MAX_PAGE, maxObjectKeys: 20 });
    if (Object.keys(page).some(key => key !== "labels" && key !== "cursor") ||
        !Array.isArray(page["labels"])) throw Error("No complete bounded label page");
    const cursor = page["cursor"];
    if (mode === "terminal") {
      // Only a single terminal response is eligible. Ordinary paginated
      // queries do not establish a stable snapshot across source mutations.
      if (page["labels"].length >= MAX_PAGE || cursor !== undefined) throw Error("No complete bounded label page");
      return { labels: page["labels"].map(parseWireLabel), more: false, cursor: null };
    }
    if (cursor !== undefined && (typeof cursor !== "string" || cursor.length === 0 || cursor.length > 512)) {
      throw Error("Invalid label page cursor");
    }
    const more = page["labels"].length >= MAX_PAGE;
    if (more && typeof cursor !== "string") throw Error("Full label page without cursor");
    return { labels: page["labels"].map(parseWireLabel), more, cursor: typeof cursor === "string" ? cursor : null };
  } catch (error) {
    releaseUndiciBody(response.body);
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function validSubject(subject: PublicLabelSubject): boolean {
  if (!subject || typeof subject !== "object" || typeof subject.authorDid !== "string" ||
      !isValidDid(subject.authorDid)) return false;
  if (subject.record === undefined) return true;
  if (!subject.record || typeof subject.record !== "object" || Array.isArray(subject.record)) return false;
  const { uri, cid } = subject.record;
  if (typeof uri !== "string" || !(isNativeAtPostUri(uri) || isNativeAtDocumentUri(uri)) ||
      !uri.startsWith(`at://${subject.authorDid}/`) || typeof cid !== "string" || cid.length > 256) return false;
  try { CID.parse(cid); return true; } catch { return false; }
}

/** Current bounded exact-subject reads. No background poller, new store,
 * arbitrary query proxy or assertion of durable subscription continuity.
 * A terminal query is trusted as the selected source's response, not
 * cryptographic proof that the source disclosed every historical label.
 * Missing/rotated keys, unsigned/incomplete pages and failures are explicit.
 */
export class ExternalLabelSnapshotReader {
  private active = 0;
  constructor(private readonly deps: ExternalLabelSnapshotDeps) {}

  async read(subject: PublicLabelSubject, sources: readonly string[]): Promise<SubjectLabelResult> {
    const unavailable = { status: "unavailable" } as const;
    if (!validSubject(subject) || !Array.isArray(sources) || sources.length > MAX_SOURCES ||
        sources.some(did => typeof did !== "string") ||
        new Set(sources).size !== sources.length || this.active >= MAX_ACTIVE) return unavailable;
    try { for (const did of sources) labelerDidDocumentUrl(did); } catch { return unavailable; }
    // Copy identifiers before asynchronous checks; callers cannot mutate scope.
    const target: PublicLabelSubject = Object.freeze({ authorDid: subject.authorDid,
      ...(subject.record ? { record: Object.freeze({ ...subject.record }) } : {}) });
    const selected = [...sources];
    this.active++;
    const controller = new AbortController();
    const signal = controller.signal;
    const clock = this.deps.now ?? Date.now;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = async (): Promise<SubjectLabelResult> => {
      if (await this.deps.confirmPublic(target, signal) !== true) return unavailable;
      signal.throwIfAborted();
      // Bound per-read source fanout. Default two selected sources remain
      // parallel; an expanded source set cannot create an unbounded burst
      // across concurrently admitted reads. All workers share the existing
      // deadline and keep the read slot until they actually settle.
      const bySource = new Map<string, SubjectLabelSnapshot>();
      let nextSource = 0;
      const worker = async () => {
        try {
          for (;;) {
            signal.throwIfAborted();
            const did = selected[nextSource++];
            if (did === undefined) return;
            bySource.set(did, await this.readSource(target, did, signal));
          }
        } catch (error) { controller.abort(); throw error; }
      };
      const settled = await Promise.allSettled(Array.from({ length: Math.min(MAX_SOURCE_WORKERS, selected.length) }, worker));
      if (settled.some(result => result.status === "rejected") || bySource.size !== selected.length) return unavailable;
      const snapshots = selected.map(did => {
        const snapshot = bySource.get(did);
        if (!snapshot) throw Error("Missing selected label source");
        return snapshot;
      });
      signal.throwIfAborted();
      if (await this.deps.confirmPublic(target, signal) !== true) return unavailable;
      signal.throwIfAborted();
      const input = { authorDid: target.authorDid, expectedSources: selected, snapshots, nowMs: clock() };
      return target.record ? evaluateVerifiedSubjectLabels({ ...input, recordUri: target.record.uri, recordCid: target.record.cid })
        : evaluateVerifiedAccountLabels(input);
    };
    // Keep the active slot occupied until all source work settles, including
    // a resolver or transport which is late to honor the deadline.
    const pending = work().finally(() => { this.active--; });
    try {
      return await Promise.race([pending, new Promise<SubjectLabelResult>(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(unavailable); }, DEADLINE_MS);
      })]);
    } catch { controller.abort(); return unavailable; }
    finally { if (timer !== undefined) clearTimeout(timer); }
  }

  private async readSource(subject: PublicLabelSubject, did: string, signal: AbortSignal): Promise<SubjectLabelSnapshot> {
    const resolve = this.deps.resolve ?? resolveFreshLabelerAuthority;
    const authority = await resolve(did);
    signal.throwIfAborted();
    if (authority.did !== did) throw Error("Labeler DID mismatch");
    const url = new URL("/xrpc/com.atproto.label.queryLabels", authority.endpoint);
    url.searchParams.append("uriPatterns", subject.authorDid);
    if (subject.record) url.searchParams.append("uriPatterns", subject.record.uri);
    url.searchParams.append("sources", did);
    url.searchParams.set("limit", String(MAX_PAGE));
    const response = await (this.deps.request ?? securePublicHttpsRequest)(url, {
      method: "GET", headers: { accept: "application/json", "accept-encoding": "identity", "cache-control": "no-cache" },
      headersTimeout: 5000, bodyTimeout: 5000,
    }, signal);
    const labels = await readPage(response, signal);
    const observedAt = (this.deps.now ?? Date.now)();
    const current = await resolve(did);
    signal.throwIfAborted();
    if (current.did !== authority.did || current.keyId !== authority.keyId ||
        current.endpoint !== authority.endpoint || current.publicKeyMultibase !== authority.publicKeyMultibase ||
        !current.key.equals(authority.key))
      throw Error("Labeler authority changed during read");
    return { authority, observedAt, complete: true, labels };
  }
}
