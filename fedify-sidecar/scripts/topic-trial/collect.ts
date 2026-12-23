/**
 * Trial: can a text model name a post's category better than the word lists?
 *
 * Reads public posts for some minutes, keeps them on this machine only, and
 * writes no text, name or address to the log: totals alone come out.
 *
 * A post's own hashtags are its label (Categories.categoryOf); they are then
 * cut out of the text, so every method has to tell from the words. That makes
 * the labels as rough as people's tagging, but the same for every method.
 */
import { writeFileSync } from "node:fs";
import { CATEGORIES, CATEGORY_TAGS, categoryOf, categoryOfText } from "../../src/discovery/Categories.js";
import { detectLanguage, languageCodes } from "../../src/discovery/Languages.js";

const OUT = process.argv[2]!;
const MINUTES = Number(process.env["TRIAL_MINUTES"] ?? 15);
const SERVERS = ["mastodon.social", "mastodon.art", "fosstodon.org", "mstdn.party", "universeodon.com"];
const PER_AUTHOR = 3;
const MAX_UNTAGGED = 1500;
const MODEL = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";

interface Post { net: "at" | "ap"; author: string; text: string; tags: string[]; langs: string[] }
const posts: Post[] = [];

/** The words left without links, mentions and hashtags. */
const clean = (text: string) => text.replace(/https?:\/\/\S+/giu, " ").replace(/[#＃@][\p{L}\p{M}\p{N}_.@-]+/gu, " ").replace(/\s+/gu, " ").trim();

async function atproto(): Promise<void> {
  const end = Date.now() + MINUTES * 60_000;
  while (Date.now() < end) {
    await new Promise<void>((resolve) => {
      const socket = new WebSocket("wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post");
      const timer = setTimeout(() => socket.close(), end - Date.now());
      socket.onclose = () => { clearTimeout(timer); setTimeout(resolve, 1000); };
      socket.onerror = () => socket.close();
      socket.onmessage = ({ data }) => {
        try {
          const event = JSON.parse(String(data));
          const record = event?.commit?.operation === "create" ? event.commit.record : null;
          if (typeof record?.text !== "string" || record.reply || record.labels || record.bridgyOriginalUrl) return;
          const inText = (record.facets ?? []).flatMap((facet: any) => facet?.features ?? []).map((feature: any) => feature?.tag);
          const tags = [...(record.tags ?? []), ...inText].filter((tag) => typeof tag === "string");
          posts.push({ net: "at", author: event.did, text: record.text, tags, langs: languageCodes(record.langs) });
        } catch { /* Not a post. */ }
      };
    });
  }
}

async function fediverse(): Promise<Record<string, number>> {
  const answers: Record<string, number> = {};
  await Promise.all(SERVERS.map(async (server, index) => {
    // Each server is asked for other hashtags, slowly; the largest for the most.
    const tags = CATEGORIES.flatMap((category) => CATEGORY_TAGS[category].split(/\s+/u).filter(Boolean).filter((_, i) => i % SERVERS.length === index));
    for (const tag of tags) {
      try {
        const response = await fetch(`https://${server}/api/v1/timelines/tag/${encodeURIComponent(tag)}?limit=40`, { headers: { "user-agent": "topic-trial/1.0" }, signal: AbortSignal.timeout(10_000) });
        answers[`${server} ${response.status}`] = (answers[`${server} ${response.status}`] ?? 0) + 1;
        if (response.status === 401 || response.status === 403 || response.status === 422 || response.status === 429) return;
        if (!response.ok) continue;
        for (const status of await response.json() as any[]) {
          if (status?.visibility !== "public" || status.sensitive || status.spoiler_text || status.in_reply_to_id) continue;
          if (status.account?.noindex || status.account?.indexable === false || status.account?.discoverable === false) continue;
          const text = String(status.content).replace(/<br\s*\/?>|<\/p>/giu, " ").replace(/<[^>]*>/gu, "")
            .replace(/&(amp|lt|gt|quot|#39);/gu, (_, name) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[name as string]!);
          posts.push({ net: "ap", author: status.account.uri ?? status.account.url, text, tags: (status.tags ?? []).map((entry: any) => entry.name), langs: languageCodes([status.language]) });
        }
      } catch { answers[`${server} failed`] = (answers[`${server} failed`] ?? 0) + 1; }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }));
  return answers;
}

const [, answers] = await Promise.all([atproto(), fediverse()]);
const seen = new Set<string>();
const byAuthor = new Map<string, number>();
let untagged = 0;
const kept = posts.flatMap((post) => {
  const text = clean(post.text).slice(0, 1000);
  if ((text.match(/\p{L}/gu)?.length ?? 0) < 20 || seen.has(text.toLowerCase())) return [];
  const label = categoryOf(post.tags);
  // Posts without a telling hashtag show how often a method names a category for just anything.
  if (!label && (post.tags.length > 0 || post.net === "ap" || untagged >= MAX_UNTAGGED)) return [];
  const count = byAuthor.get(post.author) ?? 0;
  if (count >= PER_AUTHOR) return [];
  byAuthor.set(post.author, count + 1);
  seen.add(text.toLowerCase());
  if (!label) untagged += 1;
  return [{ ...post, text, label, words: categoryOfText(text) }];
});
console.log(JSON.stringify({ read: posts.length, kept: kept.length, labelled: kept.length - untagged, fediverseAnswers: answers }));

// The language detector against what authors declare, where they declare exactly one.
const languages: Record<string, { posts: number; answered: number; same: number }> = {};
let detectMs = 0;
let detected = 0;
for (const post of posts.filter((entry) => entry.langs.length === 1).slice(0, 20_000)) {
  const started = performance.now();
  const found = await detectLanguage(post.text);
  if (detected++) detectMs += performance.now() - started;
  for (const key of [`${post.net} all`, `${post.net} ${post.langs[0]}`]) {
    const entry = (languages[key] ??= { posts: 0, answered: 0, same: 0 });
    entry.posts += 1;
    if (found) entry.answered += 1;
    if (found === post.langs[0]) entry.same += 1;
  }
}
console.log("language detector against declared languages:");
for (const [key, entry] of Object.entries(languages).filter(([, entry]) => entry.posts >= 50).sort((a, b) => b[1].posts - a[1].posts).slice(0, 24)) {
  console.log(`  ${key}: ${entry.posts} posts, answers ${(100 * entry.answered / entry.posts).toFixed(0)}%, of those the same ${(100 * entry.same / Math.max(1, entry.answered)).toFixed(1)}%`);
}
console.log(`  ${(detectMs / Math.max(1, detected - 1)).toFixed(2)} ms a post`);

const { pipeline } = await import("@xenova/transformers");
globalThis.gc?.();
const rss = process.memoryUsage().rss;
const embed = await pipeline("feature-extraction", MODEL, { quantized: true });
const vectorsOf = async (texts: string[]) => {
  const out: number[][] = [];
  for (const text of texts) out.push(Array.from((await embed(text, { pooling: "mean", normalize: true })).data as Float32Array, (value) => Math.round(value * 1e5) / 1e5));
  return out;
};
await vectorsOf(["warm up"]);
const [started, cpu] = [performance.now(), process.cpuUsage()];
const vectors = await vectorsOf(kept.map((post) => post.text));
const used = process.cpuUsage(cpu);
console.log(JSON.stringify({ model: MODEL, msPerPost: +((performance.now() - started) / kept.length).toFixed(1), cpuMsPerPost: +((used.user + used.system) / 1000 / kept.length).toFixed(1), addedMiB: Math.round((process.memoryUsage().rss - rss) / 1048576) }));

/** What each category is about, for a model that has seen no example. */
const about = CATEGORIES.map((category) => `${category.replace("-", " ")}: ${CATEGORY_TAGS[category].split(/\s+/u).filter(Boolean).slice(0, 12).join(", ")}`);
writeFileSync(OUT, JSON.stringify({ categories: CATEGORIES, about, aboutVectors: await vectorsOf(about), posts: kept.map((post, i) => ({ ...post, tags: undefined, vector: vectors[i] })) }));
