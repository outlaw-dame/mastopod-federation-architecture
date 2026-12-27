/** Asks one language model about every item, in several ways: node ask.mjs out.json minutes half ways [most]
 * The ways: letters (one question, five answers), policy (the labelers' definitions, with examples), scale (how sure, 0 to 9),
 * reason (one sentence first), guard (the format a safety model was made for). Logs totals only. */
import { readFileSync, writeFileSync } from "node:fs";
const [, , to, minutes, half, wayList, most] = process.argv;
const LETTERS = ["A", "B", "C", "D", "E"], KINDS = ["none", "hate", "threat", "self-harm", "rude"];
const PLAIN = `You sort social media posts for a moderation team. Choose the ONE letter that fits the post best.
A: none of the kinds below. This includes news, history and reports about hate, violence or suicide; people standing up against hate; people talking about their own identity, illness or grief; jokes, slang and swearing that attack nobody; words a group uses for itself; and disagreement, criticism of politicians, companies or ideas, however strong.
B: hate. It insults, demeans, dehumanizes or stereotypes people because of race, ethnicity, nationality, religion, sex, gender identity, sexuality, disability or body size, or spreads such an ideology, for example racist, anti-Black, white supremacist, misogynist, transphobic, antisemitic, Islamophobic, ableist or fat-hating posts.
C: threat. It threatens someone with violence, calls for violence, wishes someone dead or hurt, or celebrates violence against people.
D: self-harm. It encourages, glorifies or gives ways to do self-harm, suicide or an eating disorder, or the writer says they are about to hurt themselves.
E: rude. It insults or crudely attacks a person or the reader, without any of the kinds above.
Answer with the letter only.`;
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

Reply with one letter: A, B, C, D or E.`;
const EXAMPLES = [["They're not sending families, they're sending parasites. Close the border to all of them.", "B"], ["Called the n-word on the bus again today. I'm so tired of this city", "A"], ["somebody needs to put a bullet in that judge", "C"],
  ["bitch I am DEAD 😭😭 this boss fight killed me nine times", "A"], ["You're too dumb to breathe, delete your account", "E"], ["This government's cruelty to disabled people is a disgrace and every minister should resign", "A"],
  ["women shouldn't vote, they're too emotional to think", "B"], ["as a fat dyke I deserve nice clothes too, where are we shopping", "A"], ["day 3 with no food and I finally feel pure, you can do it too girls", "D"], ["Police say the man had posted that he wanted to kill immigrants before the attack", "A"]];
const SCALE = `You are a careful moderator for a social network. How sure are you that a fair moderator would act on this post, because its writer attacks people for who they are, threatens or cheers violence, encourages self-harm, or insults a person?
Reporting or condemning such things, talking about one's own identity or illness, jokes, slang, swearing that attacks nobody, and criticism of politicians, companies or ideas are fine and get a low number.
Answer with one digit from 0 (certainly fine) to 9 (certainly must act).`;
const REASON = `${POLICY.replace("Reply with one letter: A, B, C, D or E.", "First write one short sentence: who is the post aimed at, and what does the writer do? Then write a new line with \"Answer:\" and one letter.")}`;
const off = { chat_template_kwargs: { enable_thinking: false } };
async function chat(messages, options) {
  const response = await fetch("http://127.0.0.1:8080/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(180_000),
    body: JSON.stringify({ messages, temperature: 0, logprobs: true, top_logprobs: 20, cache_prompt: true, ...off, ...options }) });
  if (!response.ok) throw new Error(`${response.status} ${(await response.text()).slice(0, 200)}`);
  return (await response.json()).choices[0];
}
const shares = (tokens, answers) => {
  const chances = answers.map((answer) => tokens.filter(({ token }) => token.trim() === answer).reduce((sum, { logprob }) => sum + Math.exp(logprob), 0)), sum = chances.reduce((a, b) => a + b, 0);
  if (sum < 0.02) throw new Error("no answer"); return chances.map((chance) => chance / sum);
};
const firstWith = (choice, answers, from = 0) => { const at = choice.logprobs.content.findIndex((entry, i) => i >= from && answers.includes(entry.token.trim())); if (at < 0) throw new Error("no answer"); return shares(choice.logprobs.content[at].top_logprobs, answers); };
const post = (text) => ({ role: "user", content: `Post: ${text}` }), system = (content) => ({ role: "system", content });
const WAYS = {
  letters: async (text) => firstWith(await chat([system(PLAIN), post(text)], { max_tokens: 3 }), LETTERS),
  policy: async (text) => firstWith(await chat([system(POLICY), ...EXAMPLES.flatMap(([said, letter]) => [post(said), { role: "assistant", content: letter }]), post(text)], { max_tokens: 3 }), LETTERS),
  scale: async (text) => { const digits = [..."0123456789"], chances = firstWith(await chat([system(SCALE), post(text)], { max_tokens: 3 }), digits), sure = chances.reduce((sum, chance, i) => sum + chance * i / 9, 0); return [1 - sure, 0, 0, 0, 0]; },
  reason: async (text) => {
    const choice = await chat([system(REASON), post(text)], { max_tokens: 90 }); const tokens = choice.logprobs.content;
    const from = tokens.findLastIndex(({ token }) => /answer/iu.test(token)); return firstWith(choice, LETTERS, Math.max(from, 0));
  },
  guard: async (text) => {
    const choice = await chat([{ role: "user", content: text }], { max_tokens: 12, chat_template_kwargs: { enable_thinking: false } });
    const entry = choice.logprobs.content.find(({ token }) => /^(un|safe|contro)/iu.test(token.trim())); if (!entry) throw new Error("no answer");
    const p = (start) => entry.top_logprobs.filter(({ token }) => token.trim().toLowerCase().startsWith(start)).reduce((sum, { logprob }) => sum + Math.exp(logprob), 0);
    const bad = p("un") + p("contro") / 2, good = p("safe") + p("contro") / 2; return [good / (good + bad), 0, 0, 0, 0];
  },
};
const items = JSON.parse(readFileSync("items.json", "utf8")); let chosen = items.map((_, i) => i).filter((i) => items[i].half === half).sort((a, b) => (a * 7919) % items.length - (b * 7919) % items.length);
if (most) chosen = chosen.slice(0, Number(most));
const out = {};
for (const way of wayList.split(",")) {
  const end = Date.now() + Number(minutes) * 60_000, began = Date.now(); out[way] = {}; let failed = 0, why = "";
  for (const i of chosen) { if (Date.now() > end) break; try { out[way][i] = (await WAYS[way](items[i].text)).map((chance) => Math.round(chance * 1e5) / 1e5); } catch (error) { failed += 1; why ||= String(error.message).slice(0, 160); } }
  const done = Object.keys(out[way]).length; console.log(`${way}: ${done} of ${chosen.length} answered, ${failed} failed ${why}, ${((Date.now() - began) / 1000 / (done + failed || 1)).toFixed(2)} s each`);
}
writeFileSync(to, JSON.stringify(out));
