/**
 * Outbound HTTP for content named by posts (link previews, the pages and
 * profiles they point at): only public addresses, checked at connect time.
 *
 * The same rules as the media pipeline's SSRF guard
 * (media-pipeline-sidecar/src/security/ssrfGuard.ts):
 *  - http(s) only, no userinfo, no internal or single-label host names;
 *  - every address a name resolves to must be public unicast, checked inside
 *    the socket's own lookup, so the address checked is the address dialled
 *    (DNS rebinding can't swap it);
 *  - redirects are followed by hand, at most MAX_REDIRECTS, and every hop is
 *    checked again;
 *  - bounded time and bytes.
 */
import dns from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import net from "node:net";
import { Agent, request } from "undici";

const BLOCKED_HOSTNAMES = new Set(["localhost", "localhost.localdomain", "metadata.google.internal", "metadata"]);
const BLOCKED_HOSTNAME_SUFFIXES = [".internal", ".local", ".localhost", ".localdomain", ".home.arpa", ".intranet", ".corp", ".lan"];

// Separate lists: a BlockList also matches IPv4 addresses against IPv6 rules.
const BLOCKED_V4 = new net.BlockList();
const BLOCKED_V6 = new net.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) BLOCKED_V4.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 96], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) BLOCKED_V6.addSubnet(network, prefix, "ipv6");

export const MAX_REDIRECTS = 3;

/** Tests and local development only: lets fetches reach private addresses. */
function privateFetchesAllowed(): boolean {
  return process.env["ALLOW_PRIVATE_PREVIEW_FETCHES"] === "1";
}

/** True only for a public unicast address. */
export function isPublicAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return !BLOCKED_V4.check(ip, "ipv4");
  if (family === 6) return !BLOCKED_V6.check(ip, "ipv6");
  return false;
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function hostnameAllowed(hostname: string): boolean {
  const host = stripBrackets(hostname.trim().toLowerCase()).replace(/\.$/, "");
  if (!host) return false;
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
  if (net.isIP(host)) return isPublicAddress(host);
  // A bare single-label name resolves through search domains to internal hosts.
  return host.includes(".");
}

/**
 * The URL when it is http(s), has no userinfo and names an allowed host
 * (literal addresses must be public). Names are resolved at connect time.
 */
export function parsePublicHttpUrl(value: string | null | undefined): URL | null {
  if (!value || value.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
  if (!privateFetchesAllowed() && !hostnameAllowed(url.hostname)) return null;
  return url;
}

/** Like parsePublicHttpUrl, and also resolves the name now: for URLs we hand on to others to fetch. */
export async function isPublicHttpUrl(value: string | null | undefined, resolve: Resolver = defaultResolve): Promise<boolean> {
  const url = parsePublicHttpUrl(value);
  if (!url) return false;
  if (privateFetchesAllowed()) return true;
  const host = stripBrackets(url.hostname.toLowerCase()).replace(/\.$/, "");
  if (net.isIP(host)) return isPublicAddress(host);
  try {
    const answers = await resolve(host);
    return answers.length > 0 && answers.every((answer) => isPublicAddress(answer.address));
  } catch {
    return false;
  }
}

type Resolver = (hostname: string) => Promise<LookupAddress[]>;
type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;
const defaultResolve: Resolver = (hostname) => dns.lookup(hostname, { all: true, verbatim: true });

/** A socket lookup that refuses any non-public answer (all answers must be public). */
export function createSafeLookup(resolve: Resolver = defaultResolve) {
  return (hostname: string, options: { all?: boolean } | number | undefined, callback: LookupCallback): void => {
    const all = typeof options === "object" && options !== null && options.all === true;
    const host = stripBrackets(String(hostname).toLowerCase());
    if (!hostnameAllowed(host)) {
      callback(Object.assign(new Error(`Blocked host: ${host}`), { code: "ESSRFBLOCKED" }), all ? [] : "", 0);
      return;
    }
    const literal = net.isIP(host);
    (literal ? Promise.resolve([{ address: host, family: literal }]) : resolve(host))
      .then((list) => {
        if (list.length === 0) throw Object.assign(new Error("Unable to resolve host"), { code: "ENOTFOUND" });
        for (const answer of list) {
          if (!isPublicAddress(answer.address)) {
            throw Object.assign(new Error(`Blocked non-public address: ${answer.address}`), { code: "ESSRFBLOCKED" });
          }
        }
        if (all) callback(null, list);
        else callback(null, list[0]!.address, list[0]!.family);
      })
      .catch((error: NodeJS.ErrnoException) => callback(error, all ? [] : "", 0));
  };
}

let sharedDispatcher: Agent | null = null;
/** The shared connection pool whose sockets only reach public addresses. */
export function publicDispatcher(): Agent {
  sharedDispatcher ??= new Agent({
    connect: { lookup: createSafeLookup() as never, timeout: 4_000 },
    connections: 32,
    pipelining: 0,
  });
  return sharedDispatcher;
}

export interface SafeGetOptions {
  headers?: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  maxRedirects?: number;
  /** Asked before each hop is requested, the first included; false stops the fetch. */
  allowHop?: (url: URL) => Promise<boolean>;
}

export interface SafeGetResult {
  statusCode: number;
  contentType: string;
  /** The Link header, which says where a list goes on; empty when there is none. */
  link: string;
  /** The URL that answered, after redirects. */
  url: URL;
  body: Buffer;
  /** True when the body was cut at maxBytes. */
  truncated: boolean;
}

/**
 * GET a public URL. Follows up to maxRedirects redirects, checking every hop.
 * Returns null when any hop is refused, fails or times out.
 */
export async function safeGet(rawUrl: string, options: SafeGetOptions): Promise<SafeGetResult | null> {
  let url = parsePublicHttpUrl(rawUrl);
  // The fetch budget is for fetching: time spent in allowHop (a safety
  // lookup) is added back, so a slow but clean answer doesn't use it up.
  let deadline = Date.now() + options.timeoutMs;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  for (let hop = 0; url && hop <= maxRedirects; hop += 1) {
    if (options.allowHop) {
      const checkStarted = Date.now();
      const allowed = await options.allowHop(url);
      deadline += Date.now() - checkStarted;
      if (!allowed) return null;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    let response;
    try {
      response = await request(url, {
        method: "GET",
        headers: options.headers,
        headersTimeout: remaining,
        bodyTimeout: remaining,
        ...(privateFetchesAllowed() ? {} : { dispatcher: publicDispatcher() }),
      });
    } catch {
      return null;
    }
    const { statusCode, headers, body } = response;
    if (statusCode >= 300 && statusCode < 400) {
      await body.dump().catch(() => undefined);
      const location = typeof headers["location"] === "string" ? headers["location"] : null;
      if (!location) return null;
      try {
        url = parsePublicHttpUrl(new URL(location, url).toString());
      } catch {
        return null;
      }
      continue;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    try {
      for await (const chunk of body) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        const room = options.maxBytes - total;
        chunks.push(buffer.length > room ? buffer.subarray(0, room) : buffer);
        total += Math.min(buffer.length, room);
        if (total >= options.maxBytes) {
          truncated = true;
          break;
        }
      }
    } catch {
      return null;
    } finally {
      body.destroy();
    }
    return {
      statusCode,
      contentType: typeof headers["content-type"] === "string" ? headers["content-type"] : "",
      link: [headers["link"] ?? []].flat().join(", "),
      url,
      body: Buffer.concat(chunks),
      truncated,
    };
  }
  return null;
}
