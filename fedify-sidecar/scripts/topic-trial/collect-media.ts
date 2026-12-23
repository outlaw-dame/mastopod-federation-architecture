/**
 * Trial: does seeing a post's picture, video or sound help to name its category?
 *
 * Reads public posts that carry media for some minutes, on both networks, and
 * keeps them and small copies of their media on this machine only. Writes no
 * text, name or address to the log: totals alone come out.
 *
 * As in collect.ts, a post's own hashtags are its label and are cut out of the text.
 */
import { execFile } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { CATEGORIES, CATEGORY_TAGS, categoryOf, categoryOfText } from "../../src/discovery/Categories.js";
import { languageCodes } from "../../src/discovery/Languages.js";

const run = promisify(execFile);
const OUT = process.argv[2]!;
const DIR = process.argv[3]!;
const MINUTES = Number(process.env["TRIAL_MINUTES"] ?? 20);
const KEEP = { image: Number(process.env["KEEP_IMAGES"] ?? 800), video: Number(process.env["KEEP_VIDEOS"] ?? 250), audio: 200 };
const SERVERS = ["mastodon.social", "mastodon.art", "fosstodon.org", "mstdn.party", "universeodon.com"];
// Sound is rare, so the fediverse is asked for it on purpose.
const AUDIO_TAGS = "podcast podcasts music newmusic musician musicproduction synth ambient electronicmusic techno jazz livemusic nowplaying fieldrecording soundscape birdsong radio news audiobook poetry gamedev".split(" ");
const ADULT = /nsfw|porn|nude|lewd|hentai|yiff|kink|fetish|adult|onlyfans|sexy/iu;
const PER_AUTHOR = 3;

type Kind = "image" | "video" | "audio";
interface Post { net: "at" | "ap"; author: string; text: string; alt: string; tags: string[]; langs: string[]; kind: Kind; url: string }
const posts: Post[] = [];
const clean = (text: string) => text.replace(/https?:\/\/\S+/giu, " ").replace(/[#＃@][\p{L}\p{M}\p{N}_.@-]+/gu, " ").replace(/\s+/gu, " ").trim();
const letters = (text: string) => text.match(/\p{L}/gu)?.length ?? 0;

async function atproto(): Promise<void> {
  const end = Date.now() + MINUTES * 60_000;
  while (Date.now() < end) {
    await new Promise<void>((resolve) => {
      const socket = new WebSocket("wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post");
      const timer = setTimeout(() => socket.close(), Math.max(0, end - Date.now()));
      socket.onclose = () => { clearTimeout(timer); setTimeout(resolve, 1000); };
      socket.onerror = () => socket.close();
      socket.onmessage = ({ data }) => {
        try {
          const event = JSON.parse(String(data));
          const record = event?.commit?.operation === "create" ? event.commit.record : null;
          if (typeof record?.text !== "string" || record.reply || record.labels || record.bridgyOriginalUrl) return;
          const image = record.embed?.images?.[0];
          const video = record.embed?.$type === "app.bsky.embed.video" ? record.embed : null;
          const cid = image?.image?.ref?.$link ?? video?.video?.ref?.$link;
          if (!cid) return;
          const inText = (record.facets ?? []).flatMap((facet: any) => facet?.features ?? []).map((feature: any) => feature?.tag);
          const tags = [...(record.tags ?? []), ...inText].filter((tag) => typeof tag === "string");
          posts.push({
            net: "at", author: event.did, text: record.text, alt: String(image?.alt ?? video?.alt ?? ""), tags, langs: languageCodes(record.langs),
            kind: image ? "image" : "video",
            url: image ? `https://cdn.bsky.app/img/feed_thumbnail/plain/${event.did}/${cid}@jpeg`
              : `https://video.bsky.app/watch/${encodeURIComponent(event.did)}/${cid}/playlist.m3u8`,
          });
        } catch { /* Not a post. */ }
      };
    });
  }
}

async function fediverse(): Promise<Record<string, number>> {
  const answers: Record<string, number> = {};
  await Promise.all(SERVERS.map(async (server, index) => {
    const mine = (tags: string[]) => tags.filter((_, i) => i % SERVERS.length === index);
    const tags = [...mine(CATEGORIES.flatMap((category) => CATEGORY_TAGS[category].split(/\s+/u).filter(Boolean))), ...AUDIO_TAGS];
    for (const tag of new Set(tags)) {
      try {
        const response = await fetch(`https://${server}/api/v1/timelines/tag/${encodeURIComponent(tag)}?limit=40&only_media=true`, { headers: { "user-agent": "topic-trial/1.0" }, signal: AbortSignal.timeout(10_000) });
        answers[`${server} ${response.status}`] = (answers[`${server} ${response.status}`] ?? 0) + 1;
        if ([401, 403, 422, 429].includes(response.status)) return;
        if (!response.ok) continue;
        for (const status of await response.json() as any[]) {
          if (status?.visibility !== "public" || status.sensitive || status.spoiler_text || status.in_reply_to_id) continue;
          if (status.account?.noindex || status.account?.indexable === false || status.account?.discoverable === false) continue;
          const media = (status.media_attachments ?? [])[0];
          const kind: Kind | null = media?.type === "image" ? "image" : media?.type === "audio" ? "audio" : ["video", "gifv"].includes(media?.type) ? "video" : null;
          const url = kind === "image" ? media.preview_url ?? media.url : media?.url;
          if (!kind || !String(url).startsWith("https://")) continue;
          const text = String(status.content).replace(/<br\s*\/?>|<\/p>/giu, " ").replace(/<[^>]*>/gu, "")
            .replace(/&(amp|lt|gt|quot|#39);/gu, (_, name) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[name as string]!);
          posts.push({ net: "ap", author: status.account.uri ?? status.account.url, text, alt: String(media.description ?? ""), tags: (status.tags ?? []).map((entry: any) => entry.name), langs: languageCodes([status.language]), kind, url });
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
const wanted = posts.flatMap((post) => {
  const label = categoryOf(post.tags);
  if (!label || seen.has(post.url) || ADULT.test(post.tags.join(" "))) return [];
  const count = byAuthor.get(post.author) ?? 0;
  if (count >= PER_AUTHOR) return [];
  seen.add(post.url);
  byAuthor.set(post.author, count + 1);
  const [text, alt] = [clean(post.text).slice(0, 1000), clean(post.alt).slice(0, 500)];
  return [{ ...post, label, text, alt, words: categoryOfText(`${text} ${alt}`), few: letters(text) < 40 }];
});
// Networks take turns, so neither fills a kind alone.
const chosen = (["image", "video", "audio"] as Kind[]).flatMap((kind) => {
  const [at, ap] = (["at", "ap"] as const).map((net) => wanted.filter((post) => post.kind === kind && post.net === net).sort(() => Math.random() - 0.5));
  return Array.from({ length: Math.max(at!.length, ap!.length) }, (_, i) => [at![i], ap![i]]).flat().filter((post) => post !== undefined).slice(0, KEEP[kind]);
});

mkdirSync(DIR, { recursive: true });
/** Small copies: a picture, four frames spread over a video, twenty seconds of sound. */
async function fetchMedia(post: (typeof chosen)[number], id: number): Promise<{ frames: string[]; sound: string | null }> {
  const at = (name: string) => join(DIR, `${id}-${name}`);
  const ffmpeg = (args: string[]) => run("ffmpeg", ["-nostdin", "-v", "error", "-y", "-protocol_whitelist", "https,tls,tcp,crypto,httpproxy,file", ...args], { timeout: 60_000 });
  const fit = "scale='min(800,iw)':-2";
  if (post.kind === "image") {
    await ffmpeg(["-i", post.url, "-frames:v", "1", "-vf", fit, at("0.jpg")]);
    return { frames: [at("0.jpg")], sound: null };
  }
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", post.url], { timeout: 30_000 });
  const probe = JSON.parse(stdout);
  const length = Math.min(300, Number(probe.format?.duration) || 4);
  const frames: string[] = [];
  if (post.kind === "video") {
    for (let i = 0; i < 4; i += 1) {
      await ffmpeg(["-ss", String((length * (i + 0.5)) / 4), "-i", post.url, "-frames:v", "1", "-vf", fit, at(`${i}.jpg`)]);
      try { if (statSync(at(`${i}.jpg`)).size > 0) frames.push(at(`${i}.jpg`)); } catch { /* Past the end. */ }
    }
    if (!frames.length) throw new Error("no frames");
  }
  let sound: string | null = null;
  if (probe.streams?.some((stream: any) => stream.codec_type === "audio")) {
    await ffmpeg(["-t", "20", "-i", post.url, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", at("sound.raw")]);
    if (statSync(at("sound.raw")).size >= 16000 * 4) sound = at("sound.raw");
  }
  if (post.kind === "audio" && !sound) throw new Error("no sound");
  return { frames, sound };
}
const kept: object[] = [];
let failed = 0;
let next = 0;
await Promise.all(Array.from({ length: 6 }, async () => {
  while (next < chosen.length) {
    const id = next++;
    const post = chosen[id]!;
    try { kept.push({ ...post, ...await fetchMedia(post, id), url: undefined, tags: undefined }); } catch { failed += 1; }
  }
}));
const count = (test: (post: any) => boolean) => kept.filter(test).length;
console.log(JSON.stringify({
  read: posts.length, labelled: wanted.length, kept: kept.length, couldNotRead: failed, fediverseAnswers: answers,
  kinds: Object.fromEntries((["image", "video", "audio"] as const).map((kind) => [kind, { at: count((p) => p.kind === kind && p.net === "at"), ap: count((p) => p.kind === kind && p.net === "ap") }])),
  withSound: count((p) => p.sound), withDescription: count((p) => p.alt), littleText: count((p) => p.few),
}));
writeFileSync(OUT, JSON.stringify({ categories: CATEGORIES, posts: kept }));
