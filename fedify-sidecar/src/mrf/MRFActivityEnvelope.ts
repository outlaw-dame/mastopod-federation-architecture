import { randomUUID } from "node:crypto";
import { shortNames } from "../utils/activityTypes.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MRFContentSignals {
  /** Normalized plain text (HTML stripped). Null when no content body present. */
  text: string | null;
  /** Raw href values extracted from HTML <a> tags (AP) or facet link features (AT). */
  urls: string[];
  /** Unique sanitized hostnames derived from urls. */
  domains: string[];
  /** Lowercase hashtag text without leading #. */
  hashtags: string[];
  /** Number of @mention facets / cc recipients excluding AS_Public. */
  mentionCount: number;
}

export interface MRFActorSignals {
  /** Unix ms timestamp of actor creation (null when unavailable). */
  publishedAtMs: number | null;
  /** Known follower count (null when unavailable). */
  followerCount: number | null;
  hasAvatar: boolean;
  hasBio: boolean;
}

export interface MRFActivityEnvelope {
  activityId: string;
  /** Actor URI (AP) or DID (AT). */
  actorId: string;
  /** Hostname extracted from actorId. Null when not derivable. */
  originHost: string | null;
  protocol: "ap" | "at";
  visibility: "public" | "unlisted" | "followers" | "direct" | "unknown";
  content: MRFContentSignals;
  actor: MRFActorSignals;
  requestId: string;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const AS_PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const AS_PUBLIC_SHORT = "as:Public";

const HREF_PATTERN = /<a\b[^>]*\bhref=["']([^"' >]+)["']/gi;

function extractLinksFromHtml(html: string): string[] {
  const urls: string[] = [];
  let m: RegExpExecArray | null;
  // Reset lastIndex to be safe (pattern is global)
  HREF_PATTERN.lastIndex = 0;
  const re = new RegExp(HREF_PATTERN.source, "gi");
  while ((m = re.exec(html)) !== null) {
    if (m[1]) urls.push(m[1]);
  }
  return urls;
}

function extractDomainsFromUrls(urls: string[]): string[] {
  const seen = new Set<string>();
  for (const url of urls) {
    try {
      const hostname = new URL(url).hostname.toLowerCase();
      if (hostname && !seen.has(hostname)) seen.add(hostname);
    } catch {
      // ignore malformed URLs
    }
  }
  return [...seen];
}

function extractOriginHost(actorId: string): string | null {
  // did:web URIs encode the host as the first colon-separated path component.
  // Check before URL parsing because new URL() won't throw on "did:web:..." —
  // it just gives an empty hostname.
  if (actorId.startsWith("did:web:")) {
    const part = actorId.slice("did:web:".length).split(":")[0] ?? "";
    return part || null;
  }
  try {
    return new URL(actorId).hostname || null;
  } catch {
    return null;
  }
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// AP builder
// ---------------------------------------------------------------------------

export function buildEnvelopeFromAP(opts: {
  activityId: string;
  actorUri: string;
  actorDocument: Record<string, unknown> | null;
  activity: Record<string, unknown>;
  visibility?: "public" | "unlisted" | "followers" | "direct" | "unknown";
  requestId?: string;
}): MRFActivityEnvelope {
  const { activityId, actorUri, actorDocument, visibility, requestId } = opts;
  // Also when it is written as prefixed or expanded JSON-LD.
  const activity = shortNames(opts.activity);

  // --- Content signals ---
  const obj = activity["object"];
  const objRec: Record<string, unknown> | null =
    obj !== null && typeof obj === "object" && !Array.isArray(obj)
      ? shortNames(obj as Record<string, unknown>)
      : null;

  let rawContent: string | null = null;
  if (objRec) {
    if (typeof objRec["content"] === "string" && (objRec["content"] as string).length > 0) {
      rawContent = objRec["content"] as string;
    } else {
      const cm = objRec["contentMap"];
      if (cm !== null && typeof cm === "object" && !Array.isArray(cm)) {
        const first = Object.values(cm as Record<string, unknown>).find(
          (v) => typeof v === "string" && (v as string).length > 0,
        );
        if (typeof first === "string") rawContent = first;
      }
    }
  }

  const urls = rawContent ? extractLinksFromHtml(rawContent) : [];
  const domains = extractDomainsFromUrls(urls);

  const hashtags: string[] = [];
  if (objRec) {
    const rawTags = objRec["tag"];
    const tags = Array.isArray(rawTags) ? rawTags : [rawTags];
    if (rawTags !== undefined) {
      for (const t of tags.slice(0, 128)) {
        if (t === null || typeof t !== "object" || Array.isArray(t)) continue;
        const tag = t as Record<string, unknown>;
        if (["Hashtag", "as:Hashtag", "https://www.w3.org/ns/activitystreams#Hashtag"].includes(String(tag["type"])) && typeof tag["name"] === "string" && tag["name"].length <= 129) {
          hashtags.push((tag["name"] as string).replace(/^#/, "").toLowerCase());
        }
      }
    }
  }

  let mentionCount = 0;
  const cc = activity["cc"];
  if (Array.isArray(cc)) {
    mentionCount = cc.filter(
      (uri) => typeof uri === "string" && uri !== AS_PUBLIC && uri !== AS_PUBLIC_SHORT,
    ).length;
  }

  const text = rawContent ? stripHtml(rawContent) : null;

  // --- Actor signals ---
  let publishedAtMs: number | null = null;
  let followerCount: number | null = null;
  let hasAvatar = false;
  let hasBio = false;

  if (actorDocument) {
    const pub = actorDocument["published"];
    if (typeof pub === "string") {
      const d = new Date(pub);
      if (!isNaN(d.getTime())) publishedAtMs = d.getTime();
    }

    const followers = actorDocument["followers"];
    if (followers !== null && typeof followers === "object" && !Array.isArray(followers)) {
      const fo = followers as Record<string, unknown>;
      if (typeof fo["totalItems"] === "number") followerCount = fo["totalItems"] as number;
    }

    hasAvatar = !!actorDocument["icon"];
    hasBio = !!actorDocument["summary"];
  }

  return {
    activityId,
    actorId: actorUri,
    originHost: extractOriginHost(actorUri),
    protocol: "ap",
    visibility: visibility ?? "unknown",
    content: { text, urls, domains, hashtags, mentionCount },
    actor: { publishedAtMs, followerCount, hasAvatar, hasBio },
    requestId: requestId ?? randomUUID(),
  };
}

// ---------------------------------------------------------------------------
// AT builder
// ---------------------------------------------------------------------------

const LONG_FORM_COLLECTIONS: ReadonlySet<string> = new Set([
  "site.standard.document",
  "com.whtwnd.blog.entry",
  "pub.leaflet.document",
  "blog.pckt.post",
]);

/** Every `plaintext` string in a block tree, in order, bounded in size, nodes and depth. */
function collectNestedPlaintext(roots: unknown[]): string {
  const parts: string[] = [];
  let length = 0;
  let nodes = 0;
  const walk = (node: unknown, depth: number): void => {
    if (length >= 30_000 || nodes >= 20_000 || depth > 16 || !node || typeof node !== "object") return;
    nodes += 1;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === "plaintext" && typeof value === "string") {
        const text = value.trim();
        if (text) {
          parts.push(text);
          length += text.length + 1;
        }
      } else if (value && typeof value === "object") {
        walk(value, depth + 1);
      }
    }
  };
  for (const root of roots) walk(root, 0);
  return parts.join("\n").slice(0, 30_000);
}

export function buildEnvelopeFromAT(opts: {
  did: string;
  collection: string;
  rkey: string;
  record: Record<string, unknown>;
  requestId?: string;
}): MRFActivityEnvelope | null {
  const { did, collection, rkey, record, requestId } = opts;

  if (LONG_FORM_COLLECTIONS.has(collection)) {
    // A long-form document (standard.site, or WhiteWind, Leaflet and pckt's
    // older formats): judge its title, standfirst and plain text, its tags,
    // and the site it points at.
    const parts = ["title", "subtitle", "description", "textContent", "content", "bodyPlain"]
      .map((key) => record[key])
      .filter((value): value is string => typeof value === "string" && value.length > 0);
    // Leaflet keeps its body in nested blocks (pages for its older format, a
    // content tree inside standard.site documents), pckt in blocks: judge
    // that text too when no plain-text copy was given.
    if (typeof record["textContent"] !== "string" && typeof record["bodyPlain"] !== "string") {
      const nested = collectNestedPlaintext([record["pages"], record["content"], record["blocks"]]);
      if (nested) parts.push(nested);
    }
    const siteValue = record["site"] ?? record["url"];
    const site = typeof siteValue === "string" && siteValue.length <= 4096 && /^https:\/\//u.test(siteValue)
      ? [siteValue]
      : [];
    const tags = Array.isArray(record["tags"])
      ? (record["tags"] as unknown[]).filter((t): t is string => typeof t === "string").map((t) => t.replace(/^#+/u, "").toLowerCase())
      : [];
    return {
      activityId: `at://${did}/${collection}/${rkey}`,
      actorId: did,
      originHost: extractOriginHost(did),
      protocol: "at",
      visibility: "public",
      content: {
        text: parts.length ? parts.join("\n").slice(0, 30_000) : null,
        urls: site,
        domains: extractDomainsFromUrls(site),
        hashtags: tags.slice(0, 50),
        mentionCount: 0,
      },
      actor: { publishedAtMs: null, followerCount: null, hasAvatar: false, hasBio: false },
      requestId: requestId ?? randomUUID(),
    };
  }

  if (collection !== "app.bsky.feed.post") return null;

  const text = typeof record["text"] === "string" ? (record["text"] as string) : null;

  const urls: string[] = [];
  const hashtags: string[] = [];
  let mentionCount = 0;

  const facets = record["facets"];
  if (Array.isArray(facets)) {
    for (const facet of facets) {
      if (facet === null || typeof facet !== "object") continue;
      const features = (facet as Record<string, unknown>)["features"];
      if (!Array.isArray(features)) continue;

      for (const feature of features) {
        if (feature === null || typeof feature !== "object") continue;
        const feat = feature as Record<string, unknown>;
        const type = feat["$type"];

        if (type === "app.bsky.richtext.facet#link" && typeof feat["uri"] === "string") {
          urls.push(feat["uri"] as string);
        } else if (type === "app.bsky.richtext.facet#tag" && typeof feat["tag"] === "string") {
          hashtags.push((feat["tag"] as string).toLowerCase());
        } else if (type === "app.bsky.richtext.facet#mention") {
          mentionCount++;
        }
      }
    }
  }

  const domains = extractDomainsFromUrls(urls);

  return {
    activityId: `at://${did}/${collection}/${rkey}`,
    actorId: did,
    originHost: extractOriginHost(did),
    protocol: "at",
    // AT firehose posts are public by definition
    visibility: "public",
    content: { text, urls, domains, hashtags, mentionCount },
    actor: {
      publishedAtMs: null,
      followerCount: null,
      hasAvatar: false,
      hasBio: false,
    },
    requestId: requestId ?? randomUUID(),
  };
}
