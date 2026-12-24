/**
 * EmbeddingGemma 2 (Apache 2.0): a post's words in, a vector out.
 *
 * Only the model's text part is loaded, with 4-bit weights on one processor
 * thread. The revision and the digests are pinned, so a change upstream can't
 * swap the model under us.
 */
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { AutoConfig, AutoModel, AutoTokenizer, env } from "@huggingface/transformers";

const MODEL = "onnx-community/embeddinggemma-2-ONNX";
const pinned = JSON.parse(readFileSync(new URL("./model.json", import.meta.url), "utf8"));
const MAX_TOKENS = 512;

function sha256(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path).on("error", reject).on("data", (chunk) => hash.update(chunk)).on("end", () => resolve(hash.digest("hex")));
  });
}

/** Refuses model files that are missing or not the pinned ones. */
export async function verify(folder) {
  for (const [file, digest] of Object.entries(pinned.sha256)) {
    if (await sha256(join(folder, MODEL, pinned.revision, file)) !== digest) throw new Error(`The topic model's ${file} is not the pinned one`);
  }
}

/** `download` false: only what is in the folder, and only when its digests are right. */
export async function load(folder, { download = false } = {}) {
  env.cacheDir = folder;
  env.allowRemoteModels = download;
  if (!download) await verify(folder);
  const revision = pinned.revision;
  const config = await AutoConfig.from_pretrained(MODEL, { revision });
  config.vision_config = config.audio_config = null;
  const model = await AutoModel.from_pretrained(MODEL, { config, revision, dtype: "q4", session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 } });
  const tokenizer = await AutoTokenizer.from_pretrained(MODEL, { revision });
  if (download) await verify(folder);
  return async (text) => {
    // The model card's words for sorting into classes.
    const inputs = await tokenizer([`task: classification | query: ${text}`], { truncation: true, max_length: MAX_TOKENS });
    return (await model(inputs)).sentence_embedding.data;
  };
}
