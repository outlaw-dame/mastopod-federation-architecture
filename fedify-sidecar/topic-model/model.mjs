/**
 * EmbeddingGemma 2 (Apache 2.0): a post's words in, a vector out;
 * with `pictures`, a post's words and its picture.
 *
 * Only the parts needed are loaded, with 4-bit weights on one processor thread. The revision and the digests are pinned, so a change upstream can't
 * swap the model under us.
 */
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { AutoConfig, AutoModel, AutoProcessor, AutoTokenizer, env, RawImage } from "@huggingface/transformers";
import sharp from "sharp";

const MODEL = "onnx-community/embeddinggemma-2-ONNX";
const pinned = JSON.parse(readFileSync(new URL("./model.json", import.meta.url), "utf8"));
const MAX_TOKENS = 512;
/** The smallest detail the model takes. More made no difference in the trial and costs several times as much. */
const PICTURE_TOKENS = 70;
/** A small file can unpack into a huge picture. */
const MAX_PIXELS = 40_000_000;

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
export async function load(folder, { download = false, pictures = false } = {}) {
  env.allowRemoteModels = download;
  let id = MODEL;
  let options = { revision: pinned.revision };
  if (download) {
    env.cacheDir = folder;
  } else {
    await verify(folder);
    // Read as plain local files. Through its cache the library looks for the tokenizer under
    // "main", whatever the revision, and finds none when it may not go online.
    env.localModelPath = join(folder, MODEL);
    env.useFSCache = false;
    id = pinned.revision;
    options = {};
  }
  const config = await AutoConfig.from_pretrained(id, options);
  config.audio_config = null;
  if (!pictures) config.vision_config = null;
  const model = await AutoModel.from_pretrained(id, { ...options, config, dtype: "q4", session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 } });
  const tokenizer = await AutoTokenizer.from_pretrained(id, options);
  const processor = pictures ? await AutoProcessor.from_pretrained(id, options) : null;
  if (processor) processor.image_processor.max_soft_tokens = PICTURE_TOKENS;
  if (download) await verify(folder);
  return async (text, picture, task = "classification") => {
    // The model card's words for sorting into classes ("classification") or for finding those that belong together ("clustering").
    const prompt = `task: ${task} | query: ${text}`;
    const inputs = picture
      ? await processor(`${prompt} <|image|>`, [[picture]])
      : await tokenizer([prompt], { truncation: true, max_length: MAX_TOKENS });
    return (await model(inputs)).sentence_embedding.data;
  };
}

/** A picture's pixels, from the kinds of file every browser shows. Anything else throws. */
export async function pixels(file) {
  const image = sharp(file, { limitInputPixels: MAX_PIXELS, failOn: "error" });
  const { format } = await image.metadata();
  if (!["jpeg", "png", "webp", "gif"].includes(format)) throw new Error("not a picture the topic model reads");
  const { data, info } = await image.toColourspace("srgb").removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return new RawImage(new Uint8ClampedArray(data), info.width, info.height, info.channels);
}
