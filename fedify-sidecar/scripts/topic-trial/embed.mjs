/**
 * Embeds the kept posts with one model, in a process of its own, so that its
 * time and memory are its own: node embed.mjs posts.json out.json model
 * Run from a folder that has @huggingface/transformers.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(join(process.cwd(), "x.js"));
const { pipeline } = await import(pathToFileURL(require.resolve("@huggingface/transformers")).href);
const [, , from, to, name] = process.argv;
const MODELS = {
  minilm: { id: "Xenova/paraphrase-multilingual-MiniLM-L12-v2", pooling: "mean", ask: (text) => text },
  granite: { id: "onnx-community/granite-embedding-97m-multilingual-r2-ONNX", pooling: "cls", ask: (text) => text },
  // The model card advises an instruction in English, and the last token's vector.
  qwen3: { id: "onnx-community/Qwen3-Embedding-0.6B-ONNX", pooling: "last_token", ask: (text) => `Instruct: Identify the topic of the given social media post\nQuery:${text}` },
};
const model = MODELS[name];
const { posts, about } = JSON.parse(readFileSync(from, "utf8"));
const rss = () => Math.round(process.memoryUsage().rss / 1048576);

const before = rss();
const embed = await pipeline("feature-extraction", model.id, { dtype: "q8" });
const vectorOf = async (extract, text) =>
  Array.from((await extract(text, { pooling: model.pooling, normalize: true })).data, (value) => Math.round(value * 1e5) / 1e5);
await vectorOf(embed, model.ask("warm up"));
const [started, cpu] = [performance.now(), process.cpuUsage()];
let peak = 0;
const vectors = [];
for (const post of posts) {
  vectors.push(await vectorOf(embed, model.ask(post.text)));
  if (vectors.length % 50 === 0) peak = Math.max(peak, rss());
}
const used = process.cpuUsage(cpu);
console.log(JSON.stringify({
  model: model.id, posts: posts.length, msPerPost: +((performance.now() - started) / posts.length).toFixed(1),
  cpuMsPerPost: +((used.user + used.system) / 1000 / posts.length).toFixed(1), peakAddedMiB: peak - before,
}));
// What the topics are about is a document, not a question, so it goes without the instruction.
writeFileSync(to, JSON.stringify({ vectors, about: await Promise.all(about.map((text) => vectorOf(embed, text))) }));

// How much the smaller 8-bit weights change the vectors, on some of the posts.
await embed.dispose();
const full = await pipeline("feature-extraction", model.id, { dtype: "fp32" });
let same = 0;
const some = posts.slice(0, 200);
for (const [i, post] of some.entries()) {
  const vector = await vectorOf(full, model.ask(post.text));
  same += vector.reduce((sum, value, j) => sum + value * vectors[i][j], 0);
}
console.log(`  8-bit against full weights, mean cosine: ${(same / some.length).toFixed(3)}`);
