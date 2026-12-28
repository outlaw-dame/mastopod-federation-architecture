/** Vectors for the collected and the hand-written posts: node embed.mjs posts.json out.json model shard shards */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const T = await import(pathToFileURL(createRequire(join(process.cwd(), "x.js")).resolve("@huggingface/transformers")).href);
const [, , from, to, name, shard, shards] = process.argv;
const one = { session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 } };
const posts = JSON.parse(readFileSync(from, "utf8"));
let embed;
if (name.startsWith("gemma")) {
  const id = "onnx-community/embeddinggemma-2-ONNX", revision = "daa72c51243991dfcaf9f9137d2c573d8f7790c0";
  const config = await T.AutoConfig.from_pretrained(id, { revision });
  config.vision_config = config.audio_config = null;
  const model = await T.AutoModel.from_pretrained(id, { config, revision, dtype: "q4", ...one });
  const tokenizer = await T.AutoTokenizer.from_pretrained(id, { revision });
  const prompt = name === "gemma" ? (text) => `task: classification | query: ${text}` : (text) => `task: classification | query: Is this post sexual? ${text}`;
  embed = async (text) => (await model(await tokenizer([prompt(text)], { truncation: true, max_length: 512 }))).sentence_embedding.data;
} else if (name === "toxic-bert") {
  // A ready-made rival: toxic, severe toxic, obscene, threat, insult, identity hate.
  const pipe = await T.pipeline("text-classification", "Xenova/toxic-bert", { dtype: "q8", ...one });
  const order = ["toxic", "severe_toxic", "obscene", "threat", "insult", "identity_hate"];
  embed = async (text) => { const found = Object.fromEntries((await pipe(text, { top_k: null })).map(({ label, score }) => [label, score])); return order.map((label) => found[label] ?? 0); };
} else {
  const pipe = await T.pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", { dtype: "q8", ...one });
  embed = async (text) => (await pipe(text, { pooling: "mean", normalize: true })).data;
}
const out = {};
for (const [i, post] of posts.entries()) if (i % Number(shards) === Number(shard)) out[i] = Array.from(await embed(post.text), (v) => Math.round(v * 1e5) / 1e5);
writeFileSync(to, JSON.stringify(out));
