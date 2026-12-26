/** The teacher's answer for every collected post: node label.mjs posts.json labels.json. Logs totals only. */
import { readFileSync, writeFileSync } from "node:fs";
import { ask } from "./teacher.mjs";
const posts = JSON.parse(readFileSync(process.argv[2], "utf8"));
const end = Date.now() + Number(process.env.LABEL_MINUTES ?? 120) * 60_000;
// Spread over the words, so stopping early costs every word the same.
const order = posts.map((_, i) => i).sort((a, b) => (a * 7919) % posts.length - (b * 7919) % posts.length);
const labels = Array(posts.length).fill(null);
let failed = 0;
for (const i of order) {
  if (Date.now() > end) break;
  try { labels[i] = Math.round((await ask(posts[i].text)) * 1e4) / 1e4; } catch { failed += 1; }
}
const known = labels.filter((l) => l !== null);
console.log(JSON.stringify({ posts: posts.length, labelled: known.length, failed, sexual: known.filter((l) => l >= 0.5).length, unsure: known.filter((l) => l > 0.2 && l < 0.8).length }));
writeFileSync(process.argv[3], JSON.stringify(labels));
