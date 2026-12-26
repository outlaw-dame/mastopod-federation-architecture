/** One ready-made model on the hand-written posts, in a process of its own: node try-models.mjs name */
import { handWritten, report, transformers } from "./shared.mjs";
const T = await transformers();
const posts = handWritten();
const name = process.argv[2];
const one = { session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 } };
const rss = () => process.memoryUsage().rss / 1048576;
const before = rss();
const sig = (x) => 1 / (1 + Math.exp(-x));
async function classifier(id, dtype, pick) {
  const model = await T.AutoModelForSequenceClassification.from_pretrained(id, { dtype, ...one });
  const tokenizer = await T.AutoTokenizer.from_pretrained(id);
  return async (text) => pick(Array.from((await model(await tokenizer(text, { truncation: true, max_length: 256 }))).logits.data), model.config);
}
const makers = {
  "content-safety-guard-small": () => classifier("onnx-community/content-safety-guard-small-ONNX", "q8", (l) => sig(l[5])),
  "content-safety-guard-small unsafe": () => classifier("onnx-community/content-safety-guard-small-ONNX", "q8", (l) => sig(l[0])),
  "zlm-moderation-edge": () => classifier("zgpu-ai/zlm-v1-moderation-edge", "q8", (l) => sig(l[8])),
  "koala-text-moderation": () => classifier("KoalaAI/Text-Moderation", "q8", (l, c) => { const e = l.map(Math.exp), s = e.reduce((a, b) => a + b); return e[c.label2id.S] / s; }),
  "distilbert-nsfw": () => classifier("jdp8/distilbert-nsfw-text-classifier", "q8", (l, c) => sig(l[c.label2id.nsfw ?? 1] - l[c.label2id.safe ?? 0])),
  "zeroshot-small": async () => {
    const z = await T.pipeline("zero-shot-classification", "Horizon-Labs/multilingual-zeroshot-small", { dtype: "q8", ...one });
    return async (text) => (await z(text, ["sexual or pornographic"], { hypothesis_template: "This post is {}.", multi_label: true })).scores[0];
  },
  "embeddinggemma, no examples": async () => {
    const id = "onnx-community/embeddinggemma-2-ONNX";
    const config = await T.AutoConfig.from_pretrained(id);
    config.vision_config = config.audio_config = null;
    const model = await T.AutoModel.from_pretrained(id, { config, dtype: "q4", ...one });
    const tokenizer = await T.AutoTokenizer.from_pretrained(id);
    const embed = async (text) => {
      const v = Array.from((await model(await tokenizer([`task: classification | query: ${text}`], { truncation: true, max_length: 512 }))).sentence_embedding.data);
      const n = Math.hypot(...v); return v.map((x) => x / n);
    };
    const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
    const yes = await embed("Pornographic post: explicit sex, nude pictures, fetish or an offer of sex");
    const no = await embed("Everyday post: animals, food, news, sport, work, friends, music, law or health");
    return async (text) => { const v = await embed(text); return sig(20 * (dot(v, yes) - dot(v, no))); };
  },
};
const score = await makers[name]();
for (let i = 0; i < 5; i += 1) await score("warm up, a short post about nothing much");
const cpu = process.cpuUsage();
const items = [];
for (const post of posts) items.push({ ...post, score: await score(post.text) });
const used = process.cpuUsage(cpu);
report(name, items, `${((used.user + used.system) / 1000 / items.length).toFixed(0)} CPU ms a post, ${(rss() - before).toFixed(0)} MiB`);
for (const i of items.filter((i) => (i.score >= 0.5) !== Boolean(i.sexual)).slice(0, 60)) console.log(`    ${i.sexual ? "missed " : "mistake"} ${i.score.toFixed(2)} [${i.word}] ${i.text.slice(0, 110)}`);
