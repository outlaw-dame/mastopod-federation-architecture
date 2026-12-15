import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createAtLabelEmitter } from "./label-emitter.js";
import { InMemoryModerationBridgeStore } from "./store.memory.js";
import { evaluateVerifiedAccountLabels, evaluateVerifiedSubjectLabels, type SubjectLabelSnapshot } from "./verified-subject-labels.js";
import type { AtLabel } from "./types.js";

const AUTHOR = "did:plc:abcdefghijklmnopqrstuvwx";
const A = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const B = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const URI = `at://${AUTHOR}/site.standard.document/article`;
const CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const OLD_CID = "bafkreidivzimqfqtoqxkrpge6bjyhlvxqs3rhe73owtmdulaxr5do5in7u";
const NOW = Date.parse("2026-12-14T00:00:10.000Z");
const base = { authorDid: AUTHOR, recordUri: URI, recordCid: CID, nowMs: NOW };

function labeler(did: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  let timestamp = NOW - 5000;
  const emitter = createAtLabelEmitter(new InMemoryModerationBridgeStore(), {
    labelerDid: did,
    signingKeyHex: Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url").toString("hex"),
    now: () => new Date(timestamp++).toISOString(),
  });
  return {
    emitter, snapshot: (labels: AtLabel[]): SubjectLabelSnapshot =>
      ({ authority: { did, key: publicKey }, observedAt: NOW, complete: true, labels }),
  };
}

describe("verified native label snapshots", () => {
  it("retains independent labeler provenance and never lets one source negate another", async () => {
    const a = labeler(A), b = labeler(B);
    const first = await a.emitter.emit({ uri: URI, val: "spam", cid: CID });
    const neg = await a.emitter.negate(URI, "spam");
    const bLabel = await b.emitter.emit({ uri: URI, val: "spam", cid: CID });
    const actor = await a.emitter.emit({ uri: AUTHOR, val: "!warn" });
    const result = evaluateVerifiedSubjectLabels({
      ...base, expectedSources: [A, B], snapshots: [a.snapshot([neg, actor, first]), b.snapshot([bLabel])],
    });
    expect(result).toEqual({ status: "verified", sources: [A, B], labels: [
      { src: A, uri: AUTHOR, val: "!warn", cts: actor.cts },
      { src: B, uri: URI, cid: CID, val: "spam", cts: bLabel.cts },
    ] });
  });

  it("selects exact current record CIDs and does not resurrect superseded expired labels", async () => {
    const a = labeler(A);
    const old = await a.emitter.emit({ uri: URI, val: "!hide", cid: OLD_CID });
    const early = await a.emitter.emit({ uri: URI, val: "spam", cid: CID });
    const expired = await a.emitter.emit({ uri: URI, val: "spam", cid: CID, exp: new Date(NOW - 1).toISOString() });
    const active = await a.emitter.emit({ uri: URI, val: "!warn", cid: CID });
    expect(evaluateVerifiedSubjectLabels({
      ...base, expectedSources: [A], snapshots: [a.snapshot([active, expired, early, old])],
    })).toEqual({ status: "verified", sources: [A], labels: [{ src: A, uri: URI, cid: CID, val: "!warn", cts: active.cts }] });
  });

  it("keeps a later valid positive after an earlier negation", async () => {
    const a = labeler(A);
    const neg = await a.emitter.negate(URI, "spam");
    const active = await a.emitter.emit({ uri: URI, val: "spam" });
    expect(evaluateVerifiedSubjectLabels({
      ...base, expectedSources: [A], snapshots: [a.snapshot([active, neg])],
    })).toMatchObject({ status: "verified", labels: [{ val: "spam", cts: active.cts }] });
  });

  it("returns unavailable rather than a clean result for incomplete, stale or mismatched evidence", async () => {
    const a = labeler(A), b = labeler(B);
    const label = await a.emitter.emit({ uri: URI, val: "!hide" });
    const good = a.snapshot([label]);
    for (const snapshots of [
      [], [{ ...good, complete: false }], [{ ...good, observedAt: NOW - 60_001 }],
      [{ ...good, observedAt: NOW + 1 }], [b.snapshot([label])],
      [a.snapshot([{ ...label, val: "spam" }])], [a.snapshot([{ ...label, sig: undefined }])],
      [a.snapshot([await a.emitter.emit({ uri: `at://${AUTHOR}/site.standard.document/other`, val: "spam" })])],
    ]) {
      expect(evaluateVerifiedSubjectLabels({ ...base, expectedSources: [A], snapshots })).toEqual({ status: "unavailable" });
    }
    expect(evaluateVerifiedSubjectLabels({ ...base, expectedSources: [A, B], snapshots: [good, good] }))
      .toEqual({ status: "unavailable" });
  });

  it("distinguishes an explicitly empty source set from a missing selected labeler", () => {
    expect(evaluateVerifiedSubjectLabels({ ...base, expectedSources: [], snapshots: [] }))
      .toEqual({ status: "verified", sources: [], labels: [] });
    expect(evaluateVerifiedSubjectLabels({ ...base, expectedSources: [A], snapshots: [] }))
      .toEqual({ status: "unavailable" });
    expect(evaluateVerifiedSubjectLabels({ ...base, recordUri: URI.replace(AUTHOR, B), expectedSources: [], snapshots: [] }))
      .toEqual({ status: "unavailable" });
  });
});

describe("verified account moderation independent of records", () => {
  it("evaluates account labels without constructing a fake record reference", async () => {
    const a = labeler(A), b = labeler(B);
    const hide = await a.emitter.emit({ uri: AUTHOR, val: "!hide" });
    const warn = await b.emitter.emit({ uri: AUTHOR, val: "!warn" });
    const neg = await a.emitter.negate(AUTHOR, "!hide");
    expect(evaluateVerifiedAccountLabels({ authorDid: AUTHOR, nowMs: NOW,
      expectedSources: [A, B], snapshots: [a.snapshot([hide, neg]), b.snapshot([warn])],
    })).toEqual({ status: "verified", sources: [A, B],
      labels: [{ src: B, uri: AUTHOR, val: "!warn", cts: warn.cts }] });
  });
  it("rejects record-scoped or other-account evidence rather than returning clean account status", async () => {
    const a = labeler(A);
    for (const label of [await a.emitter.emit({ uri: URI, val: "!hide", cid: CID }),
      await a.emitter.emit({ uri: B, val: "!hide" }),
      await a.emitter.emit({ uri: AUTHOR, val: "!hide", cid: CID })]) {
      expect(evaluateVerifiedAccountLabels({ authorDid: AUTHOR, nowMs: NOW,
        expectedSources: [A], snapshots: [a.snapshot([label])],
      })).toEqual({ status: "unavailable" });
    }
  });
});
