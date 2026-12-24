/**
 * The process the sidecar starts (src/discovery/TopicModel.ts): answers
 * { id, texts } with { id, answers, cpuMs, memoryMb }, one text at a time.
 * It ends with the sidecar, or when the sidecar has no more posts for a while,
 * which gives its memory back.
 */
import { setPriority } from "node:os";
import { classifier } from "./classifier.mjs";
import { load } from "./model.mjs";

try { setPriority(10); } catch { /* It only runs less politely. */ }
process.on("disconnect", () => process.exit(0));

const classify = classifier();
const ready = load(process.env.HF_CACHE_DIR);
ready.catch((error) => {
  process.send({ failed: String(error?.message ?? error).slice(0, 300) }, () => process.exit(1));
});

let turn = Promise.resolve();
process.on("message", ({ id, texts }) => {
  turn = turn.then(async () => {
    const embed = await ready;
    const cpu = process.cpuUsage();
    const answers = [];
    for (const text of texts) answers.push(classify(await embed(text)));
    const { user, system } = process.cpuUsage(cpu);
    process.send({ id, answers, cpuMs: Math.round((user + system) / 1000), memoryMb: Math.round(process.memoryUsage().rss / 1048576) });
  }).catch((error) => { process.send({ id, failed: String(error?.message ?? error).slice(0, 300) }); });
});
