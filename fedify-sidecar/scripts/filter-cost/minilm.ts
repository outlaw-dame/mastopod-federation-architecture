/** What the keyword filter's MiniLM costs per post, and what its phrases catch. Totals only. tsx minilm.ts posts.json default|one out.json */
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { pathToFileURL } from "node:url";
const [, , from, mode, to] = process.argv;
if (mode === "one") {
  // The library passes no thread count, and ONNX then takes every core. Same runtime object as the library's own.
  const path = createRequire(createRequire(import.meta.url).resolve("@xenova/transformers")).resolve("onnxruntime-node");
  const runtime = await import(pathToFileURL(path).href);
  const InferenceSession = (runtime.default ?? runtime).InferenceSession;
  const create = InferenceSession.create.bind(InferenceSession);
  InferenceSession.create = (model: unknown, options: object) => { console.log("one thread set"); return create(model, { ...options, intraOpNumThreads: 1, interOpNumThreads: 1 }); };
}
const { embed } = await import("../../src/mrf/embedding/EmbeddingModel.js");
const { communitySafetyKeywordDefaults } = await import("../../src/admin/mrf/community-safety-profile.js");
const { InMemoryMRFAdminStore } = await import("../../src/admin/mrf/store.memory.js");
const { ensureDefaultModuleConfigs } = await import("../../src/admin/mrf/bootstrap.js");
const { evaluateKeywordFilter } = await import("../../src/mrf/KeywordFilterPolicy.js");
const posts = JSON.parse(readFileSync(from, "utf8")) as Array<{ text: string; set: string; part: string; label: number }>;
await embed("warm up");
const paced = posts.filter((p) => p.part === "test").slice(0, 100);
let cpu = process.cpuUsage(), wall = 0;
for (const { text } of paced) { const t = performance.now(); await embed(text); wall += performance.now() - t; await new Promise((r) => setTimeout(r, 400)); }
let used = process.cpuUsage(cpu);
console.log(`MiniLM, ${mode}: ${((used.user + used.system) / 1000 / paced.length).toFixed(1)} ms of processor and ${(wall / paced.length).toFixed(1)} ms of waiting per post, ${availableParallelism()} cores, ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
const vectors: number[][] = [];
for (const { text } of posts) vectors.push(Array.from(await embed(text)));
const phrases: Record<string, number[]> = {};
for (const rule of communitySafetyKeywordDefaults(true).rules.filter((r) => r.semantic)) phrases[rule.pattern] = Array.from(await embed(rule.pattern));
const found: Array<string | null> = [];
if (mode === "one") {
  // The filter itself, set up as on staging (community-safety-v2).
  const now = () => new Date().toISOString(), store = new InMemoryMRFAdminStore(now);
  await ensureDefaultModuleConfigs(store, now, "community-safety-v2");
  for (const [i, { text }] of posts.entries()) {
    const d = await evaluateKeywordFilter(store, { activityId: `https://example.test/${i}`, actorUri: "https://example.test/a", protocol: "ap", text });
    found.push(d ? (d.similarity === undefined ? "word" : "meaning") + ":" + d.appliedAction : null);
  }
}
writeFileSync(to!, JSON.stringify({ vectors, phrases, found }));
