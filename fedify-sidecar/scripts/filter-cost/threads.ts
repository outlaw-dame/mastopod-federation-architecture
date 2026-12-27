/** Which threads the processor time goes to, with and without posts. tsx threads.ts default|1|32 */
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const mode = process.argv[2]!;
const path = createRequire(createRequire(import.meta.url).resolve("@xenova/transformers")).resolve("onnxruntime-node");
const runtime = await import(pathToFileURL(path).href), { InferenceSession } = runtime.default ?? runtime;
const create = InferenceSession.create.bind(InferenceSession);
if (mode !== "default") InferenceSession.create = (model: unknown, options: object) => create(model, { ...options, intraOpNumThreads: Number(mode), interOpNumThreads: 1 });
const tasks = () => new Set(readdirSync("/proc/self/task"));
const before = tasks();
const { embed } = await import("../../src/mrf/embedding/EmbeddingModel.js");
await embed("warm up");
const added = [...tasks()].filter((id) => !before.has(id));
const read = () => { let own = 0, model = 0; for (const id of tasks()) { const f = readFileSync(`/proc/self/task/${id}/stat`, "utf8").split(") ")[1]!.split(" "); const t = (Number(f[11]) + Number(f[12])) * 10; if (added.includes(id)) model += t; else own += t; } return { own, model }; };
const text = "The council met again last night and people were not happy with how the new bus lanes were planned, so expect more of this ".repeat(2);
for (const [name, posts, gap] of [["idle", 0, 500], ["with posts", 1, 500], ["with posts back to back", 1, 0]] as const) {
  const a = read(), n = gap ? 40 : 200, t = performance.now();
  for (let i = 0; i < n; i++) { if (posts) await embed(text + i); if (gap) await new Promise((r) => setTimeout(r, gap)); }
  const b = read(), s = performance.now() - t;
  console.log(`threads=${mode}, ${added.length} threads added by the model, ${name}: per round main ${((b.own - a.own) / n).toFixed(1)} ms, model threads ${((b.model - a.model) / n).toFixed(1)} ms, ${(s / n - gap).toFixed(1)} ms waiting`);
}
