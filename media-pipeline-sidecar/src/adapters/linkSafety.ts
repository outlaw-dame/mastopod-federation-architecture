/**
 * Link safety: is a link a known malware, phishing or unwanted-software page?
 *
 * Asks Google by hash prefix, never by URL: each link is canonicalized, turned
 * into its host-suffix / path-prefix expressions, and only the first 4 bytes
 * of each expression's SHA-256 leave this server. The answer (full hashes and
 * how long to keep them) is compared and cached here, as Google's
 * Real-Time Mode describes, so most links are answered from the cache.
 *
 * Two interchangeable providers, chosen by a setting:
 *  - "safe-browsing": Google Safe Browsing v5 hashes.search. Free, for
 *    non-commercial use only.
 *  - "web-risk": Google Cloud Web Risk v1 hashes.search, the commercial
 *    service. Same canonicalization and hashing.
 *
 * A positive answer is never kept longer than 30 minutes (the Safe Browsing
 * terms: no warning on data older than that), and a warning shown to people
 * must be hedged ("may be", "suspected") and say "Advisory provided by Google"
 * (see ADVISORY).
 *
 * Canonicalization follows https://developers.google.com/safe-browsing/reference/URLs.and.Hashing
 * (v4's test examples hold). v5 forms host suffixes from the eTLD+1 (by the
 * Public Suffix List) plus up to four more labels; without carrying that
 * list, every suffix of two labels up to MAX_SUFFIX_LABELS is checked, which
 * covers v5's for any public suffix of up to five labels. The extra suffixes
 * cost a few more 4-byte prefixes, never a false match: a match is on the
 * full hash of a suffix Google lists.
 *
 * This file is self-contained (node built-ins only) and kept identical in
 * fedify-sidecar and media-pipeline-sidecar; a fast check compares the two.
 */
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute } from "node:path";
import { domainToASCII } from "node:url";

// ---------------------------------------------------------------------------
// Canonicalization
// ---------------------------------------------------------------------------

export interface CanonicalUrl {
  scheme: string;
  /** Escaped canonical host. */
  host: string;
  /** Escaped canonical path, starting with "/". */
  path: string;
  /** Escaped query, when the URL had a "?" (possibly empty). */
  query: string | null;
  /** The whole canonical URL. */
  url: string;
  isIp: boolean;
}

const MAX_URL_LENGTH = 8192;

/** Each UTF-16 code unit of a "byte string" is one byte (0-255). */
function toByteString(value: string): string {
  return Buffer.from(value, "utf8").toString("latin1");
}

function isHex(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

/**
 * Percent-unescapes until no escape is left, as Google's canonicalization
 * requires, in one pass: each decoded byte is pushed onto the output, and if
 * the last three output bytes then form "%XX" they are decoded in turn. That
 * reaches the same fixed point as repeated rounds ("%2525" -> "%25" -> "%"),
 * in linear time, so no input within MAX_URL_LENGTH is left half-decoded.
 */
function unescapeFully(bytes: string): string {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i += 1) {
    out.push(bytes.charCodeAt(i));
    while (out.length >= 3) {
      const n = out.length;
      if (out[n - 3] !== 37 || !isHex(out[n - 2]!) || !isHex(out[n - 1]!)) break;
      const value = parseInt(String.fromCharCode(out[n - 2]!, out[n - 1]!), 16);
      out.length = n - 3;
      out.push(value);
    }
  }
  let result = "";
  for (let i = 0; i < out.length; i += 4096) result += String.fromCharCode(...out.slice(i, i + 4096));
  return result;
}

/** Escapes every byte <= 32, >= 127, "#" or "%", with uppercase hex. */
function escapeBytes(bytes: string): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const code = bytes.charCodeAt(i);
    out += code <= 32 || code >= 127 || code === 35 || code === 37 ? `%${code.toString(16).toUpperCase().padStart(2, "0")}` : bytes[i];
  }
  return out;
}

/** inet_aton: 1-4 parts, each decimal, octal (leading 0) or hex (0x); the last part fills the rest. */
function parseIpv4(host: string): string | null {
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const values: number[] = [];
  for (const part of parts) {
    let value: number;
    if (/^0x[0-9a-f]*$/i.test(part)) value = part.length === 2 ? 0 : parseInt(part.slice(2), 16);
    else if (/^0[0-7]*$/.test(part)) value = parseInt(part, 8);
    else if (/^[1-9][0-9]*$/.test(part)) value = parseInt(part, 10);
    else return null;
    if (!Number.isSafeInteger(value)) return null;
    values.push(value);
  }
  const last = values.pop() as number;
  if (values.some((value) => value > 255)) return null;
  const lastBytes = 4 - values.length;
  if (last >= 2 ** (8 * lastBytes)) return null;
  const bytes = [...values];
  for (let i = lastBytes - 1; i >= 0; i -= 1) bytes.push(Math.floor(last / 2 ** (8 * i)) % 256);
  return bytes.join(".");
}

function parseIpv6Hextets(inner: string): number[] | null {
  let text = inner;
  let tail: number[] = [];
  const v4 = /:(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const parts = v4[1]!.split(".").map(Number);
    if (parts.some((part) => part > 255)) return null;
    tail = [parts[0]! * 256 + parts[1]!, parts[2]! * 256 + parts[3]!];
    // Keep the ":" before the dotted part only when it closes a "::".
    text = text.slice(0, v4.index + 1);
    if (!text.endsWith("::")) text = text.slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const read = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const group of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };
  const head = read(halves[0]!);
  const rest = halves.length === 2 ? read(halves[1]!) : [];
  if (!head || !rest) return null;
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1 && known !== 8) return null;
  if (halves.length === 2 && known > 7) return null;
  return [...head, ...new Array(8 - known).fill(0), ...rest, ...tail];
}

function formatIpv6(hextets: number[]): string {
  // Longest run of zero groups (length >= 2) becomes "::".
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8; ) {
    if (hextets[i] !== 0) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < 8 && hextets[j] === 0) j += 1;
    if (j - i > bestLength && j - i >= 2) {
      bestStart = i;
      bestLength = j - i;
    }
    i = j;
  }
  const groups = hextets.map((value) => value.toString(16));
  if (bestStart < 0) return groups.join(":");
  return `${groups.slice(0, bestStart).join(":")}::${groups.slice(bestStart + bestLength).join(":")}`;
}

/** "[...]" IPv6 host: compressed, or IPv4 for IPv4-mapped and NAT64 (64:ff9b::/96) addresses. */
function canonicalIpv6(host: string): string | null {
  const hextets = parseIpv6Hextets(host.slice(1, -1));
  if (!hextets) return null;
  const embeddedV4 = () => `${hextets[6]! >> 8}.${hextets[6]! & 255}.${hextets[7]! >> 8}.${hextets[7]! & 255}`;
  if (hextets.slice(0, 5).every((value) => value === 0) && hextets[5] === 0xffff) return embeddedV4();
  if (hextets[0] === 0x64 && hextets[1] === 0xff9b && hextets.slice(2, 6).every((value) => value === 0)) return embeddedV4();
  return `[${formatIpv6(hextets)}]`;
}

function canonicalHost(rawHost: string): { host: string; isIp: boolean } | null {
  let host = rawHost;
  if (host.startsWith("[") && host.endsWith("]")) {
    const ip = canonicalIpv6(host.replace(/[A-Z]/g, (letter) => letter.toLowerCase()));
    if (!ip) return null;
    return { host: ip, isIp: true };
  }
  // An internationalized name is checked in its ASCII (Punycode) form. This
  // comes first, as Google specifies: the conversion maps ideographic and
  // fullwidth dots (U+3002, U+FF0E, U+FF61) and digits to ASCII, so the dot
  // and IPv4 rules below see what a browser would.
  if (/[\u0080-ÿ]/.test(host)) {
    const decoded = Buffer.from(host, "latin1").toString("utf8");
    if (!decoded.includes("�")) {
      const ascii = domainToASCII(decoded) || domainToASCII(decoded.replace(/[.\u3002\uFF0E\uFF61]+/g, ".").replace(/^\.|\.$/g, ""));
      if (ascii) host = ascii;
    }
  }
  host = host.replace(/^\.+|\.+$/g, "").replace(/\.{2,}/g, ".");
  if (!host) return null;
  const v4 = parseIpv4(host);
  if (v4) return { host: v4, isIp: true };
  // ASCII only: the host is a byte string, and lowercasing a byte >= 0x80
  // as a character would change it.
  return { host: host.replace(/[A-Z]/g, (letter) => letter.toLowerCase()), isIp: false };
}

function canonicalPath(rawPath: string): string {
  const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const segments = path.split("/").slice(1);
  const out: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") out.pop();
    else out.push(segment);
  }
  const last = segments[segments.length - 1];
  const directory = last === "" || last === "." || last === "..";
  if (out.length === 0) return "/";
  return `/${out.join("/")}${directory ? "/" : ""}`;
}

/** "." and ".." as a browser reads them in a path: "%2e" counts as a dot. */
const BROWSER_DOT = /^(?:\.|%2e)$/i;
const BROWSER_DOT_DOT = /^(?:\.|%2e)(?:\.|%2e)$/i;

/** The path a browser requests, with its dot segments resolved as written. */
function browserPath(rawPath: string): string {
  if (rawPath === "") return "/";
  const segments = rawPath.split("/").slice(1);
  const out: string[] = [];
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (BROWSER_DOT_DOT.test(segment)) {
      out.pop();
      if (last) out.push("");
    } else if (BROWSER_DOT.test(segment)) {
      if (last) out.push("");
    } else {
      out.push(segment);
    }
  });
  return `/${out.join("/")}`;
}

/** The canonical form of an http(s) URL, or null for anything else. */
export function canonicalizeUrl(input: string): CanonicalUrl | null {
  if (typeof input !== "string" || input.length > MAX_URL_LENGTH) return null;
  // As browsers do: leading and trailing C0 controls and spaces go, and so
  // does every tab, CR and LF.
  let bytes = toByteString(input)
    .replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "")
    .replace(/[\t\r\n]/g, "");
  const hash = bytes.indexOf("#");
  if (hash >= 0) bytes = bytes.slice(0, hash);

  // Read the link as a browser would, so the host checked is the host visited.
  // For http(s) a browser takes any run of "/" or "\" after the scheme
  // ("https:evil.example", "https:\\evil.example") and reads "\" as "/"
  // before the query ("https://evil.example\@good.example/" goes to
  // evil.example). "host:port/..." without a scheme is a web link too.
  let scheme = "http";
  // An explicit http(s) scheme counts whatever follows it ("https:123.example");
  // any other "word:" not followed by a digit is another scheme, while
  // "host:8080/..." is a schemeless web link with a port.
  const schemeMatch = /^(https?):/i.exec(bytes) ?? /^([a-zA-Z][a-zA-Z0-9+.-]*):(?!\d)/.exec(bytes);
  if (schemeMatch) {
    scheme = schemeMatch[1]!.toLowerCase();
    if (scheme !== "http" && scheme !== "https") return null; // mailto:, javascript:, data: and the like
    bytes = bytes.slice(schemeMatch[0].length).replace(/^[\\/]+/, "");
  }
  const question = bytes.indexOf("?");
  bytes =
    question < 0
      ? bytes.replace(/\\/g, "/")
      : `${bytes.slice(0, question).replace(/\\/g, "/")}${bytes.slice(question)}`;

  // The authority ends, and userinfo and port come off, at the delimiters a
  // browser sees, before anything is unescaped: "https://safe.example%2f@evil.example/"
  // goes to evil.example. Only then are the host and the path unescaped.
  const authorityEnd = bytes.search(/[/?]/);
  let authority = authorityEnd < 0 ? bytes : bytes.slice(0, authorityEnd);
  const remainder = authorityEnd < 0 ? "" : bytes.slice(authorityEnd);
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = authority.slice(at + 1);
  let rawHost = authority;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 0) return null;
    rawHost = authority.slice(0, close + 1);
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon >= 0) rawHost = authority.slice(0, colon);
  }
  rawHost = unescapeFully(rawHost);
  // A browser refuses a host that decodes to a delimiter; so do we.
  if (/[/?@\\]/.test(rawHost) || (!rawHost.startsWith("[") && rawHost.includes(":"))) return null;
  const host = canonicalHost(rawHost);
  if (!host) return null;

  // Path and query also split at the "?" a browser sees, and the browser's
  // own dot-segment rules run on the path as written, before Google's
  // unescaping: "/a%3fb/../c" goes to "/c", so "/c" is what's checked.
  let rawPath = remainder;
  let rawQuery: string | null = null;
  const queryStart = remainder.indexOf("?");
  if (queryStart >= 0) {
    rawPath = remainder.slice(0, queryStart);
    rawQuery = remainder.slice(queryStart + 1);
  }
  const escapedHost = escapeBytes(host.host);
  const path = escapeBytes(canonicalPath(unescapeFully(browserPath(rawPath))));
  const query = rawQuery === null ? null : escapeBytes(unescapeFully(rawQuery));
  return {
    scheme,
    host: escapedHost,
    path,
    query,
    isIp: host.isIp,
    url: `${scheme}://${escapedHost}${path}${query === null ? "" : `?${query}`}`,
  };
}

// ---------------------------------------------------------------------------
// Expressions and hashes
// ---------------------------------------------------------------------------

/** Longest host suffix checked: an eTLD+1 of up to 6 labels plus 4 more (v5). */
const MAX_SUFFIX_LABELS = 10;

/** Host-suffix / path-prefix expressions, most specific first. */
export function urlExpressions(canonical: CanonicalUrl): string[] {
  const hosts = [canonical.host];
  if (!canonical.isIp) {
    const components = canonical.host.split(".");
    for (let count = Math.min(MAX_SUFFIX_LABELS, components.length - 1); count >= 2; count -= 1) {
      const suffix = components.slice(-count).join(".");
      if (!hosts.includes(suffix)) hosts.push(suffix);
    }
  }
  const paths: string[] = [];
  const add = (path: string) => {
    if (!paths.includes(path)) paths.push(path);
  };
  if (canonical.query !== null) add(`${canonical.path}?${canonical.query}`);
  add(canonical.path);
  const directories = canonical.path.split("/").slice(1, -1);
  let prefix = "/";
  add(prefix);
  for (const directory of directories.slice(0, 3)) {
    prefix += `${directory}/`;
    add(prefix);
  }
  return hosts.flatMap((host) => paths.map((path) => `${host}${path}`));
}

export function sha256(expression: string): Buffer {
  return createHash("sha256").update(Buffer.from(expression, "latin1")).digest();
}

// ---------------------------------------------------------------------------
// Verdicts, cache and providers
// ---------------------------------------------------------------------------

export type LinkThreat = "MALWARE" | "SOCIAL_ENGINEERING" | "UNWANTED_SOFTWARE" | "POTENTIALLY_HARMFUL_APPLICATION";
export type LinkSafetyProvider = "safe-browsing" | "web-risk" | "local-phishing";

export interface LinkVerdict {
  /** "unknown": not an http(s) link, no key, or the provider couldn't answer. */
  verdict: "safe" | "unsafe" | "unknown";
  threats: LinkThreat[];
  reason?: "not-http" | "no-key" | "provider-error" | "snapshot-unavailable" | "not-listed";
}

/** What a warning shown to people must carry (Safe Browsing's user-warning rules). */
export const ADVISORY = {
  text: "Advisory provided by Google",
  url: "https://developers.google.com/safe-browsing/v4/advisory",
} as const;

export const LOCAL_PHISHING_ADVISORY = {
  text: "Advisory based on Phishing.Database",
  url: "https://github.com/Phishing-Database/Phishing.Database",
} as const;

const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_SNAPSHOT_ENTRIES = 100_000;
const MAX_SNAPSHOT_AGE_MS = 24 * 60 * 60_000;
const SNAPSHOT_RELOAD_MS = 60_000;

// Exact browser URL identity, not Google's host/path suffix expressions.
// No domain-wide inference, URL fetching, DNS or transmission of user URLs.
export function localPhishingUrlHash(input: string): string | null {
  if (typeof input !== "string" || input.length > MAX_URL_LENGTH) return null;
  try {
    const url = new URL(input);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    url.hash = "";
    return createHash("sha256").update(url.href, "utf8").digest("hex");
  } catch { return null; }
}

type PhishingSnapshot = { createdAt: number; expiresAt: number; hashes: Set<string> };

/** A bounded, operator-supplied offline snapshot. Retain a fresh verified
 * snapshot on reload error, never use it past its explicit expiry. */
class LocalPhishingSnapshot {
  private current: PhishingSnapshot | undefined;
  private nextRead = -Infinity;
  private loading: Promise<void> | undefined;
  constructor(private readonly path: string, private readonly now: () => number) {}

  async check(input: string): Promise<LinkVerdict> {
    const hash = localPhishingUrlHash(input);
    if (!hash) return { verdict: "unknown", threats: [], reason: "not-http" };
    if (!this.loading && this.now() >= this.nextRead) {
      this.nextRead = this.now() + SNAPSHOT_RELOAD_MS;
      this.loading = this.reload().catch(() => undefined).finally(() => { this.loading = undefined; });
    }
    if (this.loading) await this.loading;
    const snapshot = this.current;
    if (!snapshot || this.now() >= snapshot.expiresAt || this.now() < snapshot.createdAt)
      return { verdict: "unknown", threats: [], reason: "snapshot-unavailable" };
    return snapshot.hashes.has(hash)
      ? { verdict: "unsafe", threats: ["SOCIAL_ENGINEERING"] }
      : { verdict: "unknown", threats: [], reason: "not-listed" };
  }
  private async reload(): Promise<void> {
    const handle = await open(this.path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > MAX_SNAPSHOT_BYTES) throw Error("Invalid phishing snapshot size");
      const bytes = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== stat.size) throw Error("Phishing snapshot changed during read");
      const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset))) as Record<string, unknown>;
      const createdAt = parsed["createdAt"], expiresAt = parsed["expiresAt"], hashes = parsed["hashes"];
      if (parsed["version"] !== 1 || parsed["source"] !== "Phishing.Database" ||
          typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) ||
          typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) ||
          createdAt > this.now() || expiresAt <= this.now() || expiresAt <= createdAt ||
          expiresAt - createdAt > MAX_SNAPSHOT_AGE_MS ||
          (this.current && createdAt < this.current.createdAt) ||
          !Array.isArray(hashes) || hashes.length === 0 || hashes.length > MAX_SNAPSHOT_ENTRIES ||
          hashes.some(hash => typeof hash !== "string" || !/^[0-9a-f]{64}$/u.test(hash)))
        throw Error("Invalid phishing snapshot");
      const nextHashes = new Set(hashes as string[]);
      if (nextHashes.size !== hashes.length) throw Error("Duplicate phishing snapshot hashes");
      // A publication timestamp identifies an immutable source generation.
      // Do not extend its expiry or replace its contents on a same-generation reload.
      if (this.current && createdAt === this.current.createdAt) {
        if (expiresAt !== this.current.expiresAt || nextHashes.size !== this.current.hashes.size ||
            [...nextHashes].some(hash => !this.current!.hashes.has(hash)))
          throw Error("Conflicting phishing snapshot generation");
        return;
      }
      this.current = { createdAt, expiresAt, hashes: nextHashes };
    } finally { await handle.close(); }
  }
}

const KNOWN_THREATS = new Set<LinkThreat>(["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE", "POTENTIALLY_HARMFUL_APPLICATION"]);
const WEB_RISK_THREATS: LinkThreat[] = ["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE"];
/** No warning on Google data older than this (Safe Browsing terms). */
const MAX_POSITIVE_CACHE_MS = 30 * 60_000;
const DEFAULT_NEGATIVE_CACHE_MS = 5 * 60_000;
const MAX_NEGATIVE_CACHE_MS = 24 * 60 * 60_000;
const SAFE_BROWSING_MAX_PREFIXES = 30;
const WEB_RISK_CONCURRENCY = 8;

interface CachedMatch {
  /** Full hash, hex. */
  h: string;
  t: LinkThreat[];
}

/** Per hash prefix: the full hashes the provider listed for it (often none). */
export interface LinkSafetyCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
}

export function memoryLinkSafetyCache(maxEntries = 50_000, now: () => number = Date.now): LinkSafetyCache {
  const entries = new Map<string, { value: string; expiresAt: number }>();
  return {
    async get(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= now()) {
        entries.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(key, value, ttlMs) {
      if (ttlMs <= 0) return;
      entries.delete(key);
      entries.set(key, { value, expiresAt: now() + ttlMs });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value as string);
    },
  };
}

export interface LinkSafetyCheckerOptions {
  provider: LinkSafetyProvider;
  apiKey: string;
  localSnapshotPath?: string;
  cache?: LinkSafetyCache;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  keyPrefix?: string;
}

interface PrefixAnswer {
  matches: CachedMatch[];
  ttlMs: number;
}

function base64Url(bytes: Buffer): string {
  return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** "300s", "3.5s" -> ms. */
function durationMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  return match ? Math.round(Number(match[1]) * 1000) : null;
}

export class LinkSafetyChecker {
  public readonly provider: LinkSafetyProvider;
  private readonly localSnapshot: LocalPhishingSnapshot | undefined;
  private readonly cache: LinkSafetyCache;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly keyPrefix: string;

  public constructor(private readonly options: LinkSafetyCheckerOptions) {
    this.provider = options.provider;
    this.now = options.now ?? Date.now;
    this.localSnapshot = options.provider === "local-phishing" && options.localSnapshotPath && isAbsolute(options.localSnapshotPath)
      ? new LocalPhishingSnapshot(options.localSnapshotPath, this.now) : undefined;
    this.cache = options.cache ?? memoryLinkSafetyCache(50_000, this.now);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 2_500;
    this.keyPrefix = `${options.keyPrefix ?? "link-safety"}:${options.provider}`;
  }

  public async check(url: string): Promise<LinkVerdict> {
    if (this.provider === "local-phishing") return this.localSnapshot
      ? this.localSnapshot.check(url) : { verdict: "unknown", threats: [], reason: "snapshot-unavailable" };
    const canonical = canonicalizeUrl(url);
    if (!canonical) return { verdict: "unknown", threats: [], reason: "not-http" };
    if (!this.options.apiKey) return { verdict: "unknown", threats: [], reason: "no-key" };

    const hashes = urlExpressions(canonical).map(sha256);
    const byPrefix = new Map<string, Buffer[]>();
    for (const hash of hashes) {
      const prefix = hash.subarray(0, 4).toString("hex");
      byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), hash]);
    }

    const threats = new Set<LinkThreat>();
    const ask: string[] = [];
    const prefixes = [...byPrefix.keys()];
    const cached = await Promise.all(prefixes.map((prefix) => this.readCache(prefix)));
    prefixes.forEach((prefix, index) => {
      const matches = cached[index];
      if (matches) this.collect(matches, byPrefix.get(prefix)!, threats);
      else ask.push(prefix);
    });

    let answered = true;
    if (ask.length > 0) {
      const answers = await this.lookup(ask);
      const writes: Promise<void>[] = [];
      for (const prefix of ask) {
        const answer = answers.get(prefix);
        if (!answer) {
          answered = false;
          continue;
        }
        this.collect(answer.matches, byPrefix.get(prefix) ?? [], threats);
        writes.push(this.writeCache(prefix, answer));
      }
      await Promise.all(writes);
    }

    if (threats.size > 0) return { verdict: "unsafe", threats: [...threats].sort() };
    return answered ? { verdict: "safe", threats: [] } : { verdict: "unknown", threats: [], reason: "provider-error" };
  }

  private collect(matches: CachedMatch[], full: Buffer[], threats: Set<LinkThreat>): void {
    const wanted = new Set(full.map((hash) => hash.toString("hex")));
    for (const match of matches) {
      if (wanted.has(match.h)) for (const threat of match.t) threats.add(threat);
    }
  }

  private async readCache(prefix: string): Promise<CachedMatch[] | null> {
    try {
      const raw = await this.cache.get(`${this.keyPrefix}:${prefix}`);
      if (raw === null) return null;
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as CachedMatch[]) : null;
    } catch {
      return null;
    }
  }

  private async writeCache(prefix: string, answer: PrefixAnswer): Promise<void> {
    try {
      await this.cache.set(`${this.keyPrefix}:${prefix}`, JSON.stringify(answer.matches), answer.ttlMs);
    } catch {
      // The answer still counts for this check.
    }
  }

  /** Answers per prefix (hex); a prefix missing from the map went unanswered. */
  private async lookup(prefixes: string[]): Promise<Map<string, PrefixAnswer>> {
    const answers = new Map<string, PrefixAnswer>();
    if (this.provider === "safe-browsing") {
      for (let start = 0; start < prefixes.length; start += SAFE_BROWSING_MAX_PREFIXES) {
        const batch = prefixes.slice(start, start + SAFE_BROWSING_MAX_PREFIXES);
        for (const [prefix, answer] of await this.safeBrowsing(batch)) answers.set(prefix, answer);
      }
      return answers;
    }
    for (let start = 0; start < prefixes.length; start += WEB_RISK_CONCURRENCY) {
      const batch = prefixes.slice(start, start + WEB_RISK_CONCURRENCY);
      const results = await Promise.all(batch.map(async (prefix) => [prefix, await this.webRisk(prefix)] as const));
      for (const [prefix, answer] of results) if (answer) answers.set(prefix, answer);
    }
    return answers;
  }

  private async getJson(url: string): Promise<Record<string, unknown> | null> {
    try {
      const response = await this.fetchImpl(url, {
        headers: { "x-goog-api-key": this.options.apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        await response.arrayBuffer().catch(() => undefined);
        return null;
      }
      const parsed = (await response.json()) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  private async safeBrowsing(prefixes: string[]): Promise<Map<string, PrefixAnswer>> {
    const params = new URLSearchParams();
    for (const prefix of prefixes) params.append("hashPrefixes", base64Url(Buffer.from(prefix, "hex")));
    params.set("alt", "json");
    const body = await this.getJson(`https://safebrowsing.googleapis.com/v5/hashes:search?${params.toString()}`);
    const answers = new Map<string, PrefixAnswer>();
    if (!body) return answers;
    const matches = new Map<string, CachedMatch[]>(prefixes.map((prefix) => [prefix, []]));
    for (const entry of Array.isArray(body["fullHashes"]) ? body["fullHashes"] : []) {
      const fullHash = typeof entry?.fullHash === "string" ? Buffer.from(entry.fullHash, "base64") : null;
      if (!fullHash || fullHash.length !== 32) continue;
      const threats = new Set<LinkThreat>();
      for (const detail of Array.isArray(entry.fullHashDetails) ? entry.fullHashDetails : []) {
        const attributes: unknown[] = Array.isArray(detail?.attributes) ? detail.attributes : [];
        // Unknown or "unspecified" types and attributes void the detail; CANARY
        // is not for enforcement and FRAME_ONLY applies to frames, not links.
        if (!KNOWN_THREATS.has(detail?.threatType) || attributes.length > 0) continue;
        threats.add(detail.threatType as LinkThreat);
      }
      const prefix = fullHash.subarray(0, 4).toString("hex");
      if (threats.size > 0 && matches.has(prefix)) {
        matches.get(prefix)!.push({ h: fullHash.toString("hex"), t: [...threats].sort() });
      }
    }
    const duration = durationMs(body["cacheDuration"]) ?? DEFAULT_NEGATIVE_CACHE_MS;
    for (const [prefix, found] of matches) {
      answers.set(prefix, {
        matches: found,
        ttlMs: found.length > 0 ? Math.min(duration, MAX_POSITIVE_CACHE_MS) : Math.min(duration, MAX_NEGATIVE_CACHE_MS),
      });
    }
    return answers;
  }

  private async webRisk(prefix: string): Promise<PrefixAnswer | null> {
    const params = new URLSearchParams();
    params.set("hashPrefix", base64Url(Buffer.from(prefix, "hex")));
    for (const threat of WEB_RISK_THREATS) params.append("threatTypes", threat);
    params.set("alt", "json");
    const body = await this.getJson(`https://webrisk.googleapis.com/v1/hashes:search?${params.toString()}`);
    if (!body) return null;
    const now = this.now();
    const found: CachedMatch[] = [];
    let positiveTtl = MAX_POSITIVE_CACHE_MS;
    for (const entry of Array.isArray(body["threats"]) ? body["threats"] : []) {
      const fullHash = typeof entry?.hash === "string" ? Buffer.from(entry.hash, "base64") : null;
      if (!fullHash || fullHash.length !== 32 || fullHash.subarray(0, 4).toString("hex") !== prefix) continue;
      const threats = (Array.isArray(entry.threatTypes) ? entry.threatTypes : []).filter((threat: unknown): threat is LinkThreat =>
        KNOWN_THREATS.has(threat as LinkThreat),
      );
      if (threats.length === 0) continue;
      found.push({ h: fullHash.toString("hex"), t: [...new Set(threats)].sort() as LinkThreat[] });
      const expires = Date.parse(String(entry.expireTime ?? ""));
      if (Number.isFinite(expires)) positiveTtl = Math.min(positiveTtl, expires - now);
    }
    // One cache entry answers every full hash under this prefix: the listed
    // ones (until their expireTime) and all others (until negativeExpireTime),
    // so it lasts only as long as the shorter of the two.
    const negativeExpires = Date.parse(String(body["negativeExpireTime"] ?? ""));
    const negativeTtl = Math.min(
      Number.isFinite(negativeExpires) ? negativeExpires - now : DEFAULT_NEGATIVE_CACHE_MS,
      MAX_NEGATIVE_CACHE_MS,
    );
    const ttlMs = found.length > 0 ? Math.min(positiveTtl, negativeTtl) : negativeTtl;
    return { matches: found, ttlMs: Math.max(0, ttlMs) };
  }
}

/**
 * The checker the environment configures, or null when no key is set.
 * LINK_SAFETY_PROVIDER: "safe-browsing" (default, free, non-commercial) or
 * "web-risk" (commercial). Key: WEB_RISK_API_KEY for Web Risk, else
 * SAFE_BROWSING_API_KEY / GOOGLE_SAFE_BROWSING_API_KEY.
 */
export function linkSafetyFromEnv(
  env: Record<string, string | undefined>,
  options: Omit<LinkSafetyCheckerOptions, "provider" | "apiKey"> = {},
): LinkSafetyChecker | null {
  if (env["LINK_SAFETY"]?.trim() === "false") return null;
  const selected = env["LINK_SAFETY_PROVIDER"]?.trim();
  if (selected === "local-phishing") {
    return new LinkSafetyChecker({ ...options, provider: selected, apiKey: "",
      localSnapshotPath: env["LINK_SAFETY_SNAPSHOT_PATH"]?.trim() });
  }
  if (selected && selected !== "safe-browsing" && selected !== "web-risk") return null;
  const provider: LinkSafetyProvider = selected === "web-risk" ? "web-risk" : "safe-browsing";
  const apiKey =
    (provider === "web-risk" ? env["WEB_RISK_API_KEY"]?.trim() : "") ||
    env["SAFE_BROWSING_API_KEY"]?.trim() ||
    env["GOOGLE_SAFE_BROWSING_API_KEY"]?.trim() ||
    "";
  if (!apiKey || env["LINK_SAFETY"]?.trim() === "false") return null;
  return new LinkSafetyChecker({ ...options, provider, apiKey });
}
