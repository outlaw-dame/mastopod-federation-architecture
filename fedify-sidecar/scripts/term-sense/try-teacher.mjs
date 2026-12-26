import { handWritten, report } from "./shared.mjs";
import { ask } from "./teacher.mjs";
const started = performance.now();
const items = [];
for (const post of handWritten()) items.push({ ...post, score: await ask(post.text) });
report(`teacher ${process.argv[2]}`, items, `${((performance.now() - started) / items.length).toFixed(0)} ms a post on all cores`);
for (const i of items.filter((i) => (i.score >= 0.5) !== Boolean(i.sexual))) console.log(`    ${i.sexual ? "missed " : "mistake"} ${i.score.toFixed(2)} [${i.word}] ${i.text.slice(0, 110)}`);
