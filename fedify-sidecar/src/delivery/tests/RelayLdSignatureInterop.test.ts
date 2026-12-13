/**
 * What ActivityPods signs for relays (RsaSignature2017, pod-provider/backend/lib/ld-signature.mts) must verify
 * with an independent implementation. Fedify's verifier follows Mastodon's algorithm, so this fixture, signed by
 * ActivityPods with a throwaway key, is checked with it, and a changed copy must fail.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyJsonLd } from "@fedify/fedify";
import { getDocumentLoader } from "@fedify/vocab-runtime";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/activitypods-rsasignature2017.json", import.meta.url), "utf8"),
) as { publicKeyPem: string; activity: Record<string, any> };

const ALICE = "https://pod.example/alice";
const actor = {
  "@context": ["https://www.w3.org/ns/activitystreams", "https://w3id.org/security/v1"],
  id: ALICE,
  type: "Person",
  inbox: `${ALICE}/inbox`,
  publicKey: { id: `${ALICE}#main-key`, owner: ALICE, publicKeyPem: fixture.publicKeyPem },
};
const contextLoader = getDocumentLoader();
const documentLoader = async (url: string) => {
  if (url === ALICE || url.startsWith(`${ALICE}#`)) return { contextUrl: null, documentUrl: url, document: actor };
  throw new Error(`no network in tests: ${url}`);
};

describe("RsaSignature2017 made by ActivityPods", () => {
  it("verifies with Fedify", async () => {
    expect(fixture.activity["signature"]?.type).toBe("RsaSignature2017");
    await expect(verifyJsonLd(fixture.activity, { documentLoader, contextLoader })).resolves.toBe(true);
  });

  it("fails once the post is changed", async () => {
    const changed = {
      ...fixture.activity,
      object: { ...fixture.activity["object"], content: "<p>Something else</p>" },
    };
    await expect(verifyJsonLd(changed, { documentLoader, contextLoader })).resolves.toBe(false);
  });
});
