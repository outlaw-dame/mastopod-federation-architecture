/**
 * Reads public posts that hold a word with a sexual and an everyday sense, for the sense model to learn from.
 * They stay on this machine, and the log gets totals only: no text, name or address.
 * Accounts that ask not to be used (no-AI tags in the bio, not indexable, signed-out viewing off) are left out.
 */
import { writeFileSync } from "node:fs";
import { ContentTermFilter, activityPubTermFields, atprotoTermFields } from "../../src/content-terms/ContentTermFilter.js";
import { contextOf } from "../../src/content-terms/TermSense.js";

const OUT = process.argv[2]!;
const HOURS = Number(process.env["TRIAL_HOURS"] ?? 24);
const MINUTES = Number(process.env["TRIAL_MINUTES"] ?? 25);
/** Words with both senses; the first ones come in more often, because they are the hardest. */
const MAIN = "cum,furry,cock,pussy,fem boy,fem boys,fem boi,fem boyz,futa,incest,gay sex,pegging,gooner,gooners,goonerz,scat".split(",");
const MORE = ("furries,fursuit,gooning,futanari,dick,tits,boobs,breast,nude,naked,strip,facial,bareback,escort,bondage,latex,kink,fetish,hentai,porn,nsfw,horny,"
  + "bulge,milf,twink,bussy,slut,thong,topless,sex,sexual,anal,creampie,bdsm,yiff,onlyfans,cuck,edging,stripper,lesbian,erotic,lingerie,orgasm,vagina,penis").split(",");
const PER_MAIN = 900, PER_MORE = 110, PER_AUTHOR = 3;
const filter = new ContentTermFilter({ mode: "report", terms: [...MAIN, ...MORE], alwaysReject: [] });
const main = new Set(new ContentTermFilter({ mode: "report", terms: MAIN, alwaysReject: [] }).terms.map(({ key }) => key));
const NO_AI = /#\s?(no_?(ai|index|indexing|crawl|crawling|scrape|scraping|bots?|llms?)|robotstxt)\b/iu;
const ADULT = new Set(["porn", "sexual", "nudity"]);

interface Post { net: "at" | "ap"; id: string; author: string; term: string; field: string; text: string; lang: string; adult: boolean }
const posts: Post[] = [];
const perTerm = new Map<string, number>(), perAuthor = new Map<string, number>(), seen = new Set<string>();
function take(net: "at" | "ap", id: string, author: string, fields: { texts: string[]; hashtags: string[] }, lang: string, adult: boolean): void {
  const match = filter.match(fields);
  if (!match) return;
  const term = match.term.key;
  const text = contextOf(fields, match.term);
  const same = text.toLowerCase().replace(/\P{L}+/gu, "");
  if (same.length < 8 || seen.has(same)) return;
  if ((perTerm.get(term) ?? 0) >= (main.has(term) ? PER_MAIN : PER_MORE) || (perAuthor.get(author) ?? 0) >= PER_AUTHOR) return;
  seen.add(same);
  perTerm.set(term, (perTerm.get(term) ?? 0) + 1);
  perAuthor.set(author, (perAuthor.get(author) ?? 0) + 1);
  posts.push({ net, id, author, term, field: match.field, text, lang, adult });
}

let read = 0;
async function atproto(): Promise<void> {
  // A quick look at the raw line first: hardly any post holds one of the words.
  const loose = new RegExp([...MAIN, ...MORE].map((word) => word.replace(" ", ".?")).join("|"), "iu");
  const end = Date.now() + MINUTES * 60_000;
  let cursor = (Date.now() - HOURS * 3_600_000) * 1000;
  while (Date.now() < end && cursor < (Date.now() - 60_000) * 1000) {
    await new Promise<void>((resolve) => {
      const socket = new WebSocket(`wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post&cursor=${cursor}`);
      const timer = setTimeout(() => socket.close(), end - Date.now());
      socket.onclose = () => { clearTimeout(timer); setTimeout(resolve, 1000); };
      socket.onerror = () => socket.close();
      socket.onmessage = ({ data }) => {
        const line = String(data);
        if (++read % 1000 === 0) {
          cursor = Number(/"time_us":(\d+)/u.exec(line)?.[1] ?? cursor);
          if (cursor > (Date.now() - 60_000) * 1000) socket.close();
        }
        if (!loose.test(line)) return;
        try {
          const event = JSON.parse(line);
          const record = event?.commit?.operation === "create" ? event.commit.record : null;
          if (typeof record?.text !== "string" || record.bridgyOriginalUrl) return;
          const tags = (record.facets ?? []).flatMap((facet: any) => facet?.features ?? []).map((feature: any) => feature?.tag).filter((tag: unknown) => typeof tag === "string");
          const adult = (record.labels?.values ?? []).some((label: any) => ADULT.has(label?.val));
          take("at", `at://${event.did}/app.bsky.feed.post/${event.commit.rkey}`, event.did, atprotoTermFields(record, null, tags), String(record.langs?.[0] ?? "").slice(0, 2), adult);
        } catch { /* Not a post. */ }
      };
    });
  }
}

const answers: Record<string, number> = {};
async function fediverse(): Promise<void> {
  const servers = process.env["TERM_SENSE_QUICK"] ? [] : ["mastodon.social", "mstdn.social", "mas.to", "mastodon.world", "universeodon.com"];
  const tags = [...MAIN.map((word) => word.replace(" ", "")), "nsfw", "furryart", "fursuit", "yiff", "hentai", "kink", "lgbtq", "arsenal", "femboyfriday"];
  await Promise.all(servers.map(async (server) => {
    for (const tag of tags) {
      let before = "";
      for (let page = 0; page < 3; page += 1) {
        try {
          const response = await fetch(`https://${server}/api/v1/timelines/tag/${tag}?limit=40${before}`, { headers: { "user-agent": "term-sense-trial/1.0" }, signal: AbortSignal.timeout(10_000) });
          answers[`${server} ${response.status}`] = (answers[`${server} ${response.status}`] ?? 0) + 1;
          if (!response.ok) { if ([401, 403, 422, 429].includes(response.status)) return; break; }
          const list = await response.json() as any[];
          for (const status of list) {
            const account = status?.account;
            if (status?.visibility !== "public" || !account || account.noindex || account.indexable === false || NO_AI.test(String(account.note).replace(/<[^>]*>/gu, ""))) continue;
            const names = (status.tags ?? []).map((entry: any) => String(entry.name));
            const fields = activityPubTermFields({ type: "Note", content: status.content, summary: status.spoiler_text, tag: names.map((name: string) => ({ type: "Hashtag", name })),
              attachment: (status.media_attachments ?? []).map((media: any) => ({ name: media.description ?? "" })) });
            take("ap", status.uri, account.uri ?? account.url, fields, String(status.language ?? "").slice(0, 2), status.sensitive === true && names.some((name: string) => /^(nsfw|porn|yiff|hentai)/iu.test(name)));
          }
          if (list.length < 40) break;
          before = `&max_id=${list.at(-1).id}`;
        } catch { answers[`${server} failed`] = (answers[`${server} failed`] ?? 0) + 1; break; }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }));
}
await Promise.all([atproto(), fediverse()]);

/** What the network's own moderation says of the ATProto posts, and who asked to be left alone. */
const get = async (method: string, name: string, values: string[]) => {
  for (let i = 0; i < 3; i += 1) {
    try {
      const response = await fetch(`https://public.api.bsky.app/xrpc/${method}?${values.map((value) => `${name}=${encodeURIComponent(value)}`).join("&")}`, { signal: AbortSignal.timeout(15_000) });
      if (response.ok) return await response.json() as any;
    } catch { /* Again. */ }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return null;
};
const batches = <T>(items: T[]) => Array.from({ length: Math.ceil(items.length / 25) }, (_, i) => items.slice(i * 25, i * 25 + 25));
const at = posts.filter(({ net }) => net === "at");
const out = new Set<string>(), adultPosts = new Set<string>(), found = new Set<string>();
for (const batch of batches([...new Set(at.map(({ author }) => author))])) {
  const known = new Set<string>();
  for (const profile of (await get("app.bsky.actor.getProfiles", "actors", batch))?.profiles ?? []) {
    known.add(profile.did);
    if (NO_AI.test(profile.description ?? "") || (profile.labels ?? []).some((label: any) => label.val === "!no-unauthenticated")) out.add(profile.did);
  }
  for (const did of batch) if (!known.has(did)) out.add(did);
}
for (const batch of batches(at.filter(({ author }) => !out.has(author)).map(({ id }) => id))) {
  for (const post of (await get("app.bsky.feed.getPosts", "uris", batch))?.posts ?? []) {
    found.add(post.uri);
    if ((post.labels ?? []).some((label: any) => ADULT.has(label.val))) adultPosts.add(post.uri);
  }
}
const kept = posts.filter((post) => post.net === "ap" || found.has(post.id)).map((post) => ({ ...post, adult: post.adult || adultPosts.has(post.id) }));
const count = (items: Post[], key: (post: Post) => string) => Object.fromEntries(Object.entries(Object.groupBy(items, key)).map(([name, list]) => [name, list!.length] as const).sort((a, b) => b[1] - a[1]).slice(0, 70));
console.log(JSON.stringify({ read, matched: posts.length, authorsLeftOut: out.size, kept: kept.length, adult: kept.filter(({ adult }) => adult).length, nets: count(kept, ({ net }) => net), langs: count(kept, ({ lang }) => lang), fediverseAnswers: answers }));
console.log(JSON.stringify(count(kept, ({ term }) => term)));
writeFileSync(OUT, JSON.stringify(kept));
