import { isIP } from "node:net";

/**
 * The FEP-e3e9 storage endpoint the sidecar may publish on actor documents.
 *
 * ACTIVITYPODS_URL is how the sidecar reaches the pod backend, which in a
 * deployment is usually a private address (on Railway,
 * http://pod-backend.railway.internal:3000). Publishing it tells every remote
 * server about internal topology and points storage clients at an address
 * they cannot reach. So the endpoint is, in order:
 *   1. ACTIVITYPODS_PUBLIC_URL when it is an https URL;
 *   2. ACTIVITYPODS_URL when it is itself a public https URL;
 *   3. nothing: the storage service is left off actor documents.
 */
export function resolvePublicStorageEndpoint(
  activityPodsUrl: string | undefined,
  explicitPublicUrl: string | undefined,
): string | null {
  const explicit = parsePublicHttpsUrl(explicitPublicUrl, { requirePublicHost: false });
  if (explicit) return explicit;
  return parsePublicHttpsUrl(activityPodsUrl, { requirePublicHost: true });
}

function parsePublicHttpsUrl(
  value: string | undefined,
  options: { requirePublicHost: boolean },
): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (options.requirePublicHost && !looksLikePublicHostname(url.hostname)) return null;
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

const INTERNAL_SUFFIXES = [
  ".internal",
  ".local",
  ".localhost",
  ".localdomain",
  ".lan",
  ".home.arpa",
  ".svc",
  ".cluster.local",
  ".test",
  ".invalid",
];

function looksLikePublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || !host.includes(".")) return false;
  // An IP literal is never a deployment's public storage name.
  if (isIP(host) !== 0) return false;
  return !INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}
