import { z } from "zod";

// Presentation data, never arbitrary HTML. Consumers render only these
// elements, text as text, links as explicit user navigation, and media slots
// using their existing media renderer. No dynamic attributes or embedded HTML.
export const ARTICLE_TAGS = [
  "p", "div", "span", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote",
  "pre", "code", "ul", "ol", "li", "strong", "em", "b", "i", "s", "del",
  "u", "sub", "sup", "br", "hr", "figure", "figcaption", "table", "thead",
  "tbody", "tfoot", "tr", "td", "th", "caption", "dl", "dt", "dd",
] as const;
export type ArticleTag = typeof ARTICLE_TAGS[number];
export const MAX_ARTICLE_DEPTH = 24;
export const MAX_ARTICLE_NODES = 4096;
export const MAX_ARTICLE_BYTES = 1024 * 1024;
export const MAX_ARTICLE_MEDIA = 32;

export type ArticleNode =
  | { kind: "text"; text: string }
  | { kind: "element"; tag: ArticleTag; children: ArticleNode[] }
  | { kind: "link"; href: string; children: ArticleNode[] }
  | { kind: "media"; index: number };

export const ArticleFormatSchema = z.enum([
  "activitypub-html", "activitypub-text", "standard-site-text", "leaflet-linear",
]);
export type ArticleFormat = z.infer<typeof ArticleFormatSchema>;

function safeNavigation(value: string): boolean {
  if (/[\u0000-\u001f\u007f]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch { return false; }
}
const textNode = z.object({
  kind: z.literal("text"), text: z.string().max(MAX_ARTICLE_BYTES),
}).strict();
const mediaNode = z.object({
  kind: z.literal("media"), index: z.number().int().min(0).max(MAX_ARTICLE_MEDIA - 1),
}).strict();

function nodeSchema(depth: number): z.ZodType<ArticleNode> {
  if (depth <= 0) return z.union([textNode, mediaNode]);
  const children = z.array(nodeSchema(depth - 1)).max(MAX_ARTICLE_NODES);
  return z.discriminatedUnion("kind", [
    textNode, mediaNode,
    z.object({ kind: z.literal("element"), tag: z.enum(ARTICLE_TAGS), children }).strict(),
    z.object({ kind: z.literal("link"), href: z.string().max(2048).refine(safeNavigation), children }).strict(),
  ]);
}
export const ArticleNodesSchema = z.array(nodeSchema(MAX_ARTICLE_DEPTH)).max(MAX_ARTICLE_NODES);

export function withinArticleNodeBudget(nodes: readonly ArticleNode[], mediaCount: number): boolean {
  const stack: ArticleNode[] = [...nodes];
  let count = 0;
  let bytes = 0;
  while (stack.length) {
    const node = stack.pop()!;
    if (++count > MAX_ARTICLE_NODES) return false;
    if (node.kind === "text") bytes += Buffer.byteLength(node.text, "utf8");
    else if (node.kind === "media") {
      if (node.index < 0 || node.index >= mediaCount) return false;
    } else {
      if (node.kind === "link") bytes += Buffer.byteLength(node.href, "utf8");
      if (stack.length + node.children.length + count > MAX_ARTICLE_NODES) return false;
      stack.push(...node.children);
    }
    if (bytes > MAX_ARTICLE_BYTES) return false;
  }
  return true;
}
