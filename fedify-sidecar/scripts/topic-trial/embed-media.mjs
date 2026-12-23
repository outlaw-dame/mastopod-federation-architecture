/**
 * EmbeddingGemma 2 on posts with media:
 *   node embed-media.mjs posts.json out.json shard shards   vectors of every nth post
 *   node embed-media.mjs posts.json - time                  time and memory, on some posts
 * One thread, 8-bit weights. Qwen3 gets the words alone, for it reads nothing else.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(join(process.cwd(), "x.js"));
const T = await import(pathToFileURL(require.resolve("@huggingface/transformers")).href);
const [, , from, to, shard, shards] = process.argv;
const { posts } = JSON.parse(readFileSync(from, "utf8"));
const session_options = { intraOpNumThreads: 1, interOpNumThreads: 1 };
const GEMMA = "onnx-community/embeddinggemma-2-ONNX";
const rss = () => Math.round(process.memoryUsage().rss / 1048576);
const round = (data) => Array.from(data, (value) => Math.round(value * 1e5) / 1e5);

async function gemma({ vision = true, audio = true } = {}) {
  const config = await T.AutoConfig.from_pretrained(GEMMA);
  if (!vision) config.vision_config = null;
  if (!audio) config.audio_config = null;
  const model = await T.AutoModel.from_pretrained(GEMMA, { config, dtype: "q8", session_options });
  const processor = await T.AutoProcessor.from_pretrained(GEMMA);
  // A post's media is encoded once and used by every mix with the same detail.
  let memo = new Map();
  let spent = 0;
  for (const name of ["encode_image", "encode_audio"]) {
    const encode = model[name].bind(model);
    model[name] = async (inputs) => {
      const tensor = inputs.pixel_values ?? inputs.input_features;
      const key = `${name} ${tensor.dims.join("x")}`;
      if (!memo.has(key)) {
        const cpu = process.cpuUsage();
        memo.set(key, await encode(inputs));
        const used = process.cpuUsage(cpu);
        spent += (used.user + used.system) / 1000;
      }
      return memo.get(key);
    };
  }
  return {
    forget: () => { memo = new Map(); },
    encoding: () => { const ms = spent; spent = 0; return ms; },
    /** frames go in as pictures, so that a video and a picture cost alike per frame. */
    async embed({ words = null, frames = [], sound = null, detail = 70 }) {
      processor.image_processor.max_soft_tokens = detail;
      const marks = [...frames.map(() => "<|image|>"), ...(sound ? ["<|audio|>"] : [])].join(" ");
      const text = [words === null ? "" : `task: classification | query: ${words}`, marks].filter(Boolean).join(" ");
      const inputs = await processor(text, frames.length ? [frames] : null, sound ? [[sound]] : null);
      return round((await model(inputs)).sentence_embedding.data);
    },
  };
}
const read = async (post) => ({
  frames: await Promise.all(post.frames.map((path) => T.load_image(path))),
  sound: post.sound ? new Float32Array(new Uint8Array(readFileSync(post.sound)).buffer) : null,
});
const both = (post) => [post.text, post.alt].filter(Boolean).join(" ");

if (shard === "time") {
  const take = (kind, n) => posts.filter((post) => post.kind === kind).slice(0, n);
  const before = rss();
  const textOnly = await gemma({ vision: false, audio: false });
  await textOnly.embed({ words: "warm up" });
  const some = take("image", 60);
  let cpu = process.cpuUsage();
  for (const post of some) await textOnly.embed({ words: both(post) });
  const ms = () => { const used = process.cpuUsage(cpu); return (used.user + used.system) / 1000; };
  console.log(`words only: ${(ms() / some.length).toFixed(0)} CPU ms a post, about ${rss() - before} MiB`);
  const full = await gemma();
  await full.embed({ words: "warm up" });
  console.log(`with the picture and sound parts too: about ${rss() - before} MiB, the words part counted twice`);
  for (const [name, kind, n, mix] of [
    ["picture, 70 tokens", "image", 30, (m) => ({ frames: m.frames, detail: 70 })],
    ["picture, 280 tokens", "image", 30, (m) => ({ frames: m.frames, detail: 280 })],
    ["video, 4 frames of 70 tokens", "video", 20, (m) => ({ frames: m.frames, detail: 70 })],
    ["video, 1 frame of 70 tokens", "video", 20, (m) => ({ frames: m.frames.slice(1, 2).length ? m.frames.slice(1, 2) : m.frames, detail: 70 })],
    ["20 seconds of sound", "audio", 20, (m) => ({ sound: m.sound })],
  ]) {
    const chosen = take(kind, n);
    if (!chosen.length) continue;
    full.encoding();
    let total = 0;
    for (const post of chosen) {
      const media = await read(post);
      full.forget();
      cpu = process.cpuUsage();
      await full.embed({ words: both(post), ...mix(media) });
      total += ms();
    }
    console.log(`words and ${name}: ${(total / chosen.length).toFixed(0)} CPU ms a post, of which ${(full.encoding() / chosen.length).toFixed(0)} for the media model (${chosen.length} posts)`);
  }
  console.log(`most memory in use: about ${rss() - before} MiB`);
} else {
  const mine = posts.map((post, id) => ({ post, id })).filter(({ id }) => id % Number(shards) === Number(shard));
  const out = {};
  const model = await gemma();
  let failed = 0;
  for (const { post, id } of mine) {
    try {
      const media = await read(post);
      model.forget();
      const sees = { frames: media.frames, detail: 70 };
      const hears = post.kind === "audio" ? { sound: media.sound } : {};
      out[id] = {
        "Gemma2 text": await model.embed({ words: post.text }),
        "Gemma2 text+description": await model.embed({ words: both(post) }),
        "Gemma2 media only": await model.embed({ ...sees, ...hears }),
        "Gemma2 text+media": await model.embed({ words: post.text, ...sees, ...hears }),
        "Gemma2 text+description+media": await model.embed({ words: both(post), ...sees, ...hears }),
      };
      model.forget();
      out[id]["Gemma2 text+description+sharper picture"] = post.kind === "image"
        ? await model.embed({ words: both(post), frames: media.frames, detail: 280 }) : out[id]["Gemma2 text+description+media"];
      out[id]["Gemma2 text+description+frames+sound"] = post.kind === "video" && media.sound
        ? await model.embed({ words: both(post), ...sees, sound: media.sound }) : out[id]["Gemma2 text+description+media"];
    } catch (error) {
      delete out[id];
      if (failed++ === 0) console.log(`a post failed: ${String(error?.message).slice(0, 200)}`);
    }
  }
  const qwen = await T.pipeline("feature-extraction", "onnx-community/Qwen3-Embedding-0.6B-ONNX", { dtype: "q8", session_options });
  const ask = async (words) => round((await qwen(`Instruct: Identify the topic of the given social media post\nQuery:${words}`, { pooling: "last_token", normalize: true })).data);
  for (const { post, id } of mine) {
    if (!out[id]) continue;
    out[id]["Qwen3 text"] = await ask(post.text);
    out[id]["Qwen3 text+description"] = await ask(both(post));
  }
  console.log(`shard ${shard}: ${Object.keys(out).length} posts, ${failed} failed`);
  writeFileSync(to, JSON.stringify(out));
}
