/**
 * Reads public posts that hold a word with a sexual and an everyday sense, and what the labelers we subscribe to
 * said of them, for the sense model to learn from: new posts of both networks, posts Bluesky's labeler marked over
 * two weeks, and everything Blacksky's labeler marked by hand. They stay on this machine; the log gets totals only.
 * Left out: any mention of a minor, posts taken down or hidden, and accounts that ask not to be used (no-AI tags in
 * the bio, not indexable, signed-out viewing off) or give an age under 18.
 */
import { writeFileSync } from "node:fs";
import { decodeFirst } from "cborg";
import { ContentTermFilter, activityPubTermFields, atprotoTermFields } from "../../src/content-terms/ContentTermFilter.js";
import { contextOf } from "../../src/content-terms/TermSense.js";
import { LABELERS, MAIN, MINORS, NO_AI, TERMS, YOUNG_PROFILE } from "./shared.js";

const OUT = process.argv[2]!;
const QUICK = process.env["TERM_SENSE_QUICK"] === "1";
/** Newer than anything either classifier learned from. */
const SINCE = Date.parse("2026-12-26T14:00:00Z");
const MINUTES = QUICK ? 0.4 : 20;
/** The posts the present classifier may have learned from. */
const LEARNED_FROM = [Date.parse("2026-12-25T04:00:00Z"), Date.parse("2026-12-26T11:35:00Z")] as const;
const filter = new ContentTermFilter({ mode: "report", terms: TERMS, alwaysReject: [] });
const main = new Set(new ContentTermFilter({ mode: "report", terms: MAIN, alwaysReject: [] }).terms.map(({ key }) => key));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Source = "new" | "bluesky" | "blacksky";
interface Post {
  net: "at" | "ap"; source: Source; id: string; author: string; term: string; text: string; lang: string; picture: boolean; self: string[];
  bluesky: string[]; blacksky: string[]; learned: boolean; /** Seconds from the post to Bluesky's first adult mark. */ markedAfter: number | null;
}
const CAPS: Record<Source, [main: number, more: number]> = { new: [160, 15], bluesky: [0, 0], blacksky: [1000, 1000] };
const posts: Post[] = [];
const perTerm = new Map<string, number>(), perAuthor = new Map<string, number>(), seen = new Set<string>();
const left = { minors: 0, takenDown: 0, asked: 0, gone: 0 };
const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

function take(source: Source, net: "at" | "ap", id: string, author: string, fields: { texts: string[]; hashtags: string[] }, rest: Pick<Post, "lang" | "picture" | "self"> & { at: number }): boolean {
  const match = filter.match(fields);
  if (!match && source !== "blacksky") return false;
  if (MINORS.test([...fields.texts, ...fields.hashtags].join("\n"))) { left.minors += 1; return false; }
  const term = match?.term.key ?? "(none)";
  const text = contextOf(fields, match?.term ?? { pattern: /(?!)/u });
  const same = text.toLowerCase().replace(/\P{L}+/gu, "");
  if (same.length < 8 || seen.has(same)) return false;
  const cap = CAPS[source][main.has(term) ? 0 : 1], count = `${source} ${term}`;
  if ((perTerm.get(count) ?? 0) >= cap || (perAuthor.get(author) ?? 0) >= 3) return false;
  seen.add(same); bump(perTerm, count); bump(perAuthor, author);
  const { at, ...known } = rest;
  posts.push({ net, source, id, author, term, text, ...known, bluesky: [], blacksky: [], markedAfter: null, learned: at >= LEARNED_FROM[0] && at <= LEARNED_FROM[1] });
  return true;
}
function takeRecord(source: Source, uri: string, record: any, at: number): boolean {
  if (typeof record?.text !== "string" || record.bridgyOriginalUrl) return false;
  const tags = (record.facets ?? []).flatMap((facet: any) => facet?.features ?? []).map((feature: any) => feature?.tag).filter((tag: unknown) => typeof tag === "string");
  const media = record.embed?.media ?? record.embed;
  return take(source, "at", uri, uri.split("/")[2]!, atprotoTermFields(record, null, tags), {
    lang: String(record.langs?.[0] ?? "").slice(0, 2), picture: /images|video|gallery/u.test(String(media?.$type)), at,
    self: (record.labels?.values ?? []).map((label: any) => String(label?.val)),
  });
}

let read = 0;
async function atproto(): Promise<void> {
  // A quick look at the raw line first: hardly any post holds one of the words.
  const loose = new RegExp(TERMS.map((word) => word.replace(" ", ".?")).join("|"), "iu");
  const end = Date.now() + MINUTES * 60_000, newest = Date.now() - 45 * 60_000;
  let cursor = SINCE * 1000;
  while (Date.now() < end && cursor < newest * 1000) {
    await new Promise<void>((resolve) => {
      const socket = new WebSocket(`wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post&cursor=${cursor}`);
      const timer = setTimeout(() => socket.close(), end - Date.now());
      socket.onclose = () => { clearTimeout(timer); setTimeout(resolve, 1000); };
      socket.onerror = () => socket.close();
      socket.onmessage = ({ data }) => {
        const line = String(data);
        if (++read % 1000 === 0) {
          cursor = Number(/"time_us":(\d+)/u.exec(line)?.[1] ?? cursor);
          if (cursor > newest * 1000) socket.close();
        }
        if (!loose.test(line)) return;
        try {
          const event = JSON.parse(line);
          if (event?.commit?.operation === "create") takeRecord("new", `at://${event.did}/app.bsky.feed.post/${event.commit.rkey}`, event.commit.record, event.time_us / 1000);
        } catch { /* Not a post. */ }
      };
    });
  }
  console.log(`read ${read} new posts, up to ${new Date(cursor / 1000).toISOString()}`);
}

const answers: Record<string, number> = {};
async function fediverse(): Promise<void> {
  const servers = QUICK ? [] : ["mastodon.social", "mstdn.social", "mas.to", "mastodon.world", "universeodon.com"];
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
            const note = String(account?.note).replace(/<[^>]*>/gu, " ");
            if (Date.parse(status?.created_at) < SINCE || status?.visibility !== "public" || !account || account.noindex || account.indexable === false || NO_AI.test(note) || YOUNG_PROFILE.test(note)) continue;
            const names = (status.tags ?? []).map((entry: any) => String(entry.name));
            const fields = activityPubTermFields({ type: "Note", content: status.content, summary: status.spoiler_text, tag: names.map((name: string) => ({ type: "Hashtag", name })),
              attachment: (status.media_attachments ?? []).map((media: any) => ({ name: media.description ?? "" })) });
            take("new", "ap", status.uri, account.uri ?? account.url, fields, { lang: String(status.language ?? "").slice(0, 2), picture: (status.media_attachments ?? []).length > 0, self: [], at: Date.parse(status.created_at) });
          }
          if (list.length < 40) break;
          before = `&max_id=${list.at(-1).id}`;
        } catch { answers[`${server} failed`] = (answers[`${server} failed`] ?? 0) + 1; break; }
        await wait(1500);
      }
    }
  }));
}

/** Bluesky's API, never more than about seven requests a second in all (its limit is ten). */
let turn = Promise.resolve<unknown>(undefined);
const get = async (method: string, name: string, values: string[]) => {
  for (let i = 0; i < 4; i += 1) {
    await (turn = turn.then(() => wait(140)));
    try {
      const response = await fetch(`https://public.api.bsky.app/xrpc/${method}?${values.map((value) => `${name}=${encodeURIComponent(value)}`).join("&")}`, {
        headers: { "atproto-accept-labelers": Object.values(LABELERS).join(",") }, signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) return await response.json() as any;
      if (response.status === 429) await wait(30_000);
    } catch { /* Again. */ }
    await wait(1000);
  }
  return null;
};
const batches = <T>(items: T[]) => Array.from({ length: Math.ceil(items.length / 25) }, (_, i) => items.slice(i * 25, i * 25 + 25));
async function side<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const open = [...items];
  await Promise.all(Array.from({ length: 5 }, async () => { for (let item = open.shift(); item !== undefined; item = open.shift()) await work(item); }));
}

interface Label { seq: number; uri: string; val: string }
function labelStream(endpoint: string, cursor: number | null, most: number): Promise<Label[]> {
  return new Promise((resolve) => {
    const out: Label[] = [];
    const socket = new WebSocket(`${endpoint.replace("https", "wss")}/xrpc/com.atproto.label.subscribeLabels${cursor === null ? "" : `?cursor=${cursor}`}`);
    socket.binaryType = "arraybuffer";
    let quiet = setTimeout(() => socket.close(), 30_000);
    socket.onclose = () => { clearTimeout(quiet); resolve(out); };
    socket.onerror = () => socket.close();
    socket.onmessage = ({ data }) => {
      const [header, rest] = decodeFirst(new Uint8Array(data as ArrayBuffer));
      if (header?.t !== "#labels") return;
      const [body] = decodeFirst(rest);
      for (const label of body.labels) if (!label.neg) out.push({ seq: body.seq, uri: label.uri, val: label.val });
      clearTimeout(quiet); quiet = setTimeout(() => socket.close(), 8000);
      if (out.length >= most) socket.close();
    };
  });
}
const REFUSED = ["!takedown", "!hide", "!suspend", "non-consensual-intimate-imagery", "normalization-of-sexual-violence"];
const byHand = new Map<string, string[]>(), refused = new Set<string>();
async function labelled(): Promise<void> {
  const endpoint = async (did: string) => ((await (await fetch(`https://plc.directory/${did}`)).json() as any).service).find((entry: any) => entry.id.endsWith("#atproto_labeler")).serviceEndpoint as string;
  // Its labels come from its own stream: Bluesky's API returns none of them.
  const marked = async (source: Source, labels: Label[], values: string[]) => {
    const uris = [...new Set(labels.filter(({ uri, val }) => values.includes(val) && uri.split("/")[3] === "app.bsky.feed.post").map(({ uri }) => uri))];
    let taken = 0;
    await side(batches(uris), async (batch) => {
      for (const post of (await get("app.bsky.feed.getPosts", "uris", batch))?.posts ?? []) if (takeRecord(source, post.uri, post.record, Date.parse(post.record?.createdAt))) taken += 1;
    });
    for (const { uri, val } of labels) if (values.includes(val)) byHand.set(uri, [...(byHand.get(uri) ?? []), val]);
    console.log(`${source}: ${labels.length} labels read, ${uris.length} posts looked at, ${taken} taken`);
  };
  const labels = await labelStream(await endpoint(LABELERS.blacksky), 0, QUICK ? 3000 : 1e7);
  for (const { uri, val } of labels) if (REFUSED.includes(val)) refused.add(uri);
  await marked("blacksky", labels, ["porn", "sexual", "nudity"]);
}
await Promise.all([atproto(), fediverse(), labelled()]);

/** What both labelers say of every ATProto post now, and who asked to be left alone. */
const at = posts.filter(({ net }) => net === "at");
const out = new Set<string>(), found = new Map<string, Pick<Post, "bluesky" | "blacksky" | "markedAfter">>();
await side(batches([...new Set(at.map(({ author }) => author))]), async (batch) => {
  const known = new Set<string>();
  for (const profile of (await get("app.bsky.actor.getProfiles", "actors", batch))?.profiles ?? []) {
    known.add(profile.did);
    const text = `${profile.displayName ?? ""}\n${profile.description ?? ""}`;
    if (NO_AI.test(text) || YOUNG_PROFILE.test(text) || (profile.labels ?? []).some((label: any) => ["!no-unauthenticated", "!hide", "!takedown", "!suspend"].includes(label.val))) out.add(profile.did);
  }
  for (const did of batch) if (!known.has(did)) out.add(did);
});
await side(batches(at.filter(({ author }) => !out.has(author)).map(({ id }) => id)), async (batch) => {
  for (const post of (await get("app.bsky.feed.getPosts", "uris", batch))?.posts ?? []) {
    const by = (did: string) => (post.labels ?? []).filter((label: any) => label.src === did && !label.neg).map((label: any) => String(label.val));
    const marks = (post.labels ?? []).filter((label: any) => label.src === LABELERS.bluesky && ["porn", "sexual"].includes(label.val)).map((label: any) => Date.parse(label.cts));
    const says = { bluesky: by(LABELERS.bluesky), blacksky: byHand.get(post.uri) ?? [], markedAfter: marks.length ? (Math.min(...marks) - Date.parse(post.indexedAt)) / 1000 : null };
    if (says.bluesky.some((value) => REFUSED.includes(value)) || refused.has(post.uri) || refused.has(post.author.did)) left.takenDown += 1;
    else found.set(post.uri, says);
  }
});
left.asked = at.filter(({ author }) => out.has(author)).length;
left.gone = at.length - left.asked - left.takenDown - found.size;
const kept = posts.filter((post) => post.net === "ap" || found.has(post.id)).map((post) => ({ ...post, ...found.get(post.id) }));
const count = (items: string[]) => Object.fromEntries(Object.entries(Object.groupBy(items, (item) => item)).map(([name, list]) => [name, list!.length] as const).sort((a, b) => b[1] - a[1]).slice(0, 80));
console.log(JSON.stringify({ matched: posts.length, leftOut: left, kept: kept.length, pictures: kept.filter(({ picture }) => picture).length, learned: kept.filter(({ learned }) => learned).length, fediverseAnswers: answers }));
console.log(JSON.stringify(count(kept.map(({ net, source }) => `${net} ${source}`))), JSON.stringify(count(kept.map(({ lang }) => lang))));
for (const who of ["bluesky", "blacksky"] as const) console.log(who, JSON.stringify(count(kept.flatMap((post) => post[who].map((value) => `${value} ${post.picture ? "with a picture" : "words only"}`)))));
console.log(JSON.stringify(count(kept.map(({ term }) => term))));
writeFileSync(OUT, JSON.stringify(kept));
process.exit(0);
