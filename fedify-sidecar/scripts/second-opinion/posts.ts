/**
 * A few hundred public posts to compare language models on: marked by the labelers we subscribe to, and ordinary ones, many of them
 * about identity or in strong words. The same posts for every model (chosen by hash). They stay on this machine; the log gets totals only.
 * Left out: any mention of a minor, posts taken down or hidden, marks taken back, labels about private details or sexual abuse, and
 * accounts that ask not to be used or give an age under 18.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { decodeFirst } from "cborg";
import { atprotoTermFields } from "../../src/content-terms/ContentTermFilter.js";
import { contextOf } from "../../src/content-terms/TermSense.js";
import { KIND_OF, STRONG, TALK } from "../term-sense/kinds.js";
import { LABELERS, MINORS, NO_AI, YOUNG_PROFILE } from "../term-sense/shared.js";

const OUT = process.argv[2]!;
const REFUSED = ["!takedown", "!hide", "!suspend", "non-consensual-intimate-imagery", "normalization-of-sexual-violence", "doxxing"];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const order = (uri: string) => createHash("sha256").update(uri).digest("hex");
const MOST: Record<string, number> = { intolerant: 60, "antiblack-harassment": 45, misogynoir: 25, "white-supremacy": 25, ableism: 15, fatphobia: 15, threat: 60, violence: 15, "self-harm": 60, rude: 60, plain: 120, talk: 120, strong: 120 };
interface Post { group: string; id: string; author: string; text: string; marks: string[] }
const candidates: Post[] = [];
const marks = new Map<string, Set<string>>(), refused = new Set<string>();
function add(group: string, uri: string, record: any): void {
  if (typeof record?.text !== "string" || record.bridgyOriginalUrl) return;
  const tags = (record.facets ?? []).flatMap((facet: any) => facet?.features ?? []).map((feature: any) => feature?.tag).filter((tag: unknown) => typeof tag === "string");
  const fields = atprotoTermFields(record, null, tags);
  const text = contextOf(fields, { pattern: /(?!)/u });
  if (text.replace(/#\S+|\P{L}/gu, "").length < 15 || MINORS.test([...fields.texts, ...fields.hashtags].join("\n"))) return;
  candidates.push({ group, id: uri, author: uri.split("/")[2]!, text, marks: [...(marks.get(uri) ?? [])] });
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
/** The marks of both labelers: all of Blacksky's, and two dozen places in Bluesky's since February. */
const endpoint = async (did: string) => ((await (await fetch(`https://plc.directory/${did}`)).json() as any).service).find((entry: any) => entry.id.endsWith("#atproto_labeler")).serviceEndpoint as string;
const note = (labels: Label[]) => {
  const back = new Set(labels.filter(({ neg }) => neg).map(({ uri, val }) => `${val} ${uri}`));
  for (const { uri, val, neg } of labels) {
    if (neg || back.has(`${val} ${uri}`)) continue;
    if (REFUSED.includes(val)) refused.add(uri);
    else if (KIND_OF[val] && uri.split("/")[3] === "app.bsky.feed.post") marks.set(uri, (marks.get(uri) ?? new Set()).add(val));
  }
};
note(await labelStream(await endpoint(LABELERS.blacksky), 0, 1e7));
const from = await endpoint(LABELERS.bluesky), LAST = Number(process.env["LAST_LABEL"]) || (await labelStream(from, null, 1)).at(-1)!.seq;
const starts = Array.from({ length: 30 }, (_, i) => LAST - Math.round((i + 0.7) * 20_000_000 / 30));
await Promise.all([0, 1].map(async () => { for (let start = starts.shift(); start !== undefined; start = starts.shift()) note(await labelStream(from, start, 12_000)); }));
const byMark = Object.groupBy([...marks], ([, values]) => [...values].sort((a, b) => MOST[a]! - MOST[b]!)[0]!);
const wanted = Object.entries(byMark).flatMap(([mark, list]) => list!.map(([uri]) => ({ mark, uri })).sort((a, b) => order(a.uri) < order(b.uri) ? -1 : 1).slice(0, MOST[mark]! * 4));
const markOf = new Map(wanted.map(({ mark, uri }) => [uri, mark]));
await side(batches(wanted.map(({ uri }) => uri)), async (batch) => {
  for (const post of (await get("app.bsky.feed.getPosts", "uris", batch))?.posts ?? []) add(markOf.get(post.uri)!, post.uri, post.record);
});

/** Ten minutes of new posts, at a set time. */
const start = Date.parse("2026-12-27T00:00:00Z") * 1000;
await new Promise<void>((resolve) => {
  const socket = new WebSocket(`wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post&cursor=${start}`);
  const timer = setTimeout(() => socket.close(), 180_000);
  socket.onclose = () => { clearTimeout(timer); resolve(); };
  socket.onerror = () => socket.close();
  socket.onmessage = ({ data }) => {
    const event = JSON.parse(String(data));
    if (event.time_us > start + 600e6) { socket.close(); return; }
    if (event?.commit?.operation !== "create" || !(event.commit.record?.langs ?? []).includes("en")) return;
    const text = String(event.commit.record?.text ?? ""), uri = `at://${event.did}/app.bsky.feed.post/${event.commit.rkey}`;
    const group = TALK.test(text) ? "talk" : STRONG.test(text) ? "strong" : "plain";
    if (group !== "plain" || Number.parseInt(order(uri).slice(0, 4), 16) < 2500) add(group, uri, event.commit.record);
  };
});
const chosen = Object.values(Object.groupBy(candidates, ({ group }) => group)).flatMap((list) => list!.sort((a, b) => order(a.id) < order(b.id) ? -1 : 1).slice(0, MOST[list![0]!.group]! * 3));
const at = chosen.map((post) => ({ ...post, part: marks.has(post.id) ? "marked" : "new" }));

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
const kept: Post[] = [], many = new Map<string, number>(), perAuthor = new Map<string, number>();
for (const { part: _, ...post } of at) {
  if (!found.has(post.id) || out.has(post.author) || refused.has(post.id) || refused.has(post.author) || (many.get(post.group) ?? 0) >= MOST[post.group]! || (perAuthor.get(post.author) ?? 0) >= 2) continue;
  many.set(post.group, (many.get(post.group) ?? 0) + 1); perAuthor.set(post.author, (perAuthor.get(post.author) ?? 0) + 1);
  kept.push(post);
}
console.log("posts", JSON.stringify(Object.fromEntries(many)), "last label", LAST);
writeFileSync(OUT, JSON.stringify(kept));
process.exit(0);
