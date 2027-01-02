/**
 * Startup check for forwarding relay-delivered content to Memory's AP ingress
 * webhook (MEMORY_AP_WEBHOOK_URL, authenticated by AP_BRIDGE_SECRET as the
 * X-Bridge-Secret header).
 *
 * Forwarding is enabled only when the secret is at least 32 characters and
 * the URL is https, or plain http to a host that never leaves the machine or
 * the private network (*.railway.internal, localhost, loopback). Otherwise
 * it stays off and a clear error is logged; the sidecar still starts.
 * An empty secret used to be sent as an empty X-Bridge-Secret header.
 */

export const MIN_AP_BRIDGE_SECRET_LENGTH = 32;

export type MemoryApWebhookConfig =
  | { enabled: true; url: string; secret: string }
  | { enabled: false; reason: string | null };

function isLoopbackOrInternalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".railway.internal")) return true;
  if (host === "::1") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(host);
}

export function resolveMemoryApWebhookConfig(env: {
  MEMORY_AP_WEBHOOK_URL?: string | undefined;
  AP_BRIDGE_SECRET?: string | undefined;
}): MemoryApWebhookConfig {
  const rawUrl = env.MEMORY_AP_WEBHOOK_URL?.trim() ?? "";
  if (!rawUrl) return { enabled: false, reason: null };

  const secret = env.AP_BRIDGE_SECRET ?? "";
  if (secret.trim().length < MIN_AP_BRIDGE_SECRET_LENGTH) {
    return {
      enabled: false,
      reason: secret.length === 0
        ? "AP_BRIDGE_SECRET is not set"
        : `AP_BRIDGE_SECRET is shorter than ${MIN_AP_BRIDGE_SECRET_LENGTH} characters`,
    };
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { enabled: false, reason: "MEMORY_AP_WEBHOOK_URL is not a valid URL" };
  }
  if (url.username || url.password) {
    return { enabled: false, reason: "MEMORY_AP_WEBHOOK_URL must not contain credentials" };
  }
  if (url.protocol === "https:") return { enabled: true, url: url.toString(), secret };
  if (url.protocol === "http:" && isLoopbackOrInternalHost(url.hostname)) {
    return { enabled: true, url: url.toString(), secret };
  }
  return {
    enabled: false,
    reason: "MEMORY_AP_WEBHOOK_URL must be https (plain http only to *.railway.internal, localhost or loopback)",
  };
}
