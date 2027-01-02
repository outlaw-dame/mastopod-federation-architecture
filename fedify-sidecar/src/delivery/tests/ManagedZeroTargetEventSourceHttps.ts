/** Disposable consumer transport proof. The loopback peer simulates the
 * provider #918 envelope and source states. It has no native store authority. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { activityPubDeliveryPlanFingerprint as fingerprint } from "../ActivityPubDeliveryPlanContract.js";
import { deriveDisposableManagedOutboxBinding, type DisposableManagedAdmissionReceipt, type DisposableManagedSourceBinding } from "../../queue/managed-outbox-admission-proof.js";
import type { OutboxIntent } from "../../queue/sidecar-redis-queue.js";

const endpoint = "/api/internal/activitypub-bridge/disposable-current-search";
const scope = "disposable:managed-current-search";
const nonce = () => randomBytes(32).toString("hex");
const sha = /^[a-f0-9]{64}$/u;
type Json = Record<string, unknown>;
type Decision = "public" | "not-public" | "unavailable";
const decisions = new Set<unknown>(["public", "not-public", "unavailable"]);
const sign = (key: Buffer, value: Json) => createHmac("sha256", key)
  .update(JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
const auth = (supplied: unknown, expected: string) =>
  typeof supplied === "string" && sha.test(supplied) &&
  timingSafeEqual(Buffer.from(supplied, "hex"), Buffer.from(expected, "hex"));

// Both pinned fixture encoders emit compact JSON. Require that wire form so
// duplicate members (including escaped equivalents, at any depth) fail closed.
function compactObject(bytes: Buffer, limit: number): Json {
  assert.ok(bytes.length <= limit);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const value = JSON.parse(text);
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  assert.ok(bytes.equals(Buffer.from(JSON.stringify(value))), "noncanonical or duplicate JSON member");
  return value;
}

async function readBounded(stream: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stream) {
    assert.ok(Buffer.isBuffer(chunk));
    length += chunk.length;
    assert.ok(length <= limit, "body exceeds byte budget");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

export async function proveManagedEventSourceHttps(
  bytes: Buffer, header: string | Buffer, intent: OutboxIntent,
  source: DisposableManagedSourceBinding, receipt: DisposableManagedAdmissionReceipt,
) {
  assert.equal(process.env["NODE_ENV"], "development");
  assert.equal(process.env["MANAGED_EVENT_MARKER_DISPOSABLE"], "confirmed");
  const admitted = deriveDisposableManagedOutboxBinding(intent, source);
  assert.equal(receipt.bindingDigest, admitted.bindingDigest);
  assert.equal(receipt.rawSha, admitted.rawSha);
  assert.equal(receipt.sourcePublished, source.sourcePublished);
  assert.equal(receipt.intentId, intent.intentId);
  assert.equal(Object.keys(receipt).sort().join(","), "bindingDigest,intentId,messageId,rawSha,sourcePublished");
  assert.match(receipt.messageId, /^\d+-\d+$/u);
  const admittedActivity = JSON.parse(intent.activity);
  const locator = Object.freeze({
    actorUri: intent.actorUri, rootUri: admittedActivity.object.id, activityUri: intent.activityId, intentId: intent.intentId,
    ...source, activityDigest: fingerprint(admittedActivity),
  });
  const bind = (wire: Buffer, intentHeader: string | Buffer) => {
    const event = compactObject(wire, 256 * 1024);
    const activity = event["activity"] as typeof admittedActivity;
    assert.equal(intentHeader.toString(), locator.intentId);
    assert.equal(event["outboxIntentId"], locator.intentId);
    assert.equal(event["actorUri"], locator.actorUri);
    assert.equal(event["streamTimestamp"], intent.createdAt);
    assert.equal(event["origin"], "local");
    assert.equal(activity.type, "Create");
    assert.equal(activity.actor, locator.actorUri);
    assert.equal(activity.id, locator.activityUri);
    assert.equal(activity.object.id, locator.rootUri);
    assert.equal(activity.published, locator.sourcePublished);
    assert.equal(fingerprint(activity), locator.activityDigest);
    return locator;
  };

  const dir = await mkdtemp(join(tmpdir(), "managed-event-source-"));
  const keyPath = join(dir, "key"), certPath = join(dir, "cert");
  const requestKey = randomBytes(32), responseKey = randomBytes(32);
  let audience = "";
  let sourceState = "acl-missing";
  let mode = "normal", observations = 0;
  let previous: Buffer | undefined;
  const seen = new Set<unknown>();
  const parsedEvent = compactObject(bytes, 256 * 1024);
  const mutate = (patch: Json) => Buffer.from(JSON.stringify({ ...parsedEvent, ...patch }));
  const keySort = (value: Json) => Object.keys(value).sort().join(",");
  const start = Date.now();
  let server: ReturnType<typeof createServer> | undefined;
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
      "-keyout", keyPath, "-out", certPath], { stdio: "ignore", timeout: 5000 });
    const ca = await readFile(certPath);
    server = createServer({ key: await readFile(keyPath), cert: ca, requestTimeout: 8000 }, (req, res) => {
      void (async () => {
        assert.equal(req.method, "POST");
        assert.equal(req.url, endpoint);
        assert.equal(req.headers.host, new URL(audience).host);
        const body = compactObject(await readBounded(req, 8192), 8192);
        const requestTag = sign(requestKey, body);
        assert.ok(auth(req.headers["x-fixture-request-auth"], requestTag));
        assert.equal(keySort(body), "audience,expires,nonce,scope,source");
        assert.equal(body["audience"], audience);
        assert.equal(body["scope"], scope);
        assert.deepEqual(body["source"], locator);
        const expires = body["expires"];
        const challenge = body["nonce"];
        const now = Date.now();
        assert.ok(typeof challenge === "string" && sha.test(challenge) && !seen.has(challenge));
        assert.ok(typeof expires === "number" && Number.isSafeInteger(expires) && expires > now && expires <= now + 8000);
        assert.ok(seen.size < 32);
        seen.add(challenge);
        observations++;
        const decision: Decision = sourceState === "opted-in" ? "public" : sourceState === "opted-out" ? "not-public" : "unavailable";
        const payload = { audience: mode === "audience" ? audience + "/" : audience,
          scope: mode === "scope" ? "other" : scope, nonce: challenge, sourceDigest: mode === "digest" ? nonce() : locator.activityDigest,
          requestTag, expires: mode === "expiry" ? now - 1 : Math.min(expires, now + 1000), decision };
        const encoded = Buffer.from(JSON.stringify({ ...payload, tag: sign(responseKey, payload) }));
        res.setHeader("Content-Type", "application/json");
        if (mode === "timeout") return;
        if (mode === "redirect") { res.writeHead(307, { Location: audience }); res.end(); return; }
        if (mode === "partial") { res.end('{"decision":'); return; }
        if (mode === "duplicate") { res.end('{"decision":"public",' + encoded.toString().slice(1)); return; }
        if (mode === "oversized") { res.end(Buffer.alloc(4097, 32)); return; }
        if (mode === "replay") { assert.ok(previous); res.end(previous); return; }
        if (mode === "auth") { res.end(JSON.stringify({ ...payload, tag: nonce() })); return; }
        previous = encoded;
        res.end(encoded);
      })().catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); });
    });
    const peer = server;
    await new Promise<void>((resolve, reject) => {
      peer.once("error", reject);
      peer.listen(0, "127.0.0.1", resolve);
    });
    const address = peer.address();
    assert.ok(address && typeof address !== "string");
    audience = "https://127.0.0.1:" + address.port + endpoint;

    async function query(wire = bytes, intentHeader = header, deadline = 6000): Promise<Decision> {
      const source = bind(wire, intentHeader);
      const challenge = nonce();
      const expires = Date.now() + 8000;
      const body = { audience, scope, nonce: challenge, expires, source };
      const requestTag = sign(requestKey, body);
      const payload = Buffer.from(JSON.stringify(body));
      assert.ok(payload.length <= 8192);
      const response = await new Promise<Buffer>((resolve, reject) => {
        const req = request(audience, { method: "POST", ca, agent: false, signal: AbortSignal.timeout(deadline),
          headers: { "Content-Type": "application/json", "Content-Length": payload.length, "X-Fixture-Request-Auth": requestTag } }, res => {
          if (res.statusCode !== 200 || !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(res.headers["content-type"] ?? "")) {
            res.destroy();
            reject(Error("unexpected source HTTP status or media type"));
            return;
          }
          readBounded(res, 4096).then(resolve, reject);
        });
        req.on("error", reject);
        req.end(payload);
      });
      const { tag, ...result } = compactObject(response, 4096);
      assert.equal(keySort(result), "audience,decision,expires,nonce,requestTag,scope,sourceDigest");
      assert.ok(auth(tag, sign(responseKey, result)));
      assert.deepEqual([result["audience"], result["scope"], result["nonce"], result["requestTag"], result["sourceDigest"]],
        [audience, scope, challenge, requestTag, source.activityDigest]);
      const responseExpiry = result["expires"];
      assert.ok(typeof responseExpiry === "number" && Number.isSafeInteger(responseExpiry) && responseExpiry > Date.now() && responseExpiry <= expires);
      assert.ok(decisions.has(result["decision"]));
      return result["decision"] as Decision;
    }

    await assert.rejects(query(bytes, "apdm-v1-" + nonce()));
    await assert.rejects(query(mutate({ actorUri: "https://wrong.invalid/actor" })));
    await assert.rejects(query(mutate({ activity: { ...admittedActivity, object: { ...admittedActivity.object, content: "changed" } } })));
    await assert.rejects(query(Buffer.from('{"origin":"local",' + bytes.toString().slice(1))), /duplicate JSON/);
    assert.equal(observations, 0);
    for (const [state, expected] of [["opted-in", "public"], ["opted-out", "not-public"],
      ["acl-missing", "unavailable"], ["membership-withdrawn", "unavailable"], ["opted-in", "public"]]) {
      sourceState = state!;
      assert.equal(await query(), expected);
    }
    for (mode of ["replay", "expiry", "digest", "auth", "audience", "scope", "duplicate", "partial", "oversized", "redirect"]) {
      await assert.rejects(query());
    }
    mode = "timeout";
    await assert.rejects(query(bytes, header, 500), { name: "AbortError" });
    assert.equal(observations, 16);
    console.log(JSON.stringify({ managedSourceHttps: "simulated-provider", requests: observations,
      rejectedLocally: 4, rejectedResponses: 11, freshDecisions: 5, elapsedMs: Date.now() - start }));
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server!.close(() => resolve()));
    }
    await rm(dir, { recursive: true, force: true });
  }
}
