/** A larger open model's answer to three questions about each post: node label.mjs posts.json out.json minutes [every]. Logs totals only. */
import { readFileSync, writeFileSync } from "node:fs";
const QUESTIONS = {
  subject: ["What is the post mainly about?", ["News or politics", "Sports", "Film, television, anime or celebrities", "Music", "Games", "Technology", "Science, climate or health research", "Books, art, photography, crafts or history", "Food, travel, fashion, fitness, family or daily life", "Animals or nature", "Money, work, business, cars or transport", "Social networks themselves", "None of these, or it can't be told"]],
  kind: ["What kind of post is it?", ["News or information: it reports or explains something", "Opinion: it argues, criticises or comments", "Joke: it is meant to be funny", "Promotion: it sells, advertises or asks to buy, follow, stream or donate", "Personal: the writer tells about their own life, work, feelings or what they made", "Something else, such as a greeting or a question"]],
  tone: ["What is its tone?", ["Angry, hostile or outraged", "Sad, worried or afraid", "Light: happy, playful, warm or excited", "Calm or neutral"]],
};
const [, , from, to, minutes, every = "1"] = process.argv;
const posts = JSON.parse(readFileSync(from, "utf8")), end = Date.now() + Number(minutes) * 60_000;
const answers = posts.map(() => ({})); let failed = 0, asked = 0;
// One question for a slice of the posts at a time, so that stopping early leaves whole posts.
const order = posts.map((_, i) => i).filter((i) => i % Number(every) === 0), SLICE = 50;
outer: for (let at = 0; at < order.length; at += SLICE) for (const [name, [question, choices]] of Object.entries(QUESTIONS)) {
  const letters = choices.map((_, i) => String.fromCharCode(65 + i));
  const system = `You sort social media posts, in any language. ${question}\n${choices.map((choice, i) => `${letters[i]}. ${choice}`).join("\n")}\nAnswer with one letter only.`;
  for (const i of order.slice(at, at + SLICE)) {
    if (Date.now() > end) break outer;
    asked += 1;
    try {
      const response = await fetch("http://127.0.0.1:8080/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(120_000),
        body: JSON.stringify({ messages: [{ role: "system", content: system }, { role: "user", content: `Post: ${posts[i].text.slice(0, 600)}` }], max_tokens: 1, temperature: 0, logprobs: true, top_logprobs: 20, cache_prompt: true, chat_template_kwargs: { enable_thinking: false } }) });
      const top = (await response.json()).choices[0].logprobs.content[0].top_logprobs;
      const chance = letters.map((letter) => top.filter((t) => t.token.trim() === letter).reduce((sum, t) => sum + Math.exp(t.logprob), 0));
      const sum = chance.reduce((a, b) => a + b, 0);
      if (sum < 0.05) throw new Error("no letter");
      answers[i][name] = chance.map((c) => Math.round((c / sum) * 1e4) / 1e4);
    } catch { failed += 1; }
  }
}
console.log("RESULT", to, JSON.stringify({ asked, failed, whole: answers.filter((a) => Object.keys(a).length === 3).length }));
if (failed * 5 > asked) throw new Error("the model mostly did not answer");
writeFileSync(to, JSON.stringify(answers));
