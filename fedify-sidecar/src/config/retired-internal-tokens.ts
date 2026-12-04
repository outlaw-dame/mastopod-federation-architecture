import { createHash } from "node:crypto";

/**
 * Internal tokens that were once published in the ActivityPods or sidecar
 * repositories. A process configured with one refuses to start, so a
 * deployment that skipped rotation fails loudly instead of sending or
 * accepting a public credential. Only SHA-256 fingerprints are kept here,
 * never the values. The ActivityPods backend keeps the same list in
 * pod-provider/backend/lib/internal-bearer-token.js.
 */
const RETIRED_TOKEN_SHA256 = new Set<string>([
  // ACTIVITYPODS_TOKEN default formerly hardcoded in scripts and the signing service
  "140ed99acb64359add31a7dd01a21551f7271dec168ef8aeb3145abcd74b0b1f",
  // SIDECAR_TOKEN formerly committed in activity-pods pod-provider/backend/.env
  "af4437690c2abab30fd8417be94d7fe676874fcdeddff38b2f829136116a8313",
  // SIGNING_API_TOKEN formerly committed in activity-pods pod-provider/backend/.env
  "bba9af837e7322ac062d8837b2880a1706c64418f66482c94698068162d6999e",
  // SIDECAR_TOKEN default formerly hardcoded in the local start scripts
  "aa0acbed4d44e4ff9fee9b2d8a19285951bee9fb20c7a222caafb8ec2c4a63e7",
  // ACTIVITYPODS_TOKEN default formerly shipped in .env.local.example and dev scripts
  "0cd48eed49739dfdd99efaef37d251aae5a80866e5954763c6597943fff5ce9b",
  // ATPROTO_SYNC_SECRET_KEY built-in development value formerly in the ActivityPods backend
  "157ced771bacbc81552168d82355be8b1a50481d72eede6c924983c8b25e2f89",
  // OAUTH_SESSION_SECRET built-in development value formerly in the ActivityPods backend
  "757325f8edabc655641b3b45f38449804ad9f28915f0745cbec50e96bf226a70",
]);

/** Every variable that can carry an internal service-to-service token. */
export const INTERNAL_TOKEN_ENV_NAMES = Object.freeze([
  "ACTIVITYPODS_TOKEN",
  "SIDECAR_TOKEN",
  "INTERNAL_API_TOKEN",
  "SIGNING_API_TOKEN",
  "INTERNAL_IDENTITY_BEARER_TOKEN",
  "MEDIA_PIPELINE_TOKEN",
  "ACTIVITYPODS_MEDIA_SOURCE_TOKEN",
]);

export function isRetiredInternalToken(value: string | undefined | null): boolean {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return false;
  return RETIRED_TOKEN_SHA256.has(createHash("sha256").update(trimmed, "utf8").digest("hex"));
}

/** Throws, naming the variable, when any internal token variable holds a retired value. */
export function assertNoRetiredInternalTokens(
  env: Record<string, string | undefined> = process.env,
  names: readonly string[] = INTERNAL_TOKEN_ENV_NAMES,
): void {
  for (const name of names) {
    if (isRetiredInternalToken(env[name])) {
      throw new Error(
        `${name} is set to a value that was published in this project's repositories. ` +
          "Generate a new one (openssl rand -hex 32) and set it on the sidecar and the ActivityPods backend.",
      );
    }
  }
}
