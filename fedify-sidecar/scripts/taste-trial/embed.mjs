/** Vectors as the sidecar makes them: node embed.mjs posts.json out.json task shard shards */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const T = await import(pathToFileURL(createRequire(join(process.cwd(), "x.js")).resolve("@huggingface/transformers")).href);
const [, , from, to, task, shard, shards] = process.argv;
const id = "onnx-community/embeddinggemma-2-ONNX", { revision } = JSON.parse(readFileSync(new URL("../../topic-model/model.json", import.meta.url), "utf8"));
const config = await T.AutoConfig.from_pretrained(id, { revision });
config.vision_config = config.audio_config = null;
const model = await T.AutoModel.from_pretrained(id, { config, revision, dtype: "q4", session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 } });
const tokenizer = await T.AutoTokenizer.from_pretrained(id, { revision });
const posts = JSON.parse(readFileSync(from, "utf8")), out = {}, start = Date.now();
for (const [i, { text }] of posts.entries()) if (i % Number(shards) === Number(shard)) {
  out[i] = Array.from((await model(await tokenizer([`task: ${task} | query: ${text}`], { truncation: true, max_length: 512 }))).sentence_embedding.data, (v) => Math.round(v * 1e5) / 1e5);
}
if (shard === "0") console.log("RESULT", task, Math.round((Date.now() - start) / Object.keys(out).length), "ms a post");
writeFileSync(to, JSON.stringify(out));
