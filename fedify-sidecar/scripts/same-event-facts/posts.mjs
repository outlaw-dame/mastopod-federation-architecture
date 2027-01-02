// Who shares these articles in public posts, who answers them and which accounts they tag: Bluesky's open stream of the last
// hours, and posts about the links that trend on fediverse servers. Only counts are printed; nothing is kept after the run.
import { readFileSync, writeFileSync } from "node:fs";
const folder = process.argv[2], rows = JSON.parse(readFileSync(`${folder}/news.json`, "utf8"));
const HOURS = Number(process.env.HOURS ?? 30), LIMIT = Number(process.env.MINUTES ?? 12) * 60_000;
export const pageKey = (address) => {
  try {
    const u = new URL(address); let host = u.hostname.toLowerCase().replace(/^(?:www\d?|amp|m|edition)\./, "").replace(/^bbc\.co\.uk$/, "bbc.com");
    const path = decodeURI(u.pathname).replace(/\/(?:amp)?\/*$/, "").replace(/\.amp$/, "").toLowerCase();
    return path.length < 6 ? null : /\d|-/.test(path) ? host + path : host + path + u.search;
  } catch { return null; }
};
const at = new Map(); rows.forEach((r, n) => { const k = pageKey(r.url); if (k) at.set(k, n); });
const hosts = new Set([...at.keys()].map((k) => k.split("/")[0]));
const pages = rows.map(() => ({ shared: new Set(), answered: new Set(), tagged: new Set() }));
const handles = {}, ofPost = new Map(), threads = new Map(), answers = []; let posts = 0;
const short = (uri) => { const m = /^at:\/\/did:(?:plc:)?([^/]+)\/app\.bsky\.feed\.post\/(.+)$/.exec(uri ?? ""); return m ? `${m[1]}/${m[2]}` : null; };
function take({ did, commit }) {
  const r = commit?.record; if (commit?.operation !== "create" || !r) return;
  posts += 1; const links = new Set(), tags = [];
  const e = r.embed?.external?.uri ?? r.embed?.media?.external?.uri; if (e) links.add(e);
  const bytes = r.facets?.length ? Buffer.from(r.text ?? "") : null;
  for (const f of r.facets ?? []) for (const x of f.features ?? []) {
    if (x.uri) links.add(x.uri);
    if (x.did && x.did !== did) { tags.push(x.did); handles[x.did] ??= bytes.subarray(f.index?.byteStart, f.index?.byteEnd).toString().replace(/^@/, "").toLowerCase(); }
  }
  const self = `${did.replace(/^did:(?:plc:)?/, "")}/${commit.rkey}`, root = short(r.reply?.root?.uri), quoted = short(r.embed?.record?.uri ?? r.embed?.record?.record?.uri);
  const told = new Set(); for (const l of links) { const k = pageKey(l); if (k && hosts.has(k.split("/")[0]) && at.has(k)) told.add(at.get(k)); }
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
    const end = (ok) => { if (over) return; over = true; clearInterval(clock); try { ws.close(); } catch {} if (ok || ++tries > 5) { reached[p] = (cursor / 1000 - from) / (to - from); done(); } else setTimeout(open, 2000); };
    let last = Date.now(); const clock = setInterval(() => { if (Date.now() - began > LIMIT) end(true); else if (Date.now() - last > 30_000) end(false); }, 1000);
    ws.onmessage = ({ data }) => { last = Date.now(); let m; try { m = JSON.parse(data); } catch { return; } if (!m.time_us) return; cursor = m.time_us; if (m.time_us / 1000 >= to) return end(true); try { take(m); } catch {} };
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
    const n = at.get(pageKey(link.url)); if (n === undefined) continue;
    for (const s of await get(`https://${server}/api/v1/timelines/link?limit=40&url=${encodeURIComponent(link.url)}`)) {
      fediPosts += 1; fediPages.add(n); pages[n].shared.add(full(s.account.acct));
      for (const m of s.mentions ?? []) { const a = full(m.acct); pages[n].tagged.add(a); handles[a] = a; }
    }
  }
}));
const some = (k) => pages.filter((p) => p[k].size).length;
console.log("RESULT", fediPosts, "fediverse posts about", fediPages.size, "articles");
console.log("RESULT of", rows.length, "articles:", some("shared"), "shared,", pages.filter((p) => p.shared.size > 2).length, "by three or more,", some("answered"), "answered,", some("tagged"), "with a tagged account;", [...threads.values()].filter((t) => t.size > 1).length, "threads with several articles");
writeFileSync(`${folder}/posts.json`, JSON.stringify({ pages: pages.map((p) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, [...v]]))), handles, threads: [...threads.values()].filter((t) => t.size > 1).map((t) => [...t]) }));
process.exit(0);
