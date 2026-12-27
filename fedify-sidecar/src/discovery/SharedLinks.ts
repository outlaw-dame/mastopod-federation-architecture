/**
 * Web pages people link to in posts: one name for a page however it was shared, and the pages in a post as the ATProto
 * relays send it.
 */
import { textAt } from "./RelayTagCounts.js";

const MAX_SCAN_BYTES = 64 * 1024;
const MAX_LINKS_PER_POST = 4;
// CBOR text key "uri": the page of a link card and of a link in the text, and the address of a quoted post.
const URI_KEY = Buffer.from([0x63, 0x75, 0x72, 0x69]);
/** Query parts that say where a visitor came from, not which page it is. */
const TRACKING = /^(?:utm_\w+|at_\w+|mc_[ce]id|fbclid|gclid|dclid|msclkid|igshid|igsh|yclid|twclid|ref_src|ref_url|smid|smtyp|cmpid|ns_\w+|xtor|guccounter|guce_\w+|taid|sharetype|unlocked_article_code|giftcopy)$/iu;
/** Pictures, posts and other things that are linked all the time and are no article. */
const NO_ARTICLES = /(?:^|\.)(?:bsky\.app|bsky\.social|tenor\.com|giphy\.com|twitch\.tv|spotify\.com|discord\.gg|discord\.com|t\.co|bit\.ly|linktr\.ee|x\.com|twitter\.com|instagram\.com|facebook\.com|tiktok\.com)$/u;

/** The page an address stands for, the same for every way it was shared; null when it isn't a public web page. */
export function pageOf(address: string): string | null {
  if (address.length > 2048 || !/^https?:\/\//iu.test(address)) return null;
  try {
    const url = new URL(address);
    if (url.username || url.password || url.port || !url.hostname.includes(".")) return null;
    const kept = [...url.searchParams].filter(([name]) => !TRACKING.test(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const query = kept.length ? `?${new URLSearchParams(kept)}` : "";
    return `https://${url.hostname.replace(/^(?:www|m|amp)\.(?=[^.]+\.)/u, "")}${url.pathname.replace(/\/+$/u, "")}${query}`;
  } catch {
    return null;
  }
}

/** Whether a page may be an article: not a site's front page, nor of a site for posts, pictures or music. */
export function mayBeArticle(page: string): boolean {
  const url = new URL(page);
  return (url.pathname.length > 1 || url.search !== "") && !NO_ARTICLES.test(url.hostname);
}

/** The pages linked in raw commit blocks, read without decoding them. */
export function pagesInBlocks(blocks: Uint8Array): string[] {
  const bytes = Buffer.from(blocks.buffer, blocks.byteOffset, Math.min(blocks.byteLength, MAX_SCAN_BYTES));
  const found = new Set<string>();
  for (let i = bytes.indexOf(URI_KEY); i >= 0 && found.size < MAX_LINKS_PER_POST; i = bytes.indexOf(URI_KEY, i + URI_KEY.length)) {
    const page = pageOf(textAt(bytes, i + URI_KEY.length)?.value ?? "");
    if (page && mayBeArticle(page)) found.add(page);
  }
  return [...found];
}
