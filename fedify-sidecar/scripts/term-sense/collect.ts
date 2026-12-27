/**
 * Reads public posts that the labelers we subscribe to marked for something other than adult content, and posts of
 * every other sort to tell them from. They stay on this machine; the log gets totals only.
 * Left out: any mention of a minor, posts taken down or hidden, marks taken back, labels about private details or
 * sexual abuse, and accounts that ask not to be used or give an age under 18.
 */
import { writeFileSync } from "node:fs";
import { decodeFirst } from "cborg";
import { activityPubTermFields, atprotoTermFields } from "../../src/content-terms/ContentTermFilter.js";
import { contextOf } from "../../src/content-terms/TermSense.js";
import { spellOutHashtags } from "../../src/content-terms/HashtagWords.js";
import { KIND_OF, STRONG, TALK } from "./kinds.js";
import { LABELERS, MINORS, NO_AI, YOUNG_PROFILE } from "./shared.js";

const OUT = process.argv[2]!;
const QUICK = process.env["TERM_SENSE_QUICK"] === "1";
const REFUSED = ["!takedown", "!hide", "!suspend", "non-consensual-intimate-imagery", "normalization-of-sexual-violence", "doxxing"];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** marked: by a labeler. new, talk, strong, fediverse: to learn and test against. natural: only to count false alarms. */
type Part = "marked" | "new" | "talk" | "strong" | "fediverse" | "natural";
interface Post { net: "at" | "ap"; part: Part; id: string; author: string; text: string; spelled?: string; lang: string; picture: boolean; answer: boolean; marks: string[] }
const CAPS: Record<string, number> = { new: 1800, talk: 1800, strong: 1800, fediverse: 600, natural: 16_000, "antiblack-harassment": 900, intolerant: 2000, rude: 1500 };
const posts: Post[] = [];
const counts = new Map<string, number>(), perAuthor = new Map<string, number>(), seen = new Set<string>();
const left = { minors: 0, takenDown: 0, asked: 0, gone: 0 };
const marks = new Map<string, Set<string>>(), refused = new Set<string>();

const tagsOf = (text: string) => text.match(/[#＃][\p{L}\p{M}\p{N}_]+/gu) ?? [];
function take(part: Part, net: "at" | "ap", id: string, author: string, fields: { texts: string[]; hashtags: string[] }, rest: Pick<Post, "lang" | "picture" | "answer" | "marks">): void {
  const text = contextOf(fields, { pattern: /(?!)/u });
  if (text.replace(/#\S+|\P{L}/gu, "").length < 15) return;
  if (MINORS.test([...fields.texts, ...fields.hashtags].join("\n"))) { left.minors += 1; return; }
  const same = text.toLowerCase().replace(/\P{L}+/gu, "");
  const count = part === "marked" ? rest.marks[0]! : part;
  if (seen.has(same) || (counts.get(count) ?? 0) >= (CAPS[count] ?? 1500) || (perAuthor.get(author) ?? 0) >= 3) return;
  seen.add(same); counts.set(count, (counts.get(count) ?? 0) + 1); perAuthor.set(author, (perAuthor.get(author) ?? 0) + 1);
  // Only where the capitals of a hashtag show words: the rest reads the same but for the sign.
  const words = tagsOf(text).some((tag) => spellOutHashtags(tag).includes(" "));
  posts.push({ part, net, id, author, text, ...(words ? { spelled: spellOutHashtags(text) } : {}), ...rest });
}
function takeRecord(part: Part, uri: string, record: any): void {
  if (typeof record?.text !== "string" || record.bridgyOriginalUrl) return;
  const tags = (record.facets ?? []).flatMap((facet: any) => facet?.features ?? []).map((feature: any) => feature?.tag).filter((tag: unknown) => typeof tag === "string");
  take(part, "at", uri, uri.split("/")[2]!, atprotoTermFields(record, null, tags), {
    lang: String(record.langs?.[0] ?? "").slice(0, 2), picture: /images|video|gallery/u.test(String((record.embed?.media ?? record.embed)?.$type)),
    answer: Boolean(record.reply), marks: [...(marks.get(uri) ?? [])],
  });
}

let read = 0;
/** One day of new posts: a random few of all, and of those about people or in strong words. */
async function atproto(): Promise<void> {
  const end = Date.now() + (QUICK ? 0.4 : 14) * 60_000, newest = Date.now() - 2 * 3_600_000;
  let cursor = (newest - (QUICK ? 0.05 : 24) * 3_600_000) * 1000;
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
        const luck = Math.random();
        const any = luck < 0.01;
        if (!any && !(luck > 0.95 && (TALK.test(line) || STRONG.test(line)))) return;
        try {
          const event = JSON.parse(line);
          if (event?.commit?.operation !== "create") return;
          const text = String(event.commit.record?.text ?? "");
          const part = any ? (Math.random() < 0.12 ? "new" : "natural") : TALK.test(text) ? "talk" : STRONG.test(text) ? "strong" : null;
          if (part) takeRecord(part, `at://${event.did}/app.bsky.feed.post/${event.commit.rkey}`, event.commit.record);
        } catch { /* Not a post. */ }
      };
    });
  }
  console.log(`read ${read} new posts, up to ${new Date(cursor / 1000).toISOString()}`);
}

const answers: Record<string, number> = {};
async function fediverse(): Promise<void> {
  const servers = QUICK ? [] : ["mastodon.social", "mstdn.social", "mas.to", "mastodon.world", "universeodon.com"];
  const tags = "blackmastodon,blackfedi,trans,transrights,queer,lgbtqia,actuallyautistic,disability,antiracism,feminism,islam,jewish,mentalhealth,politics,uspol,rant,news,football,gaming,movies,art,music".split(",");
  await Promise.all(servers.map(async (server) => {
    for (const tag of tags) {
      let before = "";
      for (let page = 0; page < 2; page += 1) {
        try {
          const response = await fetch(`https://${server}/api/v1/timelines/tag/${tag}?limit=40${before}`, { headers: { "user-agent": "term-sense-trial/1.0" }, signal: AbortSignal.timeout(10_000) });
          answers[`${server} ${response.status}`] = (answers[`${server} ${response.status}`] ?? 0) + 1;
          if (!response.ok) { if ([401, 403, 422, 429].includes(response.status)) return; break; }
          const list = await response.json() as any[];
          for (const status of list) {
            const account = status?.account;
            const note = String(account?.note).replace(/<[^>]*>/gu, " ");
            if (status?.visibility !== "public" || !account || account.noindex || account.indexable === false || NO_AI.test(note) || YOUNG_PROFILE.test(note)) continue;
            const names = (status.tags ?? []).map((entry: any) => String(entry.name));
            const fields = activityPubTermFields({ type: "Note", content: status.content, summary: status.spoiler_text, tag: names.map((name: string) => ({ type: "Hashtag", name })),
              attachment: (status.media_attachments ?? []).map((media: any) => ({ name: media.description ?? "" })) });
            take("fediverse", "ap", status.uri, account.uri ?? account.url, fields, { lang: String(status.language ?? "").slice(0, 2), picture: (status.media_attachments ?? []).length > 0, answer: Boolean(status.in_reply_to_id), marks: [] });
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

interface Label { seq: number; uri: string; val: string; neg: boolean }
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
      for (const label of body.labels) out.push({ seq: body.seq, uri: label.uri, val: label.val, neg: label.neg === true });
      clearTimeout(quiet); quiet = setTimeout(() => socket.close(), 6000);
      if (out.length >= most) socket.close();
    };
  });
}
async function labelled(): Promise<void> {
  const endpoint = async (did: string) => ((await (await fetch(`https://plc.directory/${did}`)).json() as any).service).find((entry: any) => entry.id.endsWith("#atproto_labeler")).serviceEndpoint as string;
  const note = (labels: Label[]) => {
    const back = new Set(labels.filter(({ neg }) => neg).map(({ uri, val }) => `${val} ${uri}`));
    for (const { uri, val, neg } of labels) {
      if (neg || back.has(`${val} ${uri}`)) continue;
      if (REFUSED.includes(val)) refused.add(uri);
      else if (KIND_OF[val] && uri.split("/")[3] === "app.bsky.feed.post") marks.set(uri, (marks.get(uri) ?? new Set()).add(val));
    }
  };
  note(await labelStream(await endpoint(LABELERS.blacksky), 0, QUICK ? 3000 : 1e7));
  const from = await endpoint(LABELERS.bluesky);
  const last = (await labelStream(from, null, 1)).at(-1)!.seq;
  const pieces = QUICK ? 1 : 170;
  // Two at a time, spread evenly over the newest twenty million places (February to December).
  const starts = Array.from({ length: pieces }, (_, i) => last - Math.round((i + 0.2) * 20_000_000 / pieces));
  const stop = Date.now() + 28 * 60_000;
  await Promise.all([0, 1].map(async () => { for (let start = starts.shift(); start !== undefined && Date.now() < stop; start = starts.shift()) note(await labelStream(from, start, 12_000)); }));
  // The rare ones first, so that a post with two marks counts for the rarer.
  const total = new Map<string, number>();
  for (const values of marks.values()) for (const value of values) total.set(value, (total.get(value) ?? 0) + 1);
  for (const [uri, values] of marks) marks.set(uri, new Set([...values].sort((a, b) => total.get(a)! - total.get(b)!)));
  console.log("marked posts seen", JSON.stringify(Object.fromEntries(total)));
  const want = new Map<string, number>();
  const uris = [...marks].filter(([, values]) => { const value = [...values][0]!; const n = (want.get(value) ?? 0) + 1; want.set(value, n); return n <= (QUICK ? 20 : 4200); }).map(([uri]) => uri);
  await side(batches(uris), async (batch) => {
    for (const post of (await get("app.bsky.feed.getPosts", "uris", batch))?.posts ?? []) takeRecord("marked", post.uri, post.record);
  });
}
await Promise.all([atproto(), fediverse(), labelled()]);

/** What both labelers say of every ATProto post now, and who asked to be left alone. */
const at = posts.filter(({ net }) => net === "at");
const out = new Set<string>(), found = new Set<string>();
await side(batches([...new Set(at.map(({ author }) => author))]), async (batch) => {
  const known = new Set<string>();
  for (const profile of (await get("app.bsky.actor.getProfiles", "actors", batch))?.profiles ?? []) {
    known.add(profile.did);
    const text = `${profile.displayName ?? ""}\n${profile.description ?? ""}`;
    if (NO_AI.test(text) || YOUNG_PROFILE.test(text) || (profile.labels ?? []).some((label: any) => ["!no-unauthenticated", "!hide", "!takedown", "!suspend"].includes(label.val))) out.add(profile.did);
  }
  for (const did of batch) if (!known.has(did)) out.add(did);
});
await side(batches(at.filter(({ author, part }) => !out.has(author) && part !== "marked").map(({ id }) => id)), async (batch) => {
  for (const post of (await get("app.bsky.feed.getPosts", "uris", batch))?.posts ?? []) {
    if ((post.labels ?? []).some((label: any) => REFUSED.includes(label.val))) refused.add(post.uri);
    else found.add(post.uri);
  }
});
for (const { id, part } of at) if (part === "marked") found.add(id);
const refuse = ({ id, author }: Post) => refused.has(id) || refused.has(author);
left.asked = at.filter(({ author }) => out.has(author)).length;
left.takenDown = at.filter((post) => !out.has(post.author) && refuse(post)).length;
const kept = posts.filter((post) => post.net === "ap" || (found.has(post.id) && !out.has(post.author) && !refuse(post)));
const count = (items: string[]) => Object.fromEntries(Object.entries(Object.groupBy(items, (item) => item)).map(([name, list]) => [name, list!.length] as const).sort((a, b) => b[1] - a[1]).slice(0, 40));
console.log(JSON.stringify({ matched: posts.length, leftOut: left, kept: kept.length, parts: count(kept.map(({ part }) => part)), marks: count(kept.flatMap((post) => post.marks)), langs: count(kept.map(({ lang }) => lang)), camelCase: count(kept.filter(({ spelled }) => spelled).map(({ part }) => part)), fediverseAnswers: answers }));
writeFileSync(OUT, JSON.stringify(kept));
process.exit(0);
