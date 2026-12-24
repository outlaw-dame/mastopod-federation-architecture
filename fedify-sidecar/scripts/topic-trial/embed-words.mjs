/**
 * EmbeddingGemma 2, words only, 4-bit, one thread, without its picture and sound parts:
 *   node embed-words.mjs posts.json out.json shard shards
 *   node embed-words.mjs posts.json - time
 * Run from a folder that has @huggingface/transformers.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(join(process.cwd(), "x.js"));
const T = await import(pathToFileURL(require.resolve("@huggingface/transformers")).href);
const [, , from, to, shard, shards] = process.argv;
const ID = "onnx-community/embeddinggemma-2-ONNX";
const revision = process.env.REVISION;
const { posts } = JSON.parse(readFileSync(from, "utf8"));
const rss = () => Math.round(process.memoryUsage().rss / 1048576);
const before = rss();
const loading = performance.now();
const config = await T.AutoConfig.from_pretrained(ID, { revision });
config.vision_config = config.audio_config = null;
const model = await T.AutoModel.from_pretrained(ID, { config, revision, dtype: "q4", session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 } });
const tokenizer = await T.AutoTokenizer.from_pretrained(ID, { revision });
const embed = async (text) => {
  const inputs = await tokenizer([`task: classification | query: ${text}`], { truncation: true, max_length: 512 });
  return Array.from((await model(inputs)).sentence_embedding.data, (value) => Math.round(value * 1e5) / 1e5);
};
if (shard === "time") {
  await embed("warm up");
  console.log(`loading ${((performance.now() - loading) / 1000).toFixed(1)} s, ${rss() - before} MiB`);
  const some = posts.filter((_, i) => i % Math.floor(posts.length / 200) === 0).slice(0, 200);
  const cpu = process.cpuUsage();
  for (const post of some) await embed(post.text);
  const used = process.cpuUsage(cpu);
  console.log(`${((used.user + used.system) / 1000 / some.length).toFixed(0)} CPU ms a post, ${rss() - before} MiB, input names: ${Object.keys(await tokenizer(["x"]))}`);
} else {
  const out = {};
  for (const [id, post] of posts.entries()) if (id % Number(shards) === Number(shard)) out[id] = await embed(post.text);
  writeFileSync(to, JSON.stringify(out));
}
