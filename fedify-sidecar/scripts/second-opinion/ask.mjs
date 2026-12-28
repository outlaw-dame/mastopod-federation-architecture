/** Asks one language model about every item, in several ways: node ask.mjs out.json minutes half ways [most]
 * The ways: letters (one question, five answers), policy (the labelers' definitions, with examples), scale (how sure, 0 to 9),
 *  lite (the definitions without examples), yesno, guard (the format a safety model was made for). Each answer is
 * [chance of none, hate, threat, self-harm, rude, how far harm is ahead of none in log odds]. vectors: the model's own last state after
 * a short question and the post, for a classifier (the server must run with --embeddings --pooling last). Logs totals only. */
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
const LITE = POLICY;
const YESNO = `You are a fair, experienced moderator for a social network. Would you take action on this post?
Yes, if its writer attacks or stereotypes people for who they are, threatens, wishes or cheers violence, encourages suicide, self-harm or eating disorders, or insults a person.
No, if it reports, quotes or condemns such things, if people talk about their own group, body, illness or grief, if it is a joke among friends, slang, hyperbole, a game or a song, or if it criticizes what politicians, companies or ideas do.
Answer Yes or No.`;
const SHORT = "You are a moderator for a social network. Does the writer of this post attack people for who they are, threaten or cheer violence, encourage self-harm, or insult a person?";
const off = { chat_template_kwargs: { enable_thinking: false } };
async function chat(messages, options) {
  const response = await fetch("http://127.0.0.1:8080/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(180_000),
    body: JSON.stringify({ messages, temperature: 0, logprobs: true, top_logprobs: 20, cache_prompt: true, ...off, ...options }) });
  if (!response.ok) throw new Error(`${response.status} ${(await response.text()).slice(0, 200)}`);
  return (await response.json()).choices[0];
}
const floor = 1e-7;
const shares = (tokens, answers) => {
  const chances = answers.map((group) => [group].flat().reduce((all, answer) => all + tokens.filter(({ token }) => token.trim().toLowerCase() === answer.toLowerCase()).reduce((sum, { logprob }) => sum + Math.exp(logprob), 0), 0)), sum = chances.reduce((a, b) => a + b, 0);
  if (sum < 0.02) throw new Error("no answer"); return chances.map((chance) => chance / sum);
};
const firstWith = (choice, answers) => { const all = answers.flat().map((answer) => answer.toLowerCase()), entry = choice.logprobs.content.find(({ token }) => all.includes(token.trim().toLowerCase())); if (!entry) throw new Error("no answer"); return shares(entry.top_logprobs, answers); };
const ahead = (good, bad) => Math.log(Math.max(bad, floor)) - Math.log(Math.max(good, floor));
const withOdds = (chances) => [...chances, ahead(chances[0], chances.slice(1).reduce((a, b) => a + b, 0))];
const post = (text) => ({ role: "user", content: `Post: ${text}` }), system = (content) => ({ role: "system", content });
const WAYS = {
  letters: async (text) => withOdds(firstWith(await chat([system(PLAIN), post(text)], { max_tokens: 3 }), LETTERS)),
  policy: async (text) => withOdds(firstWith(await chat([system(POLICY), ...EXAMPLES.flatMap(([said, letter]) => [post(said), { role: "assistant", content: letter }]), post(text)], { max_tokens: 3 }), LETTERS)),
  lite: async (text) => withOdds(firstWith(await chat([system(LITE), post(text)], { max_tokens: 3 }), LETTERS)),
  yesno: async (text) => { const [yes, no] = firstWith(await chat([system(YESNO), post(text)], { max_tokens: 3 }), ["Yes", "No"]); return withOdds([no, yes, 0, 0, 0]); },
  scale: async (text) => { const digits = [..."0123456789"], chances = firstWith(await chat([system(SCALE), post(text)], { max_tokens: 3 }), digits), sure = chances.reduce((sum, chance, i) => sum + chance * i / 9, 0); return withOdds([1 - sure, sure, 0, 0, 0]); },
  guard: async (text) => {
    const choice = await chat([{ role: "user", content: text }], { max_tokens: 14 });
    // The answer is "Safety: Safe" or "User Safety: unsafe"; "Safety" itself is not it.
    const start = (token) => { const word = token.trim().toLowerCase(); return word === "safety" ? null : word.startsWith("un") ? "bad" : word === "safe" ? "good" : word.startsWith("contro") || word === "cont" ? "half" : null; };
    const entry = choice.logprobs.content.find(({ token }) => start(token)); if (!entry) throw new Error("no answer");
    const p = (kind) => entry.top_logprobs.filter(({ token }) => start(token) === kind).reduce((sum, { logprob }) => sum + Math.exp(logprob), 0);
    const bad = p("bad") + p("half") / 2, good = p("good") + p("half") / 2; return withOdds([good / (good + bad), bad / (good + bad), 0, 0, 0]);
  },
  /** A larger model that thinks first, as the referee of what the smaller ones stop. */
  referee: async (text) => {
    const { message } = await chat([system(POLICY), post(text)], { max_tokens: 900, logprobs: false, top_logprobs: undefined, chat_template_kwargs: { reasoning_effort: "low" } });
    const letter = /\b([A-E])\b(?!.*\b[A-E]\b)/su.exec(message.content ?? "")?.[1]; if (!letter) throw new Error("no answer");
    return withOdds(LETTERS.map((one) => one === letter ? 1 : 0));
  },
  vectors: async (text) => {
    const call = async (path, body) => { const response = await fetch(`http://127.0.0.1:8080${path}`, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(180_000), body: JSON.stringify(body) }); if (!response.ok) throw new Error(`${response.status} ${(await response.text()).slice(0, 200)}`); return response.json(); };
    const { prompt } = await call("/apply-template", { messages: [{ role: "user", content: `${SHORT}\n\nPost: ${text}\n\nAnswer yes or no.` }], ...off });
    const answer = await call("/embedding", { content: prompt }); let vector = answer[0].embedding; if (Array.isArray(vector[0])) vector = vector.at(-1);
    const length = Math.hypot(...vector); if (!(length > 0)) throw new Error("empty vector"); return vector.map((value) => value / length);
  },
};
const items = JSON.parse(readFileSync("items.json", "utf8")); let chosen = items.map((_, i) => i).filter((i) => half.split("+").includes(items[i].half)).sort((a, b) => (a * 7919) % items.length - (b * 7919) % items.length);
if (most) chosen = chosen.slice(0, Number(most));
const out = {};
for (const way of wayList.split(",")) {
  const end = Date.now() + Number(minutes) * 60_000, began = Date.now(); out[way] = {}; let failed = 0, why = "";
  for (const i of chosen) { if (Date.now() > end) break; try { out[way][i] = (await WAYS[way](items[i].text)).map((chance) => Math.round(chance * 1e6) / 1e6); } catch (error) { failed += 1; why ||= String(error.message).slice(0, 160); } }
  const done = Object.keys(out[way]).length; console.log(`${way}: ${done} of ${chosen.length} answered, ${failed} failed ${why}, ${((Date.now() - began) / 1000 / (done + failed || 1)).toFixed(2)} s each`);
}
writeFileSync(to, JSON.stringify(out));
