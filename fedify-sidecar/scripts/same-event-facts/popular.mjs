// The pages Paper itself would list: those most people share, with the headline and description their posts carry. Who shares these articles in public posts, who answers them and which accounts they tag: Bluesky's open stream of the last
// hours, and posts about the links that trend on fediverse servers. Only counts are printed; nothing is kept after the run.
import { writeFileSync } from "node:fs";
const folder = process.argv[2], LEAST = Number(process.env.LEAST ?? 6), MOST = Number(process.env.MOST ?? 900);
const NOT = /(?:^|\.)(?:youtube\.com|youtu\.be|tenor\.com|giphy\.com|twitch\.tv|spotify\.com|bsky\.app|x\.com|twitter\.com|instagram\.com|tiktok\.com|facebook\.com|threads\.(?:net|com)|reddit\.com|amazon\.[a-z.]+|amzn\.to|etsy\.com|steampowered\.com|patreon\.com|ko-fi\.com|gofundme\.com|soundcloud\.com|apple\.com|wikipedia\.org|github\.com|imdb\.com|linktr\.ee|bit\.ly|archiveofourown\.org|itch\.io|pixiv\.net|booth\.pm)$/;
const HOURS = Number(process.env.HOURS ?? 30), LIMIT = Number(process.env.MINUTES ?? 12) * 60_000;
export const pageKey = (address) => {
  try {
    const u = new URL(address); let host = u.hostname.toLowerCase().replace(/^(?:www\d?|amp|m|edition)\./, "").replace(/^bbc\.co\.uk$/, "bbc.com");
    const path = decodeURI(u.pathname).replace(/\/(?:amp)?\/*$/, "").replace(/\.amp$/, "").toLowerCase();
    return path.length < 6 ? null : /\d|-/.test(path) ? host + path : host + path + u.search;
  } catch { return null; }
};
const at = new Map(), rows = [], pages = [];
const pageOf = (address, card, when, langs) => {
  const k = pageKey(address); if (!k || NOT.test(k.split("/")[0]) || (k.match(/[^/]$/) && !/[\d-]/.test(k.slice(k.indexOf("/"))))) return;
  let n = at.get(k); if (n === undefined) { n = rows.length; at.set(k, n); rows.push({ url: address, at: when, langs: {}, title: "", text: "" }); pages.push({ shared: new Set(), answered: new Set(), tagged: new Set() }); }
  const r = rows[n]; r.at = Math.min(r.at, when); for (const l of langs ?? []) r.langs[l.slice(0, 2)] = (r.langs[l.slice(0, 2)] ?? 0) + 1;
  if (card?.title && (card.title.length > r.title.length || !r.text)) { r.title = card.title.slice(0, 300); r.text = (card.description ?? "").slice(0, 400); }
  return n;
};
const handles = {}, ofPost = new Map(), threads = new Map(), answers = []; let posts = 0;
const short = (uri) => { const m = /^at:\/\/did:(?:plc:)?([^/]+)\/app\.bsky\.feed\.post\/(.+)$/.exec(uri ?? ""); return m ? `${m[1]}/${m[2]}` : null; };
function take({ did, commit, time_us }) {
  const r = commit?.record; if (commit?.operation !== "create" || !r) return;
  posts += 1; const links = new Set(), tags = [];
  const e = r.embed?.external?.uri ?? r.embed?.media?.external?.uri; const card = r.embed?.external ?? r.embed?.media?.external; if (e) links.add(e);
  const bytes = r.facets?.length ? Buffer.from(r.text ?? "") : null;
  for (const f of r.facets ?? []) for (const x of f.features ?? []) {
    if (x.uri) links.add(x.uri);
    if (x.did && x.did !== did) { tags.push(x.did); handles[x.did] ??= bytes.subarray(f.index?.byteStart, f.index?.byteEnd).toString().replace(/^@/, "").toLowerCase(); }
  }
  const self = `${did.replace(/^did:(?:plc:)?/, "")}/${commit.rkey}`, root = short(r.reply?.root?.uri), quoted = short(r.embed?.record?.uri ?? r.embed?.record?.record?.uri);
  const told = new Set(); for (const l of links) { const n = pageOf(l, l === e ? card : null, time_us / 1e6, r.langs); if (n !== undefined) told.add(n); }
  for (const n of told) { pages[n].shared.add(did); for (const t of tags) pages[n].tagged.add(t); const thread = root ?? self; if (!threads.has(thread)) threads.set(thread, new Set()); threads.get(thread).add(n); }
  if (told.size) ofPost.set(self, told);
  if (root) answers.push([root, did]); if (quoted) answers.push([quoted, did]);
}
const began = Date.now(), SERVERS = ["jetstream1.us-east", "jetstream2.us-east", "jetstream1.us-west", "jetstream2.us-west"], PARTS = 12;
const reached = [];
await Promise.all(Array.from({ length: PARTS }, (_, p) => new Promise((done) => {
  const from = began - HOURS * 3600e3 * (1 - p / PARTS), to = began - HOURS * 3600e3 * (1 - (p + 1) / PARTS); let cursor = from * 1000, tries = 0;
  const open = () => {
    const ws = new WebSocket(`wss://${SERVERS[(p + tries) % 4]}.bsky.network/subscribe?wantedCollections=app.bsky.feed.post&cursor=${Math.round(cursor)}`); let over = false;
    const end = (ok) => { if (over) return; over = true; clearInterval(clock); try { ws.close(); } catch {} if (ok || ++tries > 60) { reached[p] = (cursor / 1000 - from) / (to - from); done(); } else setTimeout(open, 2000); };
    let last = Date.now(); const clock = setInterval(() => { if (Date.now() - began > LIMIT) end(true); else if (Date.now() - last > 30_000) end(false); }, 1000);
    ws.onmessage = ({ data }) => { last = Date.now(); let m; try { m = JSON.parse(data); } catch { return; } if (!m.time_us) return; if (m.time_us - cursor > 0) cursor = m.time_us; if (m.time_us / 1000 >= to) return end(true); try { take(m); } catch {} };
    ws.onerror = () => end(false); ws.onclose = () => end(false);
  };
  open();
})));
for (const [post, did] of answers) for (const n of ofPost.get(post) ?? []) pages[n].answered.add(did);
console.log("RESULT", posts, "Bluesky posts read in", Math.round((Date.now() - began) / 1000), "s; parts read", reached.map((x) => Math.round(x * 100) + "%").join(" "));
const fedi = ["mastodon.social", "mastodon.online", "mstdn.social", "mastodon.world", "mas.to", "troet.cafe", "mamot.fr", "masto.es", "mstdn.jp", "infosec.exchange"]; let fediPosts = 0, fediPages = new Set();
const get = async (u) => { try { const r = await fetch(u, { signal: AbortSignal.timeout(15_000), headers: { "user-agent": "same-event-trial/3.0" } }); return r.ok ? await r.json() : []; } catch { return []; } };
await Promise.all(fedi.map(async (server) => {
  const full = (a) => (a.includes("@") ? a : `${a}@${server}`).toLowerCase();
  for (const offset of [0, 20, 40]) for (const link of await get(`https://${server}/api/v1/trends/links?limit=20&offset=${offset}`)) {
    const n = pageOf(link.url, link, Date.now() / 1000, link.language ? [link.language] : []); if (n === undefined) continue;
    for (const s of await get(`https://${server}/api/v1/timelines/link?limit=40&url=${encodeURIComponent(link.url)}`)) {
      fediPosts += 1; fediPages.add(n); pages[n].shared.add(full(s.account.acct));
      for (const m of s.mentions ?? []) { const a = full(m.acct); pages[n].tagged.add(a); handles[a] = a; }
    }
  }
}));
const family = (h) => { const l = h.split("."); return l.slice(/\.(?:co|com|org|net|or|ne)\.\w\w$/.test(h) ? -3 : -2).join("."); };
const LANGS = new Set(["en", "de", "fr", "es", "pt", "ja"]), perSite = {};
const lead = (r) => Object.entries(r.langs).sort((a, b) => b[1] - a[1])[0]?.[0];
const chosen = rows.map((_, n) => n).filter((n) => pages[n].shared.size >= LEAST && rows[n].title.length >= 20 && LANGS.has(lead(rows[n]))).sort((a, b) => pages[b].shared.size - pages[a].shared.size)
  .filter((n) => { const p = family(pageKey(rows[n].url).split("/")[0]); perSite[p] = (perSite[p] ?? 0) + 1; return perSite[p] <= 60; }).slice(0, MOST);
const news = chosen.map((n) => { const r = rows[n], site = pageKey(r.url).split("/")[0]; return { lang: lead(r), title: r.title.replace(/\s+/g, " "), text: r.text.replace(/\s+/g, " "), at: r.at, site, by: "", tags: [], url: r.url, pub: family(site) }; });
const place = new Map(chosen.map((n, i) => [n, i])), kept = chosen.map((n) => pages[n]), count = {}; for (const r of news) count[r.lang] = (count[r.lang] ?? 0) + 1;
const sizes = kept.map((p) => p.shared.size).sort((a, b) => a - b);
console.log("RESULT", rows.length, "pages linked;", news.length, "pages of", new Set(news.map((r) => r.pub)).size, "sites that", LEAST, "or more people shared", JSON.stringify(count), "people a page: middle", sizes[sizes.length >> 1], "most", sizes.at(-1), "; with a tagged account", kept.filter((p) => p.tagged.size).length, "answered", kept.filter((p) => p.answered.size).length);
const ties = [...threads.values()].map((t) => [...t].flatMap((n) => (place.has(n) ? [place.get(n)] : []))).filter((t) => t.length > 1), used = new Set(kept.flatMap((p) => [...p.tagged]));
writeFileSync(`${folder}/news.json`, JSON.stringify(news)); writeFileSync(`${folder}/text.json`, JSON.stringify(news.map((r) => ({ title: `${r.title}. ${r.text}`.slice(0, 600) }))));
writeFileSync(`${folder}/posts.json`, JSON.stringify({ pages: kept.map((p) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, [...v]]))), handles: Object.fromEntries(Object.entries(handles).filter(([a]) => used.has(a))), threads: ties }));
process.exit(0);
