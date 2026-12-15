import { parseFragment } from "parse5";
import type { AuthoritativeArticleResult } from "./AuthoritativeArticleSource.js";
import {
  ARTICLE_TAGS, ArticleNodesSchema, MAX_ARTICLE_BYTES, MAX_ARTICLE_DEPTH,
  MAX_ARTICLE_MEDIA, MAX_ARTICLE_NODES, withinArticleNodeBudget,
  type ArticleFormat, type ArticleNode, type ArticleTag,
} from "./ArticleBodyContract.js";
import {
  mediaItemFromAtBlob, mediaItemsFromActivityPub,
  mediaItemsFromStandardSiteDocument, type PublicContentMediaItem,
} from "../search/models/PublicContentMedia.js";

/**
 * Internal draft: source media references MUST be resolved through the existing
 * FeedMediaLinker before the body crosses the provider response boundary.
 */
export interface StructuredArticleDraft {
  format: ArticleFormat;
  nodes: ArticleNode[];
  mediaSources: PublicContentMediaItem[];
  coverMediaIndex?: number;
  attachmentMediaIndices: number[];
}
type NativeArticle = Extract<AuthoritativeArticleResult, { status: "found" }>;
const TAGS = new Set<string>(ARTICLE_TAGS);
const TEXT_TAGS = new Map<string, ArticleTag>([
  ["pub.leaflet.blocks.text", "p"], ["pub.leaflet.blocks.blockquote", "blockquote"],
  ["pub.leaflet.blocks.code", "pre"],
]);
const HTML_NS = "http://www.w3.org/1999/xhtml";
const DISALLOWED_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

class UnsupportedBody extends Error {}
function requireBody(value: unknown): asserts value {
  if (!value) throw new UnsupportedBody("Unsupported article content");
}
function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function sourceText(value: unknown): string {
  requireBody(typeof value === "string");
  const text = value as string;
  requireBody(!DISALLOWED_CONTROLS.test(text) && Buffer.byteLength(text, "utf8") <= MAX_ARTICLE_BYTES);
  return text;
}
function absoluteHttp(value: unknown, base: string): string {
  requireBody(typeof value === "string" && value.trim() && !/[\u0000-\u001f\u007f]/u.test(value));
  const url = new URL(value as string, base);
  requireBody((url.protocol === "http:" || url.protocol === "https:") &&
    !url.username && !url.password && url.href.length <= 2048);
  return url.href;
}
function dimension(value: unknown): number | undefined {
  const n = typeof value === "string" && /^\d{1,5}$/u.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 20_000 ? n : undefined;
}

/** Do not silently truncate an article, reinterpret unknown native unions, or
 * return an arbitrary HTML string. Unsupported rich content remains unavailable
 * for full hydration, even when an index or plaintext fallback exists.
 */
export function buildStructuredArticleBody(source: NativeArticle): StructuredArticleDraft | null {
  if (source.bodyAvailability === "external-only") return null;
  const draft: StructuredArticleDraft = {
    format: source.protocol === "ap" ? "activitypub-html" : "standard-site-text",
    nodes: [], mediaSources: [], attachmentMediaIndices: [],
  };
  let nodeCount = 0;
  const node = (value: ArticleNode): ArticleNode => {
    requireBody(++nodeCount <= MAX_ARTICLE_NODES);
    return value;
  };
  const pushMedia = (item: PublicContentMediaItem): number => {
    const index = draft.mediaSources.findIndex(current =>
      current.url === item.url && current.atDid === item.atDid &&
      current.atCid === item.atCid && current.mimeType === item.mimeType &&
      current.width === item.width && current.height === item.height && current.alt === item.alt);
    if (index >= 0) return index;
    requireBody(draft.mediaSources.length < MAX_ARTICLE_MEDIA);
    return draft.mediaSources.push(item) - 1;
  };
  try {
    if (source.protocol === "ap") {
      const original = source.record;
      const body = typeof original["content"] === "string" && original["content"].length > 0
        ? original : record(original["source"]);
      requireBody(body);
      const text = sourceText(body["content"]);
      requireBody(text.trim());
      const mime = body["mediaType"];
      if (mime === "text/plain") {
        draft.format = "activitypub-text";
        draft.nodes = [node({ kind: "text", text })];
      } else {
        requireBody(mime === undefined || mime === "text/html");
        let malformed = false;
        const fragment = parseFragment(text, { scriptingEnabled: false, onParseError: () => { malformed = true; } });
        requireBody(!malformed);
        draft.nodes = projectHtml(fragment as unknown as HtmlNode, source.nativeId, node, pushMedia);
      }
      const attachments = original["attachment"];
      const items = Array.isArray(attachments) ? attachments : attachments == null ? [] : [attachments];
      requireBody(items.length <= MAX_ARTICLE_MEDIA);
      for (const attachment of items) {
        const media = mediaItemsFromActivityPub(attachment);
        // Nonmedia metadata is not an article attachment. Unknown or malformed
        // media, including manifest-only video, is not silently called complete.
        if (!media.length) {
          const value = record(attachment);
          requireBody(value && (value["type"] === "PropertyValue" ||
            (value["type"] === "Link" && value["mediaType"] === "text/html")));
          continue;
        }
        draft.attachmentMediaIndices.push(pushMedia(media[0]!));
      }
    } else {
      const original = source.record;
      const content = record(original["content"]);
      if (original["content"] !== undefined && original["content"] !== null) {
        requireBody(content && content["$type"] === "pub.leaflet.content");
        requireBody(content["blobPages"] === undefined && content["blobRefs"] === undefined);
        draft.format = "leaflet-linear";
        draft.nodes = projectLeaflet(content, source.authorId, node, pushMedia);
      } else {
        const text = sourceText(original["textContent"]);
        requireBody(text.trim());
        draft.nodes = [node({ kind: "text", text })];
      }
      if (original["coverImage"] !== undefined) {
        const cover = mediaItemsFromStandardSiteDocument(source.authorId, original);
        requireBody(cover.length === 1);
        draft.coverMediaIndex = pushMedia(cover[0]!);
      }
    }
    requireBody(draft.nodes.length > 0 && withinArticleNodeBudget(draft.nodes, draft.mediaSources.length));
    requireBody(ArticleNodesSchema.safeParse(draft.nodes).success);
    draft.attachmentMediaIndices = [...new Set(draft.attachmentMediaIndices)];
    return draft;
  } catch (error) {
    if (error instanceof UnsupportedBody || error instanceof TypeError || error instanceof RangeError) return null;
    throw error;
  }
}

interface HtmlNode {
  nodeName: string;
  tagName?: string;
  namespaceURI?: string;
  value?: string;
  childNodes?: HtmlNode[];
  attrs?: Array<{ name: string; value: string; namespace?: string }>;
}

function projectHtml(
  root: HtmlNode, base: string, node: (n: ArticleNode) => ArticleNode,
  pushMedia: (item: PublicContentMediaItem) => number,
): ArticleNode[] {
  function visit(current: HtmlNode, depth: number): ArticleNode | null {
    requireBody(depth <= MAX_ARTICLE_DEPTH);
    if (current.nodeName === "#comment") return null;
    if (current.nodeName === "#text") return node({ kind: "text", text: sourceText(current.value) });
    const tag = current.tagName;
    requireBody(tag && current.namespaceURI === HTML_NS);
    const attrs = new Map((current.attrs ?? []).filter(attr => !attr.namespace).map(attr => [attr.name, attr.value]));
    // Layout-only attributes are never rendered. These attributes carry
    // semantics not representable by the current contract.
    requireBody(!["colspan", "rowspan", "start", "reversed", "hidden", "contenteditable"].some(key => attrs.has(key)));
    if (tag === "img") {
      const url = absoluteHttp(attrs.get("src"), base);
      const item = mediaItemsFromActivityPub({
        type: "Image", url, name: attrs.get("alt"),
        width: dimension(attrs.get("width")), height: dimension(attrs.get("height")),
      })[0];
      requireBody(item);
      return node({ kind: "media", index: pushMedia(item) });
    }
    requireBody(tag === "a" || TAGS.has(tag));
    const children = (current.childNodes ?? []).flatMap(child => {
      const mapped = visit(child, depth + 1);
      return mapped ? [mapped] : [];
    });
    if (tag === "a") {
      if (!attrs.has("href")) return node({ kind: "element", tag: "span", children });
      return node({ kind: "link", href: absoluteHttp(attrs.get("href"), base), children });
    }
    return node({ kind: "element", tag: tag as ArticleTag, children });
  }
  return (root.childNodes ?? []).flatMap(child => {
    const mapped = visit(child, 0);
    return mapped ? [mapped] : [];
  });
}

function projectLeaflet(
  content: Record<string, unknown>, did: string, node: (n: ArticleNode) => ArticleNode,
  pushMedia: (item: PublicContentMediaItem) => number,
): ArticleNode[] {
  const pages = content["pages"];
  requireBody(Array.isArray(pages) && pages.length > 0 && pages.length <= MAX_ARTICLE_NODES);
  const output: ArticleNode[] = [];
  for (const entry of pages) {
    const page = record(entry);
    requireBody(page && page["$type"] === "pub.leaflet.pages.linearDocument" && Array.isArray(page["blocks"]));
    for (const wrapper of page["blocks"] as unknown[]) {
      const block = record(record(wrapper)?.["block"]);
      requireBody(block);
      const type = block["$type"];
      requireBody(typeof type === "string");
      if (type === "pub.leaflet.blocks.image") {
        const item = mediaItemFromAtBlob(did, block["image"], block["alt"], block["aspectRatio"]);
        requireBody(item?.mimeType?.startsWith("image/"));
        output.push(node({ kind: "media", index: pushMedia(item!) }));
      } else if (type === "pub.leaflet.blocks.horizontalRule") {
        output.push(node({ kind: "element", tag: "hr", children: [] }));
      } else {
        // Rich facets, nested lists, member-only delimiters and external
        // embeds require explicit adapters. A text-only approximation is not full.
        requireBody(block["facets"] === undefined || (Array.isArray(block["facets"]) && block["facets"].length === 0));
        const text = sourceText(block["plaintext"]);
        let tag = TEXT_TAGS.get(type);
        if (type === "pub.leaflet.blocks.header") {
          const level = block["level"] ?? 2;
          requireBody(typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6);
          tag = `h${level}` as ArticleTag;
        }
        requireBody(tag);
        const child = node({ kind: "text", text });
        output.push(node({ kind: "element", tag, children: [child] }));
      }
    }
  }
  return output;
}
