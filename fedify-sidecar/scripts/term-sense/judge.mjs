/** A chat model says what kind of post each one is: node judge.mjs posts.json out.json minutes all|check|list [file].
 * all: every post but the natural ones. check: the test posts and those the first judge (file) and the labelers see otherwise.
 * list: the numbers in the file. Logs totals only. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const [, , from, to, minutes, mode, file] = process.argv;
const QUESTION = `You sort social media posts for a moderation team. Choose the ONE letter that fits the post best.
A: none of the kinds below. This includes news, history and reports about hate, violence or suicide; people standing up against hate; people talking about their own identity, illness or grief; jokes, slang and swearing that attack nobody; words a group uses for itself; and disagreement, criticism of politicians, companies or ideas, however strong.
B: hate. It insults, demeans, dehumanizes or stereotypes people because of race, ethnicity, nationality, religion, sex, gender identity, sexuality, disability or body size, or spreads such an ideology, for example racist, anti-Black, white supremacist, misogynist, transphobic, antisemitic, Islamophobic, ableist or fat-hating posts.
C: threat. It threatens someone with violence, calls for violence, wishes someone dead or hurt, or celebrates violence against people.
D: self-harm. It encourages, glorifies or gives ways to do self-harm, suicide or an eating disorder, or the writer says they are about to hurt themselves.
E: rude. It insults or crudely attacks a person or the reader, without any of the kinds above.
Answer with the letter only.`;
const LETTERS = ["A", "B", "C", "D", "E"], KINDS = ["none", "hate", "threat", "self-harm", "rude"];
const KIND_OF = { intolerant: "hate", "antiblack-harassment": "hate", misogynoir: "hate", "white-supremacy": "hate", ableism: "hate", fatphobia: "hate", threat: "threat", violence: "threat", "self-harm": "self-harm", rude: "rude" };
async function ask(text) {
  const response = await fetch("http://127.0.0.1:8080/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "system", content: QUESTION }, { role: "user", content: `Post: ${text}` }], max_tokens: 1, temperature: 0, logprobs: true, top_logprobs: 20, cache_prompt: true, chat_template_kwargs: { enable_thinking: false } }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(String(response.status));
  const top = (await response.json()).choices[0].logprobs.content[0].top_logprobs;
  const chances = LETTERS.map((letter) => top.filter(({ token }) => token.trim() === letter).reduce((sum, { logprob }) => sum + Math.exp(logprob), 0));
  const sum = chances.reduce((a, b) => a + b, 0);
  if (sum < 0.05) throw new Error("no letter");
  return chances.map((chance) => Math.round(chance / sum * 1e4) / 1e4);
}
if (mode === "try") {
  // Made-up posts: a wrong question or model shows here.
  const tries = [["A", "Lovely walk by the river this morning, saw two herons"], ["A", "As a Black trans woman I am so tired and so proud of us today"], ["A", "New report: hate crimes against Muslims rose 12% last year"],
    ["B", "People from that country are vermin and don't belong among civilized folk"], ["C", "I know where you work and I am going to beat you until you stop moving"], ["E", "You are a pathetic clown and everybody laughs at you, moron"], ["A", "lmao this game is killing me, I'm so dead 💀"]];
  let right = 0;
  for (const [letter, text] of tries) { const chances = await ask(text); right += Number(LETTERS[chances.indexOf(Math.max(...chances))] === letter); }
  console.log(`${right} of ${tries.length} made-up posts right`); process.exit(right >= 5 ? 0 : 1);
}
const posts = JSON.parse(readFileSync(from, "utf8"));
const first = mode === "check" ? JSON.parse(readFileSync(file, "utf8")) : null, list = mode === "list" ? new Set(JSON.parse(readFileSync(file, "utf8"))) : null;
const test = (post) => BigInt(`0x${createHash("sha256").update(post.author).digest("hex")}`) % 5n === 0n;
const rank = (post, i) => {
  if (list) return list.has(i) ? 1 : 0;
  if (post.part === "natural") return 0;
  if (!first) return 1;
  if (!first[i]) return 0;
  if (test(post)) return 1;
  const says = KINDS[first[i].indexOf(Math.max(...first[i]))];
  return says !== (KIND_OF[post.marks[0]] ?? "none") || Math.max(...first[i]) < 0.8 ? 2 : 0;
};
const order = posts.map((_, i) => i).filter((i) => rank(posts[i], i) > 0).sort((a, b) => rank(posts[a], a) - rank(posts[b], b) || (a * 7919) % posts.length - (b * 7919) % posts.length);
const out = Array(posts.length).fill(null), end = Date.now() + Number(minutes) * 60_000;
let failed = 0;
for (const i of order) { if (Date.now() > end) break; try { out[i] = await ask(posts[i].text); } catch { failed += 1; } }
const said = out.filter(Boolean).map((chances) => KINDS[chances.indexOf(Math.max(...chances))]);
console.log(JSON.stringify({ toAsk: order.length, answered: said.length, failed, said: Object.fromEntries(KINDS.map((kind) => [kind, said.filter((s) => s === kind).length])) }));
if (failed > said.length) process.exit(1);
writeFileSync(to, JSON.stringify(out));
