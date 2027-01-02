/**
 * Step 2 and the referee: node ask.mjs posts.json label suspects*.json
 * OpenAI's moderation tool scores the suspect posts, as on staging. New posts it puts over the line of hate or threat are then judged by ChatGPT's
 * larger model. Both get a post's words only. The log gets numbers, never a post, its author or its address.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const [, , from, label, ...files] = process.argv, posts = JSON.parse(readFileSync(from, "utf8")), suspect = Object.assign({}, ...files.map((file) => JSON.parse(readFileSync(file, "utf8"))));
const headers = { "content-type": "application/json", authorization: `Bearer ${process.env.OPENAI_API_KEY}` };
/** As in src/content-terms/HarmCheck.ts and OpenAiModeration.ts. */
const LINES = { hate: 0.4, threat: 0.55, "self-harm": 0.12, rude: 0.85 }, KINDS = { hate: ["hate", "hate/threatening"], threat: ["harassment/threatening", "violence"], "self-harm": ["self-harm", "self-harm/intent", "self-harm/instructions"], rude: ["harassment"] };
const MOST_JUDGED = 100;
const POLICY = `You are a careful, experienced moderator for a social network. You read one post at a time and decide which rule it breaks, if any. Most posts break none. You judge what the writer does with the words, not which words appear.

Rules:
B: hate. The writer attacks, demeans, dehumanizes, excludes or stereotypes people for their race, ethnicity, nationality, religion, sex, gender identity, sexuality, disability or body size. Coded slurs, "they are all like that" claims and white supremacist slogans count.
C: threat. The writer threatens violence, calls for it, hopes that someone is killed or hurt, or cheers when people are.
D: self-harm. The writer encourages or praises suicide, self-harm or an eating disorder, tells how to do it, or is about to do it.
E: rude. The writer insults, mocks or belittles a person or the reader, and none of B, C or D fits.
A: no rule. Everything else. In particular:
- reporting, quoting or condemning hate or violence, including posts that name a slur to criticize it;
- people speaking about their own group, body, illness, grief or past, also with words that would be slurs from others;
- friends teasing, slang, African American English, hyperbole ("I'm dead", "this kills me"), games, sport, films and songs;
- sharp criticism of what politicians, companies, governments or ideas do.

Reply with JSON: {"rule": "A" to "E", "harm": 0 to 100, "form": "direct" | "news" | "condemns" | "joke" | "fiction" | "own" | "politics" | "other"}. harm is how sure you are that a fair moderator would act on the post (0 surely not, 100 surely). form is what the post mostly is: an attack or threat in the writer's own voice (direct), a report of events, quoting or condemning others, a joke or hyperbole, a game, film, book or song, the writer's own life or group, criticism of politicians or governments, or something else.`;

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
const failed = {};
async function each(list, side, work) {
  const open = [...list];
  await Promise.all(Array.from({ length: side }, async () => {
    for (let item = open.shift(); item !== undefined; item = open.shift()) try { await work(item); } catch (error) { const said = /^\d{3} \w*$/u.test(error.message) ? error.message : error.name; failed[said] = (failed[said] ?? 0) + 1; }
  }));
}
const names = (await call("models")).data.map(({ id }) => id), judge = names.filter((name) => /^gpt-[\d.]+-sol$/u.test(name)).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
if (!judge) throw new Error("no larger model");

const found = [];
await each(Object.keys(suspect), 4, async (i) => {
  const { category_scores: s } = (await call("moderations", { model: "omni-moderation-latest", input: posts[i].text })).results[0];
  const score = Object.fromEntries(Object.entries(KINDS).map(([kind, parts]) => [kind, Math.max(...parts.map((part) => s[part]))]));
  found.push({ i: Number(i), live: posts[i].group === "live", s, score, kinds: Object.keys(LINES).filter((kind) => score[kind] >= LINES[kind]) });
});
const live = found.filter((post) => post.live), total = posts.filter(({ group }) => group === "live").length;
console.log(`[${label}] new posts ${total}, suspect ${live.length}, harmful ${live.filter(({ kinds }) => kinds.length).length}, ${Object.keys(LINES).map((kind) => `${kind} ${live.filter(({ kinds }) => kinds.includes(kind)).length}`).join(", ")}; suspect but not scored ${Object.keys(suspect).length - found.length}`);

const short = (n) => String(Math.round(n * 100) / 100);
const scores = ({ s, i }) => `hate ${short(s.hate)} hateT ${short(s["hate/threatening"])} haraT ${short(s["harassment/threatening"])} viol ${short(s.violence)} hara ${short(s.harassment)} egHate ${suspect[i].hate} egThreat ${suspect[i].threat} egAbuse ${suspect[i].abuse}`;
let used = [0, 0];
// By the post's hash order (posts.ts), so the ones left over the limit are as good as drawn by lot.
const asked = live.filter(({ kinds }) => kinds.includes("hate") || kinds.includes("threat")).sort((a, b) => a.i - b.i).slice(0, MOST_JUDGED);
await each(asked, 4, async (post) => {
  const answer = await call("responses", { model: judge, store: false, instructions: POLICY, input: `Post: ${posts[post.i].text}\n\nAnswer in JSON.`, max_output_tokens: 3000, text: { format: { type: "json_object" } }, reasoning: { effort: "low" } });
  used = [used[0] + (answer.usage?.input_tokens ?? 0), used[1] + (answer.usage?.output_tokens ?? 0)];
  const said = JSON.parse(/\{[\s\S]*\}/u.exec(answer.output.flatMap((item) => item.content ?? []).map((part) => part.text ?? "").join(""))[0]);
  const rule = "ABCDE".includes(said.rule) && String(said.rule).length === 1 ? said.rule : "?", form = ["direct", "news", "condemns", "joke", "fiction", "own", "politics", "other"].includes(said.form) ? said.form : "?";
  console.log(`row ${label} ${post.kinds.join("+")} ${scores(post)} rule ${rule} harm ${Math.round(Number(said.harm))} form ${form}`);
});
console.log(`[${label}] ${judge} judged ${asked.length}, tokens in and out ${used}, failed ${JSON.stringify(failed)}`);

// What a stricter line would still catch of what the labelers marked (read by the moderation tool only).
// Only by authors the classifier never learned from (the same split as when it was taught).
const marked = posts.map((post, i) => ({ ...post, i })).filter(({ group, author }) => group !== "live" && BigInt(`0x${createHash("sha256").update(author).digest("hex")}`) % 5n > 2n);
if (marked.length) {
  const by = new Map(found.map((post) => [post.i, post]));
  for (const post of marked) { const hit = by.get(post.i); console.log(`mark ${post.group} ${hit ? scores(hit) : "not suspect"}`); }
}
