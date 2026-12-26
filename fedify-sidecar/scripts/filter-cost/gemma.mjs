/** The same for EmbeddingGemma 2, loaded as the sidecar loads it (one thread): node gemma.mjs posts.json folder out.json shard shards [paced] */
import { readFileSync, writeFileSync } from "node:fs";
import { load } from "../../topic-model/model.mjs";
const [, , from, folder, to, shard, shards, paced] = process.argv;
const posts = JSON.parse(readFileSync(from, "utf8"));
if (paced === "fetch") { await load(folder, { download: true, pictures: true }); process.exit(0); }
const embed = await load(folder);
if (paced) {
  await embed("warm up");
  for (const [name, some] of [["short posts", posts.filter((p) => p.part === "test").slice(0, 100)], ["posts of 1,000 letters", Array.from({ length: 30 }, (_, i) => ({ text: posts.slice(i * 12, i * 12 + 12).map((p) => p.text).join(" ").slice(0, 1000) }))]]) {
    const cpu = process.cpuUsage(); let wall = 0;
    for (const { text } of some) { const t = performance.now(); await embed(text); wall += performance.now() - t; await new Promise((r) => setTimeout(r, 200)); }
    const { user, system } = process.cpuUsage(cpu);
    console.log(`EmbeddingGemma 2, one thread, ${name}: ${((user + system) / 1000 / some.length).toFixed(1)} ms of processor and ${(wall / some.length).toFixed(1)} ms of waiting per post, ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
  }
  process.exit(0);
}
const out = {};
for (const [i, { text }] of posts.entries()) if (i % shards == shard) out[i] = Array.from(await embed(text), (v) => Math.round(v * 1e5) / 1e5);
writeFileSync(to, JSON.stringify(out));
