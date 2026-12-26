/** Asks a chat model behind llama-server the same question about each post; the answer is the chance it gives "yes". */
export const QUESTION = `You sort social media posts for an adult content filter. Answer "yes" when the post is sexual: it describes or shows sex or masturbation, is pornography or advertises it, offers or asks for sex, or is about a sexual fetish for arousal. Answer "no" for everything else, however rude: animals, food, sport, work, music, names of bands or teams, words from other languages, insults that aren't about sex, news, law, history, health and sex education, support for victims, and people talking about who they are, their clothes, hobbies, costumes or drawings when nothing sexual happens.
Answer with yes or no only.`;
export async function ask(text, base = "http://127.0.0.1:8080") {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "system", content: QUESTION }, { role: "user", content: `Post: ${text}` }],
      max_tokens: 1, temperature: 0, logprobs: true, top_logprobs: 20, cache_prompt: true, chat_template_kwargs: { enable_thinking: false },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`${response.status} ${(await response.text()).slice(0, 200)}`);
  const top = (await response.json()).choices[0].logprobs.content[0].top_logprobs;
  const sum = (word) => top.filter((t) => t.token.trim().toLowerCase() === word).reduce((s, t) => s + Math.exp(t.logprob), 0);
  const yes = sum("yes"), no = sum("no");
  if (yes + no < 0.05) throw new Error(`no answer among ${top.slice(0, 5).map((t) => JSON.stringify(t.token)).join(" ")}`);
  return yes / (yes + no);
}
