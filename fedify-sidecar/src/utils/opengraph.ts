/**
 * OpenGraph metadata fetcher for AT-side link previews.
 *
 * Fetches up to MAX_READ_BYTES of the target page's HTML and extracts:
 *   og:title, og:description, og:image, og:url,
 *   twitter:title, twitter:description, twitter:image,
 *   <title>,  meta[name=description].
 *
 * Uses `undici` (already a sidecar dependency).
 * Returns null on any error (network failure, timeout, non-HTML response, etc.).
 */

import { getAttributionDomains, isAuthorizedAttributionDomain } from "./authorAttribution.js";
import { isPublicHttpUrl, parsePublicHttpUrl, safeGet } from "./safeHttp.js";
import { cleanText, decodeHtmlEntities } from "./textSanitize.js";
import { type LinkSafetyChecker, linkSafetyFromEnv } from "../safety/linkSafety.js";

export interface OGPreviewAuthorAccount {
  acct: string;
  uri?: string | null;
  url?: string | null;
  displayName?: string | null;
  avatarUrl?: string | null;
  attributionDomains?: string[];
}

export interface OGPreviewAuthor {
  name: string;
  url: string;
  handle?: string | null;
  account?: OGPreviewAuthorAccount | null;
  verified?: boolean;
  verificationState?: "verified" | "claimed";
  verificationReason?: string | null;
}

export interface OGMetadata {
  /** Canonical page URL (og:url, or the original URL if absent). */
  uri: string;
  /** Page title (og:title → twitter:title → <title>). */
  title: string;
  /** Short description (og:description → twitter:description → meta[name=description]). */
  description?: string;
  /** Preview image URL (og:image → twitter:image). */
  thumbUrl?: string;
  /** Deprecated Mastodon single-author compatibility fields. */
  authorName?: string;
  authorUrl?: string;
  /** Mastodon 4.3+ preview-card authors. */
  authors?: OGPreviewAuthor[];
}

const USER_AGENT =
  "ActivityPods-FedifySidecar/1.0 (+https://activitypods.org; +bot)";
const TIMEOUT_MS = 4_000;
const AUTHOR_ATTRIBUTION_TIMEOUT_MS = 3_000;
const MAX_READ_BYTES = 256_000; // <head> of heavy pages (inline CSS/JS) can run past 50 KB
const MAX_JSON_BYTES = 256_000;
const MAX_PREVIEW_AUTHORS = 4;
const ALLOW_PRIVATE_PREVIEW_FETCHES_ENV = "ALLOW_PRIVATE_PREVIEW_FETCHES";
const SAFE_BROWSING_FAIL_CLOSED_ENV = "SAFE_BROWSING_FAIL_CLOSED";

/**
 * Fetch OpenGraph metadata for the given URL.
 * Returns null when the URL cannot be fetched or lacks usable title text.
 */
export async function fetchOpenGraph(url: string): Promise<OGMetadata | null> {
  // http(s), no userinfo, no internal host; every redirect hop and every
  // resolved address is checked again in safeGet.
  const parsedUrl = parsePublicHttpUrl(url);
  if (!parsedUrl) {
    return null;
  }
  if (!(await passesSafeBrowsing(parsedUrl.toString()))) {
    return null;
  }

  const response = await safeGet(parsedUrl.toString(), {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
    },
    timeoutMs: TIMEOUT_MS,
    maxBytes: MAX_READ_BYTES,
  });
  if (!response || response.statusCode < 200 || response.statusCode >= 300) {
    return null;
  }
  if (!response.contentType.includes("text/html") && !response.contentType.includes("application/xhtml+xml")) {
    return null;
  }
  // A redirect to another site must pass the same check as the link itself.
  if (response.url.toString() !== parsedUrl.toString() && !(await passesSafeBrowsing(response.url.toString()))) {
    return null;
  }

  try {
    return await parseOpenGraph(response.url, response.body.toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * A card is never built for (and our server never fetches) a page Google
 * lists as malware, phishing or unwanted software. Hash-prefix lookups only:
 * the link itself never leaves this server (see LinkSafetyChecker).
 * SAFE_BROWSING_FAIL_CLOSED=true also skips links Google couldn't answer for.
 */
async function passesSafeBrowsing(targetUrl: string): Promise<boolean> {
  const checker = linkSafetyChecker();
  if (!checker) return true;
  const { verdict } = await checker.check(targetUrl);
  if (verdict === "unsafe") return false;
  if (verdict === "unknown") return !/^(1|true|yes)$/i.test(process.env[SAFE_BROWSING_FAIL_CLOSED_ENV] ?? "");
  return true;
}

let configuredLinkSafety: LinkSafetyChecker | null | undefined;
let envLinkSafety: { signature: string; checker: LinkSafetyChecker | null } | undefined;

/**
 * Sets the checker link previews use (index.ts gives it the shared Redis
 * cache); undefined goes back to one built from the environment.
 */
export function configureLinkSafety(checker: LinkSafetyChecker | null | undefined): void {
  configuredLinkSafety = checker;
}

function linkSafetyChecker(): LinkSafetyChecker | null {
  if (configuredLinkSafety !== undefined) return configuredLinkSafety;
  const env = process.env;
  const signature = [
    env["LINK_SAFETY"],
    env["LINK_SAFETY_PROVIDER"],
    env["WEB_RISK_API_KEY"],
    env["SAFE_BROWSING_API_KEY"],
    env["GOOGLE_SAFE_BROWSING_API_KEY"],
  ].join("\u0000");
  if (envLinkSafety?.signature !== signature) envLinkSafety = { signature, checker: linkSafetyFromEnv(env) };
  return envLinkSafety.checker;
}

// ---------------------------------------------------------------------------
// HTML parsing
// ---------------------------------------------------------------------------

async function parseOpenGraph(pageUrl: URL, html: string): Promise<OGMetadata | null> {
  const og = extractMetaTags(html);

  const title = cleanText(og["og:title"] ?? og["twitter:title"] ?? extractPageTitle(html), 300);
  if (!title) return null;

  const fallbackUri = sanitizeHttpUrl(pageUrl.toString());
  if (!fallbackUri) {
    return null;
  }

  // og:url may only name a page on the site we fetched: a card must not be
  // able to claim another site's address.
  const declaredUri = sanitizeHttpUrl(og["og:url"]);
  const sanitizedUri = declaredUri && sameHost(declaredUri, pageUrl) ? declaredUri : fallbackUri;
  // The image is fetched later, by the pod and the media pipeline: refuse
  // internal addresses here too, so they are never asked to.
  const imageCandidate = sanitizeHttpUrl(resolveRelative(og["og:image"] ?? og["twitter:image"], pageUrl));
  const sanitizedThumb = imageCandidate && (await isPublicHttpUrl(imageCandidate)) ? imageCandidate : null;
  const authors = await resolvePreviewAuthors(pageUrl, html);
  const primaryAuthor = authors[0];

  return {
    uri: sanitizedUri,
    title,
    description: cleanText(og["og:description"] ?? og["twitter:description"] ?? og["description"], 1000, { multiline: true }),
    thumbUrl: sanitizedThumb ?? undefined,
    authorName: primaryAuthor?.name,
    authorUrl: primaryAuthor?.url,
    authors: authors.length > 0 ? authors : undefined,
  };
}

function sameHost(value: string, pageUrl: URL): boolean {
  try {
    return new URL(value).hostname.toLowerCase() === pageUrl.hostname.toLowerCase();
  } catch {
    return false;
  }
}

function resolveRelative(value: string | undefined, base: URL): string | null {
  if (!value) return null;
  try {
    return new URL(value, base).toString();
  } catch {
    return null;
  }
}

async function resolvePreviewAuthors(pageUrl: URL, html: string): Promise<OGPreviewAuthor[]> {
  const pageHost = pageUrl.hostname.toLowerCase().replace(/\.+$/, "");
  const handles = extractMetaTagValues(html, "fediverse:creator")
    .map((value) => normalizeCreatorHandle(value))
    .filter((value): value is NormalizedCreatorHandle => value != null)
    .slice(0, MAX_PREVIEW_AUTHORS);

  if (handles.length === 0) {
    return [];
  }

  const authors = await Promise.all(handles.map((handle) => resolvePreviewAuthor(handle, pageHost)));
  return authors.filter((author): author is OGPreviewAuthor => author != null);
}

type NormalizedCreatorHandle = {
  handle: string;
  acct: string;
  username: string;
  domain: string;
  authority: string;
};

function normalizeCreatorHandle(value: string | null | undefined): NormalizedCreatorHandle | null {
  if (!value) {
    return null;
  }

  const trimmed = value.trim().replace(/^acct:/i, "").replace(/^@/, "");
  const match = /^([^@\s]+)@([^@\s]+)$/.exec(trimmed);
  if (!match) {
    return null;
  }

  const username = match[1]!.trim();
  const parsedAuthority = normalizeCreatorAuthority(match[2]!);
  if (!username || !parsedAuthority) {
    return null;
  }

  return {
    handle: `@${username}@${parsedAuthority.authority}`,
    acct: `${username}@${parsedAuthority.authority}`,
    username,
    domain: parsedAuthority.domain,
    authority: parsedAuthority.authority,
  };
}

function normalizeCreatorAuthority(value: string): { domain: string; authority: string } | null {
  const candidate = value.trim();
  if (!candidate) {
    return null;
  }

  try {
    const parsed = new URL(`https://${candidate}`);
    if (parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    const domain = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (!domain) {
      return null;
    }
    return {
      domain,
      authority: parsed.port ? `${domain}:${parsed.port}` : domain,
    };
  } catch {
    return null;
  }
}

function buildAuthorResolutionBaseUrls(authority: string): string[] {
  const bases = [`https://${authority}`];
  if (process.env["ALLOW_PRIVATE_PREVIEW_FETCHES"] === "1") {
    bases.push(`http://${authority}`);
  }
  return bases;
}

async function resolvePreviewAuthor(
  creator: NormalizedCreatorHandle,
  pageHost: string,
): Promise<OGPreviewAuthor | null> {
  const fallbackBase = buildAuthorResolutionBaseUrls(creator.authority)[0]!;
  const fallbackUrl = new URL(`/@${encodeURIComponent(creator.username)}`, fallbackBase).toString();
  const fallback: OGPreviewAuthor = {
    name: creator.handle,
    url: fallbackUrl,
    handle: creator.handle,
    verified: false,
    verificationState: "claimed",
    verificationReason: "actor_unresolved",
  };

  let jrd: Record<string, unknown> | null = null;
  for (const baseUrl of buildAuthorResolutionBaseUrls(creator.authority)) {
    const webfingerUrl = new URL("/.well-known/webfinger", baseUrl);
    webfingerUrl.searchParams.set("resource", `acct:${creator.acct}`);
    if (!parsePublicHttpUrl(webfingerUrl.toString())) {
      continue;
    }
    jrd = await fetchJsonRecord(webfingerUrl.toString(), {
      Accept: "application/jrd+json, application/json;q=0.9",
    });
    if (jrd) {
      break;
    }
  }
  if (!jrd) {
    return fallback;
  }

  const actorUrl = resolveActorUrlFromWebFinger(jrd);
  const profileUrl = resolveProfileUrlFromWebFinger(jrd) ?? fallbackUrl;
  if (!actorUrl) {
    return {
      ...fallback,
      url: profileUrl,
    };
  }

  const actorDocument = await fetchJsonRecord(actorUrl, {
    Accept: "application/activity+json, application/ld+json;q=0.9, application/json;q=0.5",
  });
  if (!actorDocument) {
    return {
      ...fallback,
      url: profileUrl,
    };
  }

  const account = buildPreviewAuthorAccount(actorDocument, creator);
  const authorUrl = account.url ?? profileUrl;
  const authorName = account.displayName ?? creator.handle;
  const attributionDomains = account.attributionDomains ?? [];
  const verified = isAuthorizedAttributionDomain(pageHost, attributionDomains);

  return {
    name: authorName,
    url: authorUrl,
    handle: creator.handle,
    account,
    verified,
    verificationState: verified ? "verified" : "claimed",
    verificationReason: verified ? "domain_authorized" : "domain_not_authorized",
  };
}

async function fetchJsonRecord(
  url: string,
  headers: Record<string, string>,
): Promise<Record<string, unknown> | null> {
  const parsedUrl = parsePublicHttpUrl(url);
  if (!parsedUrl || !(await passesSafeBrowsing(parsedUrl.toString()))) {
    return null;
  }

  const response = await safeGet(parsedUrl.toString(), {
    headers: { "User-Agent": USER_AGENT, ...headers },
    timeoutMs: AUTHOR_ATTRIBUTION_TIMEOUT_MS,
    maxBytes: MAX_JSON_BYTES,
  });
  if (!response || response.truncated || response.statusCode < 200 || response.statusCode >= 300) {
    return null;
  }
  try {
    const parsed = JSON.parse(response.body.toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function resolveActorUrlFromWebFinger(payload: Record<string, unknown>): string | null {
  const links = Array.isArray(payload["links"]) ? payload["links"] : [];
  for (const link of links) {
    if (!link || typeof link !== "object") {
      continue;
    }
    const record = link as Record<string, unknown>;
    if (record["rel"] !== "self") {
      continue;
    }
    const type = typeof record["type"] === "string" ? record["type"] : "";
    if (!type.includes("activity+json") && !type.includes("ld+json")) {
      continue;
    }
    const href = sanitizeHttpUrl(typeof record["href"] === "string" ? record["href"] : null);
    if (href) {
      return href;
    }
  }
  return null;
}

function resolveProfileUrlFromWebFinger(payload: Record<string, unknown>): string | null {
  const links = Array.isArray(payload["links"]) ? payload["links"] : [];
  for (const link of links) {
    if (!link || typeof link !== "object") {
      continue;
    }
    const record = link as Record<string, unknown>;
    const rel = typeof record["rel"] === "string" ? record["rel"] : "";
    if (rel !== "http://webfinger.net/rel/profile-page" && rel !== "profile-page") {
      continue;
    }
    const href = sanitizeHttpUrl(typeof record["href"] === "string" ? record["href"] : null);
    if (href) {
      return href;
    }
  }
  return null;
}

function buildPreviewAuthorAccount(
  actorDocument: Record<string, unknown>,
  creator: NormalizedCreatorHandle,
): OGPreviewAuthorAccount {
  const url = extractFirstHttpUrl(actorDocument["url"]) ?? sanitizeHttpUrl(actorDocument["id"] as string | null);
  const icon = asRecord(actorDocument["icon"]);
  const avatarUrl = sanitizeHttpUrl(
    typeof icon?.["url"] === "string" ? icon["url"] : null,
  );
  const attributionDomains = getAttributionDomains(actorDocument);

  return {
    acct: creator.acct,
    uri: sanitizeHttpUrl(typeof actorDocument["id"] === "string" ? actorDocument["id"] : null),
    url,
    displayName: cleanText(actorDocument["name"], 300) ?? creator.handle,
    avatarUrl: avatarUrl ?? null,
    attributionDomains,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sanitizeHttpUrl(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    return null;
  }

  return parsed.toString();
}

/**
 * Extract all <meta property/name="..." content="..."> tags from HTML.
 * Handles both attribute orderings and single/double quotes.
 */
function extractMetaTags(html: string): Record<string, string> {
  const tags: Record<string, string> = {};

  // Scan every <meta ...> element
  for (const metaMatch of html.matchAll(/<meta\b([^>]*?)>/gi)) {
    const attrs = metaMatch[1] ?? "";

    const keyMatch =
      /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const valueMatch = /content\s*=\s*["']([^"']*)["']/i.exec(attrs);

    if (keyMatch && valueMatch) {
      const key = keyMatch[1]!.toLowerCase();
      const value = unescapeHtml(valueMatch[1]!);
      if (key && !tags[key]) {
        tags[key] = value;
      }
    }
  }

  return tags;
}

function extractMetaTagValues(html: string, key: string): string[] {
  const values: string[] = [];
  const targetKey = key.toLowerCase();

  for (const metaMatch of html.matchAll(/<meta\b([^>]*?)>/gi)) {
    const attrs = metaMatch[1] ?? "";
    const keyMatch = /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const valueMatch = /content\s*=\s*["']([^"']*)["']/i.exec(attrs);
    if (!keyMatch || !valueMatch) {
      continue;
    }
    if (keyMatch[1]!.toLowerCase() !== targetKey) {
      continue;
    }
    values.push(unescapeHtml(valueMatch[1]!));
  }

  return [...new Set(values)];
}

function extractFirstHttpUrl(value: unknown): string | null {
  if (typeof value === "string") {
    return sanitizeHttpUrl(value);
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const resolved = extractFirstHttpUrl(item);
      if (resolved) {
        return resolved;
      }
    }
    return null;
  }

  const record = asRecord(value);
  if (!record) {
    return null;
  }

  return sanitizeHttpUrl(
    typeof record["href"] === "string"
      ? record["href"]
      : typeof record["url"] === "string"
        ? record["url"]
        : null,
  );
}

function extractPageTitle(html: string): string | undefined {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? unescapeHtml(m[1]?.trim() ?? "") : undefined;
}

function unescapeHtml(val: string): string {
  return decodeHtmlEntities(val);
}
