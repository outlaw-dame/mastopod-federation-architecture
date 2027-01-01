// The vectors of items.json with the sidecar's own copy of EmbeddingGemma 2: node embed.mjs <part> <parts> <topic-model folder> <model folder>
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [part, parts, folder, cache] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4], process.argv[5]];
const { AutoConfig, AutoModel, AutoTokenizer, env } = await import(pathToFileURL(createRequire(`${folder}/package.json`).resolve("@huggingface/transformers")));
const { revision } = JSON.parse(readFileSync(`${folder}/model.json`, "utf8")), id = "onnx-community/embeddinggemma-2-ONNX";
env.cacheDir = cache;
const config = await AutoConfig.from_pretrained(id, { revision }); config.audio_config = null; config.vision_config = null;
const model = await AutoModel.from_pretrained(id, { revision, config, dtype: "q4", session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 } });
const tokenizer = await AutoTokenizer.from_pretrained(id, { revision });
const { texts, queries } = JSON.parse(readFileSync("items.json", "utf8"));
const all = [...texts.map((t) => `title: none | text: ${t}`), ...queries.map((t) => `task: search result | query: ${t}`)];
const vectors = {}; let tokens = 0; const began = Date.now();
for (let i = part; i < all.length; i += parts) {
  const inputs = await tokenizer([all[i]], { truncation: true, max_length: 512 });
  tokens += inputs.input_ids.dims[1];
  vectors[i] = Array.from((await model(inputs)).sentence_embedding.data, (x) => Math.round(x * 1e6) / 1e6);
}
writeFileSync(`v-${part}.json`, JSON.stringify({ vectors, tokens, ms: Date.now() - began }));
