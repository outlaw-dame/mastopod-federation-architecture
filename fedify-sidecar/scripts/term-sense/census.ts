/**
 * How the two labelers we subscribe to use each label that isn't about adult content, over the last year, and what
 * the labelled posts are like: still up, with words, with a picture, an answer to someone, in which language.
 * Logs totals only: no post, name or address, and keeps nothing.
 */
import { decodeFirst } from "cborg";
import { LABELERS, MINORS } from "./shared.js";

/** Counted by the stream, their posts never fetched: other people's private details, abuse, and what was taken down. */
const NEVER_READ = ["non-consensual-intimate-imagery", "normalization-of-sexual-violence", "doxxing", "!takedown", "!suspend", "!hide", "needs-review"];
const ADULT = ["porn", "sexual", "nudity", "sexual-figurative"];
interface Label { seq: number; uri: string; val: string; neg: boolean; cts: string }
function read(endpoint: string, cursor: number | null, most: number, quietMs = 8000): Promise<Label[]> {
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
      for (const label of body.labels) out.push({ seq: body.seq, uri: label.uri, val: label.val, neg: label.neg === true, cts: label.cts });
      clearTimeout(quiet); quiet = setTimeout(() => socket.close(), quietMs);
      if (out.length >= most) socket.close();
    };
  });
}
const tally = (items: string[], most = 60) => Object.fromEntries(Object.entries(Object.groupBy(items, (item) => item)).map(([key, list]) => [key, list!.length] as const).sort((a, b) => b[1] - a[1]).slice(0, most));
const kind = (uri: string) => uri.startsWith("did:") ? "account" : uri.split("/")[3] === "app.bsky.feed.post" ? "post" : "other";
const letters = (text: string) => text.replace(/https?:\S+|[@#]\S+|\P{L}/gu, "").length;

for (const [name, did] of Object.entries(LABELERS)) {
  const document = await (await fetch(`https://plc.directory/${did}`)).json() as any;
  const endpoint = document.service.find((entry: any) => entry.id.endsWith("#atproto_labeler")).serviceEndpoint as string;
  let all: Label[] = [];
  if (name === "blacksky") all = await read(endpoint, 0, 1e7);
  else {
    const last = (await read(endpoint, null, 1)).at(-1)!.seq;
    // Sixty pieces spread evenly over the newest twenty million places.
    for (let i = 60; i > 0; i -= 1) all.push(...await read(endpoint, last - Math.round(i * 20_000_000 / 60), 12_000, 4000));
  }
  const months = tally(all.map(({ cts }) => cts.slice(0, 7)));
  console.log(`\n=== ${name}: ${all.length} labels read, ${all[0]?.cts.slice(0, 10)} to ${all.at(-1)?.cts.slice(0, 10)}; by month ${JSON.stringify(months)}`);
  const kept = all.filter(({ neg, val }) => !neg && !ADULT.includes(val));
  console.log(`other than adult: ${JSON.stringify(tally(kept.map(({ uri, val }) => `${val} on ${kind(uri)}`)))}`);
  console.log(`taken back: ${JSON.stringify(tally(all.filter(({ neg, val }) => neg && !ADULT.includes(val)).map(({ val }) => val), 20))}`);
  for (const val of Object.keys(tally(kept.map((label) => label.val)))) {
    if (NEVER_READ.includes(val)) continue;
    const uris = [...new Set(kept.filter((label) => label.val === val && kind(label.uri) === "post").map(({ uri }) => uri))];
    if (uris.length < 10) continue;
    const some = uris.filter((_, i) => i % Math.ceil(uris.length / 500) === 0);
    const total = { found: 0, leftOutForMinors: 0, words: 0, wordsOnly: 0, picture: 0, link: 0, quote: 0, answer: 0 };
    const langs: string[] = [], authors = new Set<string>();
    for (let i = 0; i < some.length; i += 25) {
      const response = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?${some.slice(i, i + 25).map((uri) => `uris=${encodeURIComponent(uri)}`).join("&")}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
      for (const post of response?.ok ? (await response.json() as any).posts : []) {
        total.found += 1;
        const text = String(post.record?.text ?? ""), embed = JSON.stringify(post.record?.embed ?? {});
        if (MINORS.test(text)) { total.leftOutForMinors += 1; continue; }
        const picture = /embed\.(images|video|gallery)/u.test(embed);
        if (letters(text) >= 15) { total.words += 1; if (!picture && !/embed\./u.test(embed)) total.wordsOnly += 1; }
        if (picture) total.picture += 1;
        if (/embed\.external/u.test(embed)) total.link += 1;
        if (/embed\.record/u.test(embed)) total.quote += 1;
        if (post.record?.reply) total.answer += 1;
        langs.push(String(post.record?.langs?.[0] ?? "?").slice(0, 2)); authors.add(post.author.did);
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    console.log(`  ${val}: ${uris.length} posts seen in the stream, asked ${some.length}: ${JSON.stringify(total)}, authors ${authors.size}, ${JSON.stringify(tally(langs, 5))}`);
  }
}
process.exit(0);
