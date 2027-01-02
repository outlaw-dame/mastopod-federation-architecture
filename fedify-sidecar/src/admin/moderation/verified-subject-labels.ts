import type { KeyObject } from "node:crypto";
import { CID } from "multiformats/cid";
import { isValidDid } from "../../at-adapter/identity/HandleResolutionReader.js";
import { isNativeAtDocumentUri, isNativeAtPostUri } from "../../feed/NativeFeedReferences.js";
// External timestamps may carry sub-millisecond precision or an offset.
const SECOND = 10n ** 44n;
const MILLISECOND = SECOND / 1000n;
function preciseInstant(value: string): bigint {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,43}))?(Z|[+-]\d{2}:\d{2})$/u.exec(value);
  if (!match || value.length > 64) throw Error("Invalid label timestamp");
  const [, base, fraction = "", zone] = match;
  if (base === undefined || zone === undefined) throw Error("Invalid label timestamp");
  const local = Date.parse(base + "Z");
  const epoch = Date.parse(base + zone);
  if (!Number.isFinite(local) || !Number.isFinite(epoch) ||
      new Date(local).toISOString().slice(0, 19) !== base) throw Error("Invalid label timestamp");
  return BigInt(epoch) * MILLISECOND + BigInt(fraction.padEnd(44, "0"));
}
import { verifySignedLabel } from "./label-stream-frame.js";
import type { AtLabel } from "./types.js";

const MAX_SOURCES = 100;
const MAX_LABELS = 2048;
const MAX_AGE_MS = 60_000;

export interface SubjectLabelSnapshot {
  // These fields must come from an admitted, current source reader, not
  // from a feed client or an unverified labeler response.
  authority: { did: string; key: KeyObject };
  observedAt: number;
  complete: boolean;
  labels: readonly AtLabel[];
}

export interface EffectiveSubjectLabel {
  src: string;
  uri: string;
  val: string;
  cid?: string;
  cts: string;
  exp?: string;
}

export type SubjectLabelResult =
  | { status: "verified"; sources: string[]; labels: EffectiveSubjectLabel[] }
  | { status: "unavailable" };

/**
 * Evaluate bounded, complete per-subject snapshots from the selected
 * native AT labelers. Does not fetch, establish DID/key provenance,
 * establish completeness or grant permission to disclose content.
 * The caller must supply those authority guarantees independently.
 * Empty verified results mean no active labels in these snapshots,
 * not proof that a record is public or safe. No AP MRF decisions,
 * self-labels, mandatory hosting restrictions or viewer preferences
 * are folded into this result.
 */
interface LabelEvaluationInput {
  authorDid: string;
  expectedSources: readonly string[];
  snapshots: readonly SubjectLabelSnapshot[];
  nowMs: number;
}

export function evaluateVerifiedSubjectLabels(input: LabelEvaluationInput & {
  recordUri: string;
  recordCid: string;
}): SubjectLabelResult {
  if (typeof input.recordCid !== "string") return { status: "unavailable" };
  return evaluateLabels(input, { uri: input.recordUri, cid: input.recordCid });
}

/** Record labels for display when the caller knows the record URI but not which
 * version (CID) it holds: labels pinned to any CID of the record count, and a
 * newer label or negation for the same (src, uri, val) still supersedes an older
 * one. Use evaluateVerifiedSubjectLabels wherever the exact version is known. */
export function evaluateVerifiedRecordLabelsAnyVersion(input: LabelEvaluationInput & {
  recordUri: string;
}): SubjectLabelResult {
  return evaluateLabels(input, { uri: input.recordUri });
}

/** Account discovery must not invent a post or CID to evaluate actor labels.
 * Accept only exact account-subject evidence, never record labels. */
export function evaluateVerifiedAccountLabels(input: LabelEvaluationInput): SubjectLabelResult {
  return evaluateLabels(input);
}

function evaluateLabels(input: LabelEvaluationInput, record?: { uri: string; cid?: string }): SubjectLabelResult {
  const unavailable = { status: "unavailable" } as const;
  try {
    const { authorDid, expectedSources, snapshots, nowMs } = input;
    const recordUri = record?.uri;
    const recordCid = record?.cid;
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 ||
        !isValidDid(authorDid)) return unavailable;
    if (record) {
      if (typeof recordUri !== "string" ||
          !(isNativeAtDocumentUri(recordUri) || isNativeAtPostUri(recordUri)) ||
          !recordUri.startsWith(`at://${authorDid}/`)) return unavailable;
      if (recordCid !== undefined) {
        if (typeof recordCid !== "string" || recordCid.length > 256) return unavailable;
        CID.parse(recordCid);
      }
    }
    if (!Array.isArray(expectedSources) || !Array.isArray(snapshots) ||
        expectedSources.length > MAX_SOURCES || snapshots.length !== expectedSources.length ||
        expectedSources.some(did => !isValidDid(did)) ||
        new Set(expectedSources).size !== expectedSources.length) return unavailable;

    const remaining = new Set(expectedSources);
    const negatedAt = new Map<string, bigint>();
    const positive = new Map<string, { key: string; cts: bigint; exp: bigint | null; label: EffectiveSubjectLabel }>();
    let count = 0;
    for (const snapshot of snapshots) {
      const { authority, observedAt, complete, labels } = snapshot;
      if (!authority || !remaining.delete(authority.did) || complete !== true ||
          !Number.isSafeInteger(observedAt) || observedAt > nowMs ||
          nowMs - observedAt > MAX_AGE_MS ||
          !Array.isArray(labels) || count + labels.length > MAX_LABELS) return unavailable;
      count += labels.length;
      for (const label of labels) {
        // Exact source and exact subject scope, including author-level
        // labels. Do not silently ignore invalid entries in a snapshot.
        if (!label || (label.uri !== authorDid && label.uri !== recordUri) ||
            (label.uri === authorDid && label.cid !== undefined)) return unavailable;
        verifySignedLabel(label, authority);
        const key = JSON.stringify([label.src, label.uri, label.val]);
        const cts = preciseInstant(label.cts);
        const exp = label.exp === undefined ? null : preciseInstant(label.exp);
        if (cts > BigInt(observedAt) * MILLISECOND || (exp !== null && exp <= cts)) return unavailable;
        if (label.neg === true) {
          // Negations invalidate earlier positives for this exact tuple,
          // independently of record CID; never affect another source.
          const previousNegation = negatedAt.get(key);
          if (previousNegation === undefined || cts > previousNegation) negatedAt.set(key, cts);
          continue;
        }
        if (label.cid !== undefined && recordCid !== undefined && label.cid !== recordCid) continue;
        // Without a known record version, labels on any version of it share one slot.
        const scopedKey = JSON.stringify([key, recordCid === undefined ? null : label.cid ?? null]);
        const previous = positive.get(scopedKey);
        // A newer positive supersedes the earlier one. Equal timestamps
        // with conflicting expiration cannot establish an unambiguous state.
        if (previous && previous.cts === cts && previous.exp !== exp) return unavailable;
        if (!previous || previous.cts < cts) {
          positive.set(scopedKey, { key, cts, exp, label: {
            src: label.src, uri: label.uri, val: label.val, cts: label.cts,
            ...(label.cid !== undefined ? { cid: label.cid } : {}),
            ...(label.exp !== undefined ? { exp: label.exp } : {}),
          } });
        }
      }
    }
    if (remaining.size !== 0) return unavailable;
    const labels = [...positive.values()]
      .filter(entry => {
        const negation = negatedAt.get(entry.key);
        return (negation === undefined || entry.cts > negation) &&
          (entry.exp === null || entry.exp > BigInt(nowMs) * MILLISECOND);
      })
      .map(entry => entry.label)
      .sort((a, b) => JSON.stringify([a.src, a.uri, a.val, a.cid ?? ""])
        .localeCompare(JSON.stringify([b.src, b.uri, b.val, b.cid ?? ""])));
    return { status: "verified", sources: [...expectedSources].sort(), labels };
  } catch {
    return unavailable;
  }
}
