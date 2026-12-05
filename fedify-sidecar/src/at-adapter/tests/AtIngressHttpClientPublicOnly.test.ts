/**
 * Addresses named by firehose frames (did:web hosts, PDS endpoints) must not
 * reach the sidecar's own network.
 */
import { afterEach, describe, expect, it } from "vitest";
import { AtIngressHttpClient } from "../ingress/AtIngressHttpClient.js";
import { HttpAtIdentityResolver } from "../ingress/HttpAtIdentityResolver.js";

const saved = process.env["ALLOW_PRIVATE_PREVIEW_FETCHES"];
afterEach(() => {
  if (saved === undefined) delete process.env["ALLOW_PRIVATE_PREVIEW_FETCHES"];
  else process.env["ALLOW_PRIVATE_PREVIEW_FETCHES"] = saved;
});

describe("AtIngressHttpClient without an injected fetch", () => {
  it("refuses private, loopback and internal addresses before connecting, without retrying", async () => {
    delete process.env["ALLOW_PRIVATE_PREVIEW_FETCHES"];
    const client = new AtIngressHttpClient({ maxAttempts: 3, timeoutMs: 1_000 });
    for (const url of [
      "http://127.0.0.1:6379/.well-known/did.json",
      "http://localhost:3000/.well-known/did.json",
      "https://10.0.0.5/xrpc/com.atproto.sync.getLatestCommit",
      "https://[::1]/x",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/x",
    ]) {
      await expect(client.requestJson(url)).rejects.toMatchObject({ code: "BLOCKED_ADDRESS", retryable: false });
    }
  });

  it("keeps a did:web document on the sidecar's own network out of reach", async () => {
    delete process.env["ALLOW_PRIVATE_PREVIEW_FETCHES"];
    const resolver = new HttpAtIdentityResolver({ maxAttempts: 1, timeoutMs: 1_000 });
    await expect(resolver.resolveDocument("did:web:localhost%3A6379")).rejects.toMatchObject({ code: "BLOCKED_ADDRESS" });
  });
});
