import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** The library from the folder this is run in, not this repository's older one. */
export async function transformers() {
  const require = createRequire(join(process.cwd(), "x.js"));
  return import(pathToFileURL(require.resolve("@huggingface/transformers")).href);
}
export const handWritten = () => readFileSync(new URL("./eval.tsv", import.meta.url), "utf8").split("\n")
  .filter((line) => line && !line.startsWith("#")).map((line) => { const [word, lang, sexual, text] = line.split("\t"); return { word, lang, sexual: Number(sexual), text }; });

/** Chance that a sexual post scores above another one. */
export function auc(items) {
  const yes = items.filter((i) => i.sexual), no = items.filter((i) => !i.sexual);
  let sum = 0;
  for (const a of yes) for (const b of no) sum += a.score > b.score ? 1 : a.score === b.score ? 0.5 : 0;
  return sum / (yes.length * no.length);
}
/** The most sexual posts caught while at most `share` of the others are. */
export function caught(items, share) {
  const no = items.filter((i) => !i.sexual).map((i) => i.score).sort((a, b) => b - a);
  const cut = no[Math.floor(share * no.length)];
  const yes = items.filter((i) => i.sexual);
  return { cut, caught: yes.filter((i) => i.score > cut).length / yes.length };
}
export function report(name, items, cost = "") {
  const pct = (v) => `${(100 * v).toFixed(0)}%`;
  const at = (s) => { const c = caught(items, s); return `${pct(c.caught)} (cut ${c.cut.toFixed(3)})`; };
  console.log(`RESULT ${name}: AUC ${auc(items).toFixed(3)} | caught with 0 wrong ${at(0)} | with 2% wrong ${at(0.02)} | with 5% wrong ${at(0.05)} | ${cost}`);
  const half = items.filter((i) => (i.score >= 0.5) !== Boolean(i.sexual));
  console.log(`  at 0.5: wrong ${half.length} of ${items.length}: missed ${half.filter((i) => i.sexual).length}, blocked by mistake ${half.filter((i) => !i.sexual).length}`);
}
