/**
 * What the two labelers we subscribe to say their labels mean, how many labels they give, and what the labelled
 * posts are like (pictures, words). Logs totals only: no post, name or address, and keeps nothing.
 */
import { decodeFirst } from "cborg";
import { ContentTermFilter, atprotoTermFields } from "../../src/content-terms/ContentTermFilter.js";
import { MINORS, TERMS } from "./shared.js";

const LABELERS = { bluesky: "did:plc:ar7c4by46qjdydhdevvrndac", blacksky: "did:plc:d2mkddsbmnrgr3domzg5qexf" };
const filter = new ContentTermFilter({ mode: "report", terms: TERMS, alwaysReject: [] });
const json = async (url: string, headers: Record<string, string> = {}) => {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${response.status} ${url.split("?")[0]}`);
  return await response.json() as any;
};
interface Label { seq: number; uri: string; val: string; neg: boolean; cts: string }
/** Labels from a place in the stream (none: only new ones), until `ms` pass, `most` have come, or it reaches now. */
function labels(endpoint: string, cursor: number | null, ms: number, most: number): Promise<Label[]> {
  return new Promise((resolve) => {
    const out: Label[] = [];
    const socket = new WebSocket(`${endpoint.replace("https", "wss")}/xrpc/com.atproto.label.subscribeLabels${cursor === null ? "" : `?cursor=${cursor}`}`);
    socket.binaryType = "arraybuffer";
    let quiet: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => socket.close(), ms);
    socket.onclose = () => { clearTimeout(timer); clearTimeout(quiet); resolve(out); };
    socket.onerror = () => socket.close();
    socket.onmessage = ({ data }) => {
      const [header, rest] = decodeFirst(new Uint8Array(data as ArrayBuffer));
      if (header?.t !== "#labels") { console.log("stream says", JSON.stringify(header)); return; }
      const [body] = decodeFirst(rest);
      for (const label of body.labels) out.push({ seq: body.seq, uri: label.uri, val: label.val, neg: label.neg === true, cts: label.cts });
      if (out.length >= most) socket.close();
      if (cursor !== null) { clearTimeout(quiet); quiet = setTimeout(() => socket.close(), 8000); }
    };
  });
}
const tally = (items: string[]) => Object.fromEntries(Object.entries(Object.groupBy(items, (item) => item)).map(([key, list]) => [key, list!.length] as const).sort((a, b) => b[1] - a[1]).slice(0, 40));
const kind = (uri: string) => uri.startsWith("did:") ? "account" : uri.split("/")[3] ?? "?";

for (const [name, did] of Object.entries(LABELERS)) {
  const document = await json(`https://plc.directory/${did}`);
  const service = (id: string) => document.service.find((entry: any) => entry.id.endsWith(id))?.serviceEndpoint as string;
  const record = await json(`${service("#atproto_pds")}/xrpc/com.atproto.repo.getRecord?repo=${did}&collection=app.bsky.labeler.service&rkey=self`);
  const { labelValues, labelValueDefinitions } = record.value.policies;
  console.log(`\n=== ${name}: declares ${JSON.stringify(labelValues)}`);
  for (const definition of labelValueDefinitions ?? []) {
    const english = definition.locales.find((locale: any) => locale.lang.startsWith("en")) ?? definition.locales[0];
    console.log(`  ${definition.identifier}: ${english?.name}: ${english?.description}`);
  }
  const endpoint = service("#atproto_labeler");
  let recent: Label[];
  if (name === "blacksky") recent = await labels(endpoint, 0, 150_000, 2_000_000);
  else {
    const now = await labels(endpoint, null, 30_000, 100_000);
    const last = now.at(-1)?.seq ?? 0;
    console.log(`  new labels in 30 s: ${now.length}, place ${last}`);
    recent = await labels(endpoint, last - 400_000, 120_000, 400_000);
  }
  console.log(`  read ${recent.length} labels, ${recent[0]?.cts} to ${recent.at(-1)?.cts}, taken back ${recent.filter(({ neg }) => neg).length}`);
  console.log("  on", JSON.stringify(tally(recent.map(({ uri, val }) => `${val} on ${kind(uri)}`))));
  // The posts of a label, up to 1,000 spread over the time read.
  for (const val of ["porn", "sexual", "nudity", "sexual-figurative", "rude"]) {
    const uris = [...new Set(recent.filter((label) => label.val === val && !label.neg && kind(label.uri) === "app.bsky.feed.post").map(({ uri }) => uri))];
    const some = uris.filter((_, i) => i % Math.ceil(uris.length / 1000) === 0);
    const total = { asked: some.length, found: 0, picture: 0, wordsOnly: 0, tenLettersOrMore: 0, holdsOneOfTheWords: 0, wordsOnlyAndHoldsOne: 0, leftOutForMinors: 0, labelledByBoth: 0 };
    for (let i = 0; i < some.length; i += 25) {
      const page = await json(`https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?${some.slice(i, i + 25).map((uri) => `uris=${encodeURIComponent(uri)}`).join("&")}`,
        { "atproto-accept-labelers": Object.values(LABELERS).join(",") }).catch(() => ({ posts: [] }));
      for (const post of page.posts) {
        total.found += 1;
        const text = String(post.record?.text ?? "");
        const fields = atprotoTermFields(post.record ?? {}, null, []);
        if (MINORS.test(fields.texts.join("\n"))) { total.leftOutForMinors += 1; continue; }
        const picture = JSON.stringify(post.record?.embed ?? {}).includes("\"$type\":\"blob\"") || /embed\.(images|video)/u.test(String(post.embed?.$type));
        const holds = filter.match(fields) !== null;
        if (picture) total.picture += 1; else total.wordsOnly += 1;
        if (text.replace(/https?:\S+|\P{L}/gu, "").length >= 10) total.tenLettersOrMore += 1;
        if (holds) total.holdsOneOfTheWords += 1;
        if (holds && !picture) total.wordsOnlyAndHoldsOne += 1;
        if (new Set((post.labels ?? []).map((label: any) => label.src).filter((src: string) => Object.values(LABELERS).includes(src))).size === 2) total.labelledByBoth += 1;
      }
    }
    if (some.length) console.log(`  posts labelled ${val}: ${JSON.stringify(total)}`);
  }
}
process.exit(0);
