// The sidecar's own model on each headline, under the prompt it uses now and the two the model card has for this.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AutoConfig, AutoModel, AutoTokenizer, env } from "@huggingface/transformers";

const [folder, input, output, part, parts] = process.argv.slice(2);
const { revision } = JSON.parse(readFileSync("./model.json", "utf8"));
env.allowRemoteModels = false;
env.localModelPath = join(folder, "onnx-community/embeddinggemma-2-ONNX");
env.useFSCache = false;
const config = await AutoConfig.from_pretrained(revision);
config.audio_config = null;
config.vision_config = null;
const model = await AutoModel.from_pretrained(revision, { config, dtype: "q4", session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 } });
const tokenizer = await AutoTokenizer.from_pretrained(revision);
const prompts = process.argv[7] ? { similarity: "task: sentence similarity | query: " } : { clustering: "task: clustering | query: ", similarity: "task: sentence similarity | query: " };
const rows = JSON.parse(readFileSync(input, "utf8")).map((row, index) => ({ ...row, index })).filter(({ index }) => index % Number(parts) === Number(part));
const out = [];
const cpu = process.cpuUsage();
for (const { index, title } of rows) {
  const vectors = {};
  for (const [name, prompt] of Object.entries(prompts)) {
    const inputs = await tokenizer([prompt + title], { truncation: true, max_length: 512 });
    vectors[name] = [...(await model(inputs)).sentence_embedding.data].map((value) => Number(value.toFixed(5)));
  }
  out.push({ index, vectors });
  if (out.length % 25 === 0) console.log(part, out.length, "of", rows.length);
}
const { user, system } = process.cpuUsage(cpu);
console.log(`${rows.length} headlines, ${Math.round((user + system) / 1000 / rows.length / 2)} CPU ms each`);
writeFileSync(output, JSON.stringify(out));
