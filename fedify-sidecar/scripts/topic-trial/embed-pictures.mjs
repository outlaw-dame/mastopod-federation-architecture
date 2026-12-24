/**
 * EmbeddingGemma 2 with a post's words and its first picture, smallest detail, 4-bit, one thread:
 *   node embed-pictures.mjs posts.json out-prefix shard shards | node embed-pictures.mjs posts.json - time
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
const config = await T.AutoConfig.from_pretrained(ID, { revision });
config.audio_config = null;
const model = await T.AutoModel.from_pretrained(ID, { config, revision, dtype: "q4", session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 } });
const processor = await T.AutoProcessor.from_pretrained(ID, { revision });
processor.image_processor.max_soft_tokens = 70;
const embed = async (post, seen = true) => {
  const words = `task: classification | query: ${[post.text, post.alt].filter(Boolean).join(" ")}`;
  const inputs = seen ? await processor(`${words} <|image|>`, [[await T.load_image(post.frames[0])]]) : await processor(words);
  return Array.from((await model(inputs)).sentence_embedding.data, (value) => Math.round(value * 1e5) / 1e5);
};
if (shard === "time") {
  const some = posts.slice(0, 41);
  await embed(some[0]);
  console.log(`loaded with the picture part: ${rss() - before} MiB`);
  for (const seen of [false, true]) {
    let peak = 0;
    const cpu = process.cpuUsage();
    const at = performance.now();
    for (const post of some.slice(1)) { await embed(post, seen); peak = Math.max(peak, rss()); }
    const used = process.cpuUsage(cpu);
    console.log(`${seen ? "words and picture" : "words"}: ${((used.user + used.system) / 1000 / (some.length - 1)).toFixed(0)} CPU ms, ${((performance.now() - at) / (some.length - 1)).toFixed(0)} ms a post, most memory ${peak - before} MiB`);
  }
} else {
  const [both, words] = [{}, {}];
  let failed = 0;
  for (const [id, post] of posts.entries()) {
    if (id % Number(shards) !== Number(shard)) continue;
    words[id] = await embed(post, false);
    try { both[id] = await embed(post); } catch (error) { both[id] = words[id]; if (failed++ === 0) console.log(`a picture failed: ${String(error?.message).slice(0, 200)}`); }
  }
  console.log(`shard ${shard}: ${failed} pictures failed of ${Object.keys(both).length}`);
  writeFileSync(`${to}-both-${shard}.json`, JSON.stringify(both));
  writeFileSync(`${to}-words-${shard}.json`, JSON.stringify(words));
}
