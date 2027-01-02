/** EmbeddingGemma's scores over their lines for every post, with what staging runs (topic-model/): node eg.mjs posts.json out.json modelFolder shard shards */
import { readFileSync, writeFileSync } from "node:fs";
import { suspicion } from "../../topic-model/classifier.mjs";
import { load } from "../../topic-model/model.mjs";

const [, , from, to, folder, shard, shards] = process.argv, posts = JSON.parse(readFileSync(from, "utf8")), out = {};
const embed = await load(folder), isSuspect = suspicion();
const { dims, questions } = JSON.parse(readFileSync(new URL("../../topic-model/harm-classifier.json", import.meta.url), "utf8"));
const rows = Object.entries(questions).map(([name, { scale, weights, cut }]) => { const bytes = Buffer.from(weights, "base64"); return { name, cut, w: Array.from({ length: dims + 1 }, (_, i) => bytes.readInt16LE(i * 2) * scale) }; });
for (const [i, { text }] of posts.entries()) {
  if (i % shards !== Number(shard)) continue;
  const vector = Array.from(await embed(text.slice(0, 4000))), length = Math.hypot(...vector);
  out[i] = { suspect: isSuspect(vector).suspect, ...Object.fromEntries(rows.map(({ name, cut, w }) => [name, Math.round((w.reduce((sum, weight, j) => sum + weight * (j < dims ? vector[j] / length : 1), 0) - cut) * 1000) / 1000])) };
}
writeFileSync(to, JSON.stringify(out));
