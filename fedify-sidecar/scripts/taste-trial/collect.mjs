/**
 * Collects everyday public posts of both networks, for trying how well open models tell what "More like this" and "Less
 * like this" mean. They stay on this machine; the log gets totals only. Left out: replies, adult and labelled posts, posts
 * with few words, and accounts that ask not to be used (no-AI tags in the bio, not indexable, signed-out viewing off).
 */
import { writeFileSync } from "node:fs";
const OUT = process.argv[2], QUICK = process.env.TASTE_QUICK === "1";
const AT = QUICK ? 30 : 1700, AP = QUICK ? 10 : 700, HOURS = QUICK ? 2 : 24;
const NO_AI = /#\s?(no_?(ai|index|indexing|crawl|crawling|scrape|scraping|bots?|llms?)|robotstxt)\b/iu;
const ADULT = /\b(nsfw|porn|onlyfans|hentai|horny|xxx|nudes?|sex|sexy|fetish|kink|cock|cum|pussy|bdsm)\b/iu;
const SERVERS = ["mstdn.social", "mas.to", "mastodon.world", "mastodon.social", "universeodon.com"];
const TAGS = "news politics uspolitics climate sports football nba tennis music nowplaying vinyl movies tv anime gaming videogames boardgames tech ai linux opensource privacy science space history books writing poetry photography art knitting cooking food travel fitness gardening cats dogs birds nature economy jobs cars bluesky fediverse mentalhealth fashion introduction".split(" ");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plain = (text) => text.replace(/https?:\/\/\S+/giu, " ").replace(/\s+/gu, " ").trim();
const letters = (text) => text.replace(/[#@][\p{L}\p{N}_.@-]+/gu, " ").match(/\p{L}/gu)?.length ?? 0;
const posts = [], authors = new Set(), texts = new Set();

function take(net, id, author, raw, lang) {
  const text = plain(raw).slice(0, 1000), same = text.toLowerCase().replace(/\P{L}+/gu, "");
  if (letters(text) < 40 || ADULT.test(text) || NO_AI.test(text) || authors.has(author) || texts.has(same)) return;
  authors.add(author); texts.add(same); posts.push({ net, id, author, text, lang: String(lang ?? "").slice(0, 2) });
}

async function atproto() {
  for (let hour = 1; hour <= HOURS; hour += 1) {
    const before = posts.length, most = Math.ceil((AT * 1.3) / HOURS);
    await new Promise((resolve) => {
      const socket = new WebSocket(`wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post&cursor=${(Date.now() - hour * 3_600_000) * 1000}`);
      const timer = setTimeout(() => socket.close(), 40_000);
      socket.onclose = () => { clearTimeout(timer); resolve(); };
      socket.onerror = () => socket.close();
      socket.onmessage = ({ data }) => {
        try {
          const event = JSON.parse(String(data)), record = event.commit?.record;
          if (event.commit?.operation !== "create" || record?.reply || record?.labels || record?.bridgyOriginalUrl || typeof record?.text !== "string") return;
          // One in four, so that no moment or language crowds out the rest.
          if (Math.random() < 0.25) take("at", `at://${event.did}/app.bsky.feed.post/${event.commit.rkey}`, event.did, record.text, record.langs?.[0]);
          if (posts.length - before >= most) socket.close();
        } catch { /* Not a post. */ }
      };
    });
  }
  const own = posts.filter(({ net }) => net === "at"), keep = new Set();
  for (let i = 0; i < own.length; i += 25) {
    const batch = own.slice(i, i + 25);
    const get = async (method, name, values) => {
      await wait(150);
      const response = await fetch(`https://public.api.bsky.app/xrpc/${method}?${values.map((value) => `${name}=${encodeURIComponent(value)}`).join("&")}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
      return response?.ok ? response.json() : {};
    };
    const fine = new Set(((await get("app.bsky.actor.getProfiles", "actors", batch.map(({ author }) => author))).profiles ?? [])
      .filter((p) => !NO_AI.test(p.description ?? "") && !(p.labels ?? []).length).map(({ did }) => did));
    for (const post of (await get("app.bsky.feed.getPosts", "uris", batch.map(({ id }) => id))).posts ?? []) if (!(post.labels ?? []).length && fine.has(post.author.did)) keep.add(post.uri);
  }
  return keep;
}

const answers = {};
async function fediverse() {
  const perTag = Math.ceil((AP * 1.2) / TAGS.length / 2);
  await Promise.all((QUICK ? SERVERS.slice(0, 1) : SERVERS).map(async (server, s) => {
    for (const tag of TAGS.filter((_, i) => QUICK ? i < 3 : (i + s) % 5 < 3)) {
      const response = await fetch(`https://${server}/api/v1/timelines/tag/${tag}?limit=40`, { headers: { "user-agent": "taste-trial/1.0" }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
      answers[`${server} ${response?.status ?? "failed"}`] = (answers[`${server} ${response?.status ?? "failed"}`] ?? 0) + 1;
      if (response && [401, 403, 422, 429].includes(response.status)) return;
      const before = posts.length;
      for (const status of response?.ok ? await response.json() : []) {
        const account = status?.account;
        if (posts.length - before >= perTag * 2 || status?.visibility !== "public" || status.sensitive || status.in_reply_to_id || !account || account.bot || account.noindex || account.indexable === false || NO_AI.test(String(account.note))) continue;
        take("ap", status.uri, account.uri ?? account.url, String(status.content).replace(/<\/p>|<br[^>]*>/gu, " ").replace(/<[^>]*>/gu, "").replace(/&#39;/gu, "'").replace(/&quot;/gu, '"').replace(/&amp;/gu, "&"), status.language);
      }
      await wait(1500);
    }
  }));
}
const [keep] = await Promise.all([atproto(), fediverse()]);
const mixed = (list, most) => list.map((post) => [Math.random(), post]).sort((a, b) => a[0] - b[0]).slice(0, most).map(([, post]) => post);
const kept = [...mixed(posts.filter((p) => p.net === "at" && keep.has(p.id)), AT), ...mixed(posts.filter((p) => p.net === "ap"), AP)];
const count = (values) => JSON.stringify(Object.fromEntries(Object.entries(Object.groupBy(values, (v) => v)).map(([k, l]) => [k, l.length]).sort((a, b) => b[1] - a[1]).slice(0, 15)));
console.log("RESULT posts", kept.length, count(kept.map(({ net }) => net)), count(kept.map(({ lang }) => lang)), "servers", JSON.stringify(answers));
if (kept.length < (QUICK ? 10 : 1000)) throw new Error("too few posts");
writeFileSync(OUT, JSON.stringify(kept));
process.exit(0);
