/**
 * Embeds the kept posts with one setup, in a process of its own, so that its
 * time and memory are its own:
 *   node embed.mjs posts.json out.json setup threads [how many posts]
 * threads 0 leaves the runtime's own choice. With a number of posts it only
 * measures, and writes no vectors.
 * Run from a folder that has @huggingface/transformers.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(join(process.cwd(), "x.js"));
const { pipeline } = await import(pathToFileURL(require.resolve("@huggingface/transformers")).href);
const [, , from, to, name, threadsArg, limitArg] = process.argv;
const QWEN = { id: "onnx-community/Qwen3-Embedding-0.6B-ONNX", pooling: "last_token", dtype: "q8" };
const GEMMA = { id: "onnx-community/embeddinggemma-2-ONNX", pooling: "mean", dtype: "q8" };
// Each model card's own advice on the words before the text.
const instruct = (text) => `Instruct: Identify the topic of the given social media post\nQuery:${text}`;
const classify = (text) => `task: classification | query: ${text}`;
const plain = (text) => text;
const SETUPS = {
  minilm: { id: "Xenova/paraphrase-multilingual-MiniLM-L12-v2", pooling: "mean", dtype: "q8", ask: plain, about: plain },
  granite: { id: "onnx-community/granite-embedding-97m-multilingual-r2-ONNX", pooling: "cls", dtype: "q8", ask: plain, about: plain },
  qwen: { ...QWEN, ask: instruct, about: plain },
  "qwen-q4": { ...QWEN, dtype: "q4", ask: instruct, about: plain },
  "qwen-bare": { ...QWEN, ask: plain, about: plain },
  "qwen-short": { ...QWEN, ask: (text) => plain(text.slice(0, 200)), about: plain },
  gemma: { ...GEMMA, ask: classify, about: classify },
  "gemma-q4": { ...GEMMA, dtype: "q4", ask: classify, about: classify },
  "gemma-short": { ...GEMMA, ask: (text) => classify(text.slice(0, 200)), about: classify },
};
const setup = SETUPS[name];
const threads = Number(threadsArg);
const limit = Number(limitArg ?? 0);
const { posts: all, about } = JSON.parse(readFileSync(from, "utf8"));
// Spread over the file, so both networks and all lengths are in it.
const posts = limit ? all.filter((_, i) => i % Math.floor(all.length / limit) === 0).slice(0, limit) : all;
const rss = () => Math.round(process.memoryUsage().rss / 1048576);

const before = rss();
const embed = await pipeline("feature-extraction", setup.id, {
  dtype: setup.dtype,
  ...(threads ? { session_options: { intraOpNumThreads: threads, interOpNumThreads: 1, extra: { session: { intra_op: { allow_spinning: "0" } } } } } : {}),
});
const vectorOf = async (text) =>
  Array.from((await embed(text, { pooling: setup.pooling, normalize: true })).data, (value) => Math.round(value * 1e5) / 1e5);
for (let i = 0; i < 5; i += 1) await vectorOf(setup.ask("warm up"));
const [started, cpu] = [performance.now(), process.cpuUsage()];
let peak = rss();
let size = 0;
const vectors = [];
for (const [i, post] of posts.entries()) {
  const vector = await vectorOf(setup.ask(post.text));
  size = vector.length;
  if (!limit) vectors.push(vector);
  if (i % 25 === 0) peak = Math.max(peak, rss());
}
const used = process.cpuUsage(cpu);
console.log(JSON.stringify({
  setup: name, dtype: setup.dtype, threads: threads || "own choice", posts: posts.length, size,
  msPerPost: +((performance.now() - started) / posts.length).toFixed(1),
  cpuMsPerPost: +((used.user + used.system) / 1000 / posts.length).toFixed(1), peakAddedMiB: peak - before,
  parts: Object.keys(embed.model.sessions ?? {}).join(","),
}));
if (!limit) {
  const aboutVectors = [];
  for (const text of about) aboutVectors.push(await vectorOf(setup.about(text)));
  writeFileSync(to, JSON.stringify({ vectors, about: aboutVectors }));
}
