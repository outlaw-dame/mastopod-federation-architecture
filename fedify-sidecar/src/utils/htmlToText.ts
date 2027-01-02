const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", shy: "", zwj: "", zwnj: "", zerowidthspace: "", nobreak: "" };
// Inline elements don't break a word ("loli<strong>con</strong>" reads as one word); everything else does.
const INLINE_TAG = /^\/?(a|abbr|b|bdi|bdo|cite|code|data|del|dfn|em|font|i|ins|kbd|mark|q|s|samp|small|span|strike|strong|sub|sup|time|tt|u|var|wbr)\b/i;

/** Everything from `open` to the next `close`, replaced. One pass, however many are never closed. */
function replaceBetween(text: string, open: string, close: string, by: (inner: string) => string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const start = text.indexOf(open, from);
    const end = start < 0 ? -1 : text.indexOf(close, start + open.length);
    if (end < 0) return out + text.slice(from);
    out += text.slice(from, start) + by(text.slice(start + open.length, end));
    from = end + close.length;
  }
}

/** Text as a reader sees it: tags removed (inline ones without a break), entities decoded. */
export function htmlToText(html: string): string {
  const text = replaceBetween(replaceBetween(html, "<!--", "-->", () => " "), "<", ">", (inner) => (INLINE_TAG.test(inner.trim()) ? "" : " "));
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,16});?/gi, (entity, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? entity;
  });
}
