// The finished grouping, with the real model, on today's headlines of a news index, whose own grouping is the answer.
import { readFileSync } from "node:fs";
import { SameStory } from "../../src/discovery/SameStory.js";
import { sharedModelProcess } from "../../src/discovery/ModelProcess.js";
const rows: { story: number; lang: string; title: string; outlet: string }[] = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
const store = new Map<string, string>();
const story = new SameStory({ cache: { get: async (k) => store.get(k) ?? null, set: async (k, v) => store.set(k, v) }, process: sharedModelProcess(), logger: { info: console.log, warn: console.log } });
const sites = new Map<string, string>();
const site = (outlet: string) => sites.get(outlet) ?? (sites.set(outlet, `https://site${sites.size}.example/`), sites.get(outlet)!);
const total: Record<string, number[]> = {};
const wrong: string[] = [];
for (const lang of new Set(rows.map((r) => r.lang))) {
  const mine = rows.filter((r) => r.lang === lang);
  const sum = total[lang] = [0, 0, 0];
  for (let i = 0; i < mine.length; i += 60) {
    const part = mine.slice(i, i + 60);
    const pages = part.map((r) => ({ url: site(r.outlet), title: r.title }));
    let answer = await story.group(pages);
    for (let n = 0; !answer.complete && n < 120; n += 1) { await new Promise((r) => setTimeout(r, 1000)); answer = await story.group(pages); }
    part.forEach((a, x) => part.slice(x + 1).forEach((b) => { if (a.story === b.story && a.outlet !== b.outlet) sum[2]! += 1; }));
    for (const s of answer.stories) s.forEach((x, k) => s.slice(k + 1).forEach((y) => {
      const same = part[x]!.story === part[y]!.story; sum[same ? 0 : 1]! += 1;
      if (!same) wrong.push(`[${lang}] ${part[x]!.title.slice(0, 120)}  ||  ${part[y]!.title.slice(0, 120)}`);
    }));
  }
}
for (const [lang, [r, w, all]] of Object.entries(total)) console.log(`RESULT ${lang}: ${r} pairs right, ${w} wrong, of ${all}`);
for (const line of wrong) console.log("WRONG", line);
process.exit(0);
