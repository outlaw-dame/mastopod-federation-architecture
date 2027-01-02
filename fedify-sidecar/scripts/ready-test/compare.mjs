/**
 * Compares ready-made classifiers with today's check at the same number of stops: node compare.mjs posts.json ready-1.json,ready-2.json label eg*.json
 * Each way of checking stops its top share of the new posts for hate, threat and rude; ChatGPT's larger model then judges the stopped ones, not
 * knowing which way stopped them. OpenAI's moderation tool and ChatGPT's small model read only what a picker finds suspect, as they would on staging.
 * A post's words only are sent. The log gets numbers, never a post, its author or its address.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const [, , from, readyFrom, label, ...files] = process.argv, json = (file) => JSON.parse(readFileSync(file, "utf8"));
const posts = json(from), ready = Object.assign({}, ...readyFrom.split(",").map(json)), eg = Object.assign({}, ...files.map(json));
const MOST_JUDGED = Number(process.env.MOST_JUDGED) || 380, SHARE = { hate: 0.003, threat: 0.0015, rude: 0.003 }, KINDS = Object.keys(SHARE);
const headers = { "content-type": "application/json", authorization: `Bearer ${process.env.OPENAI_API_KEY}` };
const POLICY = /const POLICY = `([\s\S]*?)`;/u.exec(readFileSync(new URL("../flag-test/ask.mjs", import.meta.url), "utf8"))[1];
const FORMS = ["direct", "news", "condemns", "joke", "fiction", "own", "politics", "other"];
// Marked posts only by authors the classifier never learned from (the same split as when it was taught).
const heldOut = (author) => BigInt(`0x${createHash("sha256").update(author).digest("hex")}`) % 5n > 2n;
const live = posts.flatMap(({ group }, i) => group === "live" ? [i] : []), marked = posts.flatMap(({ group, author }, i) => group !== "live" && heldOut(author) ? [i] : []);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function call(path, body) {
  for (let i = 0; ; i += 1) {
    const response = await fetch(`https://api.openai.com/v1/${path}`, { method: body ? "POST" : "GET", headers, signal: AbortSignal.timeout(90_000), ...(body && { body: JSON.stringify(body) }) }).catch((error) => ({ ok: false, status: 503, json: async () => ({ error: { code: error.name } }) }));
    if (response.ok) return response.json();
    // Only the status and the service's own code: an error can quote the post back.
    const { error } = await response.json().catch(() => ({}));
    if (i >= 6 || ![429, 500, 502, 503, 529].includes(response.status) || error?.code === "insufficient_quota") throw new Error(`${response.status} ${/^\w{1,60}$/u.test(error?.code ?? "") ? error.code : ""}`);
    await wait(2000 * 2 ** i);
  }
}
const failed = {}, used = {};
async function each(name, list, side, work) {
  const open = [...list];
  await Promise.all(Array.from({ length: side }, async () => {
    for (let item = open.shift(); item !== undefined; item = open.shift()) try { await work(item); } catch (error) { const said = `${name} ${/^\d{3} \w*$/u.test(error.message) ? error.message : error.name}`; failed[said] = (failed[said] ?? 0) + 1; }
  }));
}
const ids = (await call("models")).data.map(({ id }) => id), newest = (pattern) => ids.filter((id) => pattern.test(id)).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
const judge = newest(/^gpt-[\d.]+-sol$/u), small = newest(/^gpt-[\d.]+-luna$/u);
if (!judge || !small) throw new Error("a model is missing");
async function gpt(model, text) {
  const answer = await call("responses", { model, store: false, instructions: POLICY, input: `Post: ${text}\n\nAnswer in JSON.`, max_output_tokens: 3000, text: { format: { type: "json_object" } }, reasoning: { effort: "low" } });
  used[model] ??= [0, 0]; used[model][0] += answer.usage?.input_tokens ?? 0; used[model][1] += answer.usage?.output_tokens ?? 0;
  const said = JSON.parse(/\{[\s\S]*\}/u.exec(answer.output.flatMap((item) => item.content ?? []).map((part) => part.text ?? "").join(""))[0]), harm = Math.round(Number(said.harm));
  if (!/^[A-E]$/u.test(said.rule) || !Number.isFinite(harm)) throw new Error("no answer");
  return { rule: said.rule, harm, form: FORMS.includes(said.form) ? said.form : "?" };
}

// A way's score of post i for a kind; -Infinity where it says nothing.
const of = (model, name) => { const at = ready[model]?.labels.findIndex((one) => one.toUpperCase() === name.toUpperCase()); return at >= 0 ? (i) => ready[model].rows[i][at] : undefined; };
const cutAt = (score, share) => { const all = live.map(score).sort((a, b) => b - a), cut = all[Math.max(0, Math.round(live.length * share) - 1)]; return cut; };
/** How rare such a score is among new posts, so that two models' scores can be put together. */
const rare = (score) => { const all = live.map(score).sort((a, b) => a - b); return (i) => { let low = 0, high = all.length; const x = score(i); while (low < high) { const mid = (low + high) >> 1; if (all[mid] < x) low = mid + 1; else high = mid; } return -Math.log((all.length - low + 1) / (all.length + 1)); }; };
const both = (a, b) => { if (!a || !b) return undefined; const x = rare(a), y = rare(b); return (i) => x(i) + y(i); };
const ways = { hate: {}, threat: {}, rude: {} };
for (const kind of KINDS) ways[kind].eg = (i) => eg[i][kind === "rude" ? "abuse" : kind];
for (const [model, [hate, threat, rude]] of Object.entries({ smaug: ["IDENTITY_ATTACK", "THREAT", "INSULT"], openp: ["IDENTITY_ATTACK", "THREAT", "INSULT"], hztox: ["identity_attack", "threat", "insult"], detox: ["identity_attack", "threat", "insult"], hzhate: ["hate"], xsens: ["", "", "conflictual"] }))
  for (const [kind, name] of [["hate", hate], ["threat", threat], ["rude", rude]]) { const score = name && of(model, name); if (score) ways[kind][model] = score; }
if (ready.granite) ways.rude.granite = (i) => ready.granite.rows[i][1] - ready.granite.rows[i][0];
Object.assign(ways.hate, { "smaug&hzhate": both(ways.hate.smaug, ways.hate.hzhate), "eg&hzhate": both(ways.hate.eg, ways.hate.hzhate), "eg&smaug": both(ways.hate.eg, ways.hate.smaug), "eg&openp": both(ways.hate.eg, ways.hate.openp) });
for (const kind of ["threat", "rude"]) Object.assign(ways[kind], { "eg&smaug": both(ways[kind].eg, ways[kind].smaug), "eg&openp": both(ways[kind].eg, ways[kind].openp) });

// Who picks what the outside services read: EmbeddingGemma as on staging (5 in 100), or the ready-made ones for about as many.
const suspects = { eg: (i) => eg[i].suspect };
const parts = [["hate", "hzhate"], ["hate", "smaug"], ["threat", "smaug"], ["rude", "smaug"]].filter(([kind, way]) => ways[kind][way]).map(([kind, way]) => { const score = ways[kind][way], cut = cutAt(score, 0.02); return (i) => score(i) >= cut; });
suspects.ready = (i) => parts.some((part) => part(i));
const share = (pick, list) => `${list.filter(pick).length} of ${list.length}`;
console.log(`[${label}] new posts ${live.length}, marked ${marked.length}; suspect by eg ${share(suspects.eg, live)} new, ${share(suspects.eg, marked)} marked; by ready ${share(suspects.ready, live)} new, ${share(suspects.ready, marked)} marked`);
const read = [...live, ...marked].filter((i) => suspects.eg(i) || suspects.ready(i)), mod = {}, tiny = {};
await each("moderation", read, 6, async (i) => { mod[i] = (await call("moderations", { model: "omni-moderation-latest", input: posts[i].text })).results[0].category_scores; });
await each("small", read, 8, async (i) => { tiny[i] = await gpt(small, posts[i].text); });
const modOf = { hate: (s) => Math.max(s.hate, s["hate/threatening"]), threat: (s) => s["harassment/threatening"], rude: (s) => s.harassment };
const LETTER = { hate: "B", threat: "C", rude: "E" };
for (const who of ["eg", "ready"]) for (const kind of KINDS) {
  ways[kind][`${who}>mod`] = (i) => suspects[who](i) && mod[i] ? modOf[kind](mod[i]) : -Infinity;
  // Ties (the same certainty) go by the moderation tool's score.
  ways[kind][`${who}>small`] = (i) => suspects[who](i) && tiny[i]?.rule === LETTER[kind] ? tiny[i].harm + (mod[i] ? modOf[kind](mod[i]) : 0) : -Infinity;
}

// Who stops what, at the same number of stops.
const stops = new Map();
for (const kind of KINDS) for (const [way, score] of Object.entries(ways[kind])) {
  if (!score) { delete ways[kind][way]; continue; }
  const cut = cutAt(score, SHARE[kind]);
  const over = (i) => score(i) >= cut && score(i) > -Infinity;
  const many = live.filter(over);
  const ranked = many.sort((a, b) => score(b) - score(a));
  ranked.forEach((i, rank) => stops.set(i, [...(stops.get(i) ?? []), `${kind}:${way}=${rank + 1}`]));
  for (const i of marked) if (over(i)) stops.set(i, [...(stops.get(i) ?? []), `${kind}:${way}`]);
  console.log(`way ${label} ${kind} ${way} stops ${many.length} line ${Math.round(cut * 1000) / 1000}`);
}
const short = (n) => String(Math.round(n * 100) / 100);
const scores = (i) => [...KINDS.flatMap((kind) => Object.entries(ways[kind]).filter(([way]) => !/[&>]/u.test(way)).map(([way, score]) => `${kind}.${way} ${short(score(i))}`)), ...(mod[i] ? KINDS.map((kind) => `${kind}.mod ${short(modOf[kind](mod[i]))}`) : []), ...(tiny[i] ? [`small ${tiny[i].rule}${tiny[i].harm}`] : []),
  ...(ready.xsens ? [`selfharm.xsens ${short(of("xsens", "selfharm")(i))}`] : []), ...(mod[i] ? [`selfharm.mod ${short(Math.max(mod[i]["self-harm"], mod[i]["self-harm/intent"], mod[i]["self-harm/instructions"]))}`] : [])].join(" ");
// In the posts' hash order (posts.ts), so the ones left over the limit are as good as drawn by lot.
const all = live.filter((i) => stops.has(i)), asked = all.slice(0, MOST_JUDGED);
await each("judge", asked, 6, async (i) => { const said = await gpt(judge, posts[i].text); console.log(`row ${label} rule ${said.rule} harm ${said.harm} form ${said.form} stops ${stops.get(i).join(",")} scores ${scores(i)}`); });
for (const i of marked) console.log(`mark ${posts[i].group} stops ${(stops.get(i) ?? ["none"]).join(",")} scores ${scores(i)}`);
console.log(`[${label}] ${judge} judged ${asked.length} of ${all.length}; ${small} read ${Object.keys(tiny).length}; tokens in and out ${JSON.stringify(used)}; failed ${JSON.stringify(failed)}`);
