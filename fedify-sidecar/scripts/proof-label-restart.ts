import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { Redis } from "ioredis";
import { ExternalLabelReceiptJournal } from "../src/admin/moderation/external-label-receipt-journal.js";
import { createAtLabelEmitter } from "../src/admin/moderation/label-emitter.js";
import { encodeVerifiedLabelFrame } from "../src/admin/moderation/label-stream-frame.js";
import { InMemoryModerationBridgeStore } from "../src/admin/moderation/store.memory.js";

// This proof uses only the disposable loopback store in the broker job.
// Carry only the public key across processes, never the cursor or a signing key.
const [phase, path] = process.argv.slice(2);
assert(process.env["GITHUB_ACTIONS"] === "true" && path && (phase === "seed" || phase === "recover"));
const did = "did:plc:abcdefghijklmnopqrstuvwx";
const identity = { did, keyId: did + "#atproto_label", endpoint: "https://fixture.invalid", publicKeyMultibase: "fixture" };
const redis = new Redis("redis://127.0.0.1:6379/13", { maxRetriesPerRequest: 1, commandTimeout: 5000 });
try {
  const journal = new ExternalLabelReceiptJournal(redis, "proof:label-restart");
  if (phase === "seed") {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
    const authority = { ...identity, key: publicKey };
    const emitter = createAtLabelEmitter(new InMemoryModerationBridgeStore(), {
      labelerDid: did, signingKeyHex: Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url").toString("hex"),
      now: () => "2026-12-12T00:00:00.000Z",
    });
    const fixture = await emitter.emit({ uri: "did:plc:alice", val: "spam" });
    assert.equal(await journal.cursor(authority), 0);
    for (let seq = 1; seq <= 128; seq++) {
      const bytes = encodeVerifiedLabelFrame(seq, fixture, authority);
      assert.equal(await journal.append(seq - 1, bytes, authority), "appended");
    }
    assert.equal(await journal.append(128, encodeVerifiedLabelFrame(129, fixture, authority), authority), "full");
    // #389 integrates the authority-bound cursor API. Refusal must leave
    // the verified checkpoint unchanged before crossing the process boundary.
    assert.equal(await journal.cursor(authority), 128);
    for (let cursor = 0; cursor < 64; cursor += 8) {
      assert.deepEqual(await journal.projectPage(authority, cursor, 64), { status: "advanced", cursor: cursor + 8 });
    }
    assert.equal(await journal.projectedCursor(authority), 64);
    await writeFile(path, publicKey.export({ type: "spki", format: "pem" }), { flag: "wx" });
  } else {
    const authority = { ...identity, key: createPublicKey(await readFile(path)) };
    assert.equal(await journal.cursor(authority), 128);
    assert.equal(await journal.projectedCursor(authority), 64);
    for (let cursor = 64; cursor < 128; cursor += 8) {
      assert.deepEqual(await journal.projectPage(authority, cursor, 128), { status: "advanced", cursor: cursor + 8 });
    }
    assert.equal(await journal.projectedCursor(authority), 128);
    const projectionKey = "proof:label-restart:external-label-projection:{" + createHash("sha256").update(did).digest("hex") + "}";
    assert.equal(await redis.hlen(projectionKey), 258);
    let audited=0;
    for (let cursor=0;cursor<128;cursor+=8) {
      const page=await journal.auditProjectedPage(authority,cursor,128);
      assert.deepEqual(page,{cursor:cursor+8,receipts:8,references:8});
      audited+=page.references;
    }
    assert.equal(audited,128);
    console.log("LABEL_PROJECTION_AUDIT_AOF_OK references=128");
    console.log("LABEL_AOF_RECOVERY_OK cursor=128 capacityStop=true");
    console.log("LABEL_PROJECTION_AOF_OK recovered=64 projected=128 references=128");
  }
} finally { redis.disconnect(); }
