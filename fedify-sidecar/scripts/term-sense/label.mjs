/** A chat model's answer for collected posts: node label.mjs posts.json out.json minutes [first.json]. Logs totals only.
 * With the first judge's answers: only the test posts, those it was unsure of and those the labelers see otherwise. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { ask } from "./teacher.mjs";
const [, , from, to, minutes, firstFile] = process.argv;
const posts = JSON.parse(readFileSync(from, "utf8"));
const first = firstFile ? JSON.parse(readFileSync(firstFile, "utf8")) : null;
const end = Date.now() + Number(minutes) * 60_000;
const test = (post) => BigInt(`0x${createHash("sha256").update(post.author).digest("hex")}`) % 5n === 0n;
const adult = (post) => [...post.bluesky, ...post.blacksky].some((value) => value === "porn" || value === "sexual");
const rank = (i) => {
  if (!first) return 1;
  if (first[i] === null) return 0;
  if (test(posts[i])) return 1;
  return (first[i] > 0.2 && first[i] < 0.8) || (posts[i].picture && posts[i].net === "at" && (first[i] >= 0.5) !== adult(posts[i])) ? 2 : 0;
};
// Spread over the words, so stopping early costs every word the same.
const order = posts.map((_, i) => i).filter((i) => rank(i) > 0).sort((a, b) => rank(a) - rank(b) || (a * 7919) % posts.length - (b * 7919) % posts.length);
const labels = Array(posts.length).fill(null);
let failed = 0;
for (const i of order) {
  if (Date.now() > end) break;
  try { labels[i] = Math.round((await ask(posts[i].text)) * 1e4) / 1e4; } catch { failed += 1; }
}
const known = labels.filter((l) => l !== null);
console.log(JSON.stringify({ posts: posts.length, toAsk: order.length, answered: known.length, failed, sexual: known.filter((l) => l >= 0.5).length, unsure: known.filter((l) => l > 0.2 && l < 0.8).length }));
if (failed > known.length) process.exit(1);
writeFileSync(to, JSON.stringify(labels));
