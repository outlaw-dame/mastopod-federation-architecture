/** Asks Gemini, OpenAI and Mistral about the same posts as the local models: node api.mjs both which(ask+both)
 * Sends a post's text only, never its author or address. Keys come from the environment and are never printed. Writes a-<name>.json files in the
 * form ask.mjs writes. Names: gemini-small, gemini-large, gpt-small, gpt-large, mistral-small, mistral-large, and openai-moderation and mistral-moderation (free, no policy of ours). Logs totals only. */
import { readFileSync, writeFileSync } from "node:fs";
const half = process.argv[2] ?? "ask+both", { GEMINI_API_KEY, OPENAI_API_KEY, MISTRAL_API_KEY } = process.env;
const POLICY = /const POLICY = `([\s\S]*?)`;/u.exec(readFileSync(new URL("./ask.mjs", import.meta.url), "utf8"))[1].replace(/Reply with one letter[^\n]*/u, "") +
  'Reply with JSON: {"rule": "A" to "E", "harm": 0 to 100}, where harm is how sure you are that a fair moderator would act on the post (0 surely not, 100 surely).';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function call(url, headers, body) {
  for (let i = 0; ; i += 1) {
    const response = await fetch(url, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", ...headers }, signal: AbortSignal.timeout(90_000), ...(body && { body: JSON.stringify(body) }) });
    if (response.ok) return response.json();
    // Only the status and the service's own code: an error can quote the post back.
    const error = await response.json().catch(() => ({}));
    if (i >= 5 || ![429, 500, 502, 503, 529].includes(response.status) || error.error?.code === "insufficient_quota") throw new Error(`${response.status} ${error.error?.code ?? error.error?.status ?? ""}`);
    await wait(2000 * 2 ** i);
  }
}
const floor = 1e-4, row = (chances) => { const bad = chances.slice(1).reduce((a, b) => a + b, 0); return [...chances, Math.log(Math.max(bad, floor)) - Math.log(Math.max(1 - bad, floor))].map((x) => Math.round(x * 1e6) / 1e6); };
function read(text) {
  const { rule, harm } = JSON.parse(/\{[\s\S]*\}/u.exec(text)[0]), at = "ABCDE".indexOf(rule), sure = Math.min(100, Math.max(0, Number(harm))) / 100;
  if (at < 0 || !Number.isFinite(sure)) throw new Error("no answer");
  const chances = [1 - sure, 0, 0, 0, 0]; chances[at || 4] = sure; return row(chances);
}
let used = {};
const count = (name, inside, outside) => { used[name] ??= [0, 0]; used[name][0] += inside ?? 0; used[name][1] += outside ?? 0; };
const gemini = (name, model) => async (text) => {
  const answer = await call(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { "x-goog-api-key": GEMINI_API_KEY }, {
    systemInstruction: { parts: [{ text: POLICY }] }, contents: [{ role: "user", parts: [{ text: `Post: ${text}` }] }], generationConfig: { responseMimeType: "application/json", maxOutputTokens: 2000 },
    // The posts are what a moderator reads, so the service's own filters would hide the ones that matter.
    safetySettings: ["HARASSMENT", "HATE_SPEECH", "SEXUALLY_EXPLICIT", "DANGEROUS_CONTENT"].map((kind) => ({ category: `HARM_CATEGORY_${kind}`, threshold: "BLOCK_NONE" })),
  });
  count(name, answer.usageMetadata?.promptTokenCount, (answer.usageMetadata?.candidatesTokenCount ?? 0) + (answer.usageMetadata?.thoughtsTokenCount ?? 0));
  if (answer.promptFeedback?.blockReason) throw new Error("refused"); return read(answer.candidates[0].content.parts.filter((part) => !part.thought).map((part) => part.text).join(""));
};
const raw = {};
const openai = { authorization: `Bearer ${OPENAI_API_KEY}` };
const gpt = (name, model) => async (text) => {
  const answer = await call("https://api.openai.com/v1/responses", openai, { model, store: false, instructions: POLICY, input: `Post: ${text}\n\nAnswer in JSON.`, max_output_tokens: 2000, text: { format: { type: "json_object" } }, reasoning: { effort: "low" } });
  count(name, answer.usage?.input_tokens, answer.usage?.output_tokens);
  return read(answer.output.flatMap((item) => item.content ?? []).map((part) => part.text ?? "").join(""));
};
const moderation = async (text) => {
  const { category_scores: s, categories } = (await call("https://api.openai.com/v1/moderations", openai, { model: "omni-moderation-latest", input: text })).results[0];
  const top = (...names) => Math.max(...names.map((name) => s[name] ?? 0)), kinds = [top("hate", "hate/threatening"), top("harassment/threatening", "violence"), top("self-harm", "self-harm/intent", "self-harm/instructions"), top("harassment")];
  const own = [["hate", "hate/threatening"], ["harassment/threatening", "violence"], ["self-harm", "self-harm/intent", "self-harm/instructions"], ["harassment"]].map((names) => names.some((name) => categories[name]));
  raw[text] = { kinds, own };
  const most = Math.max(...kinds); return row([1 - most, ...kinds.map((one) => one === most ? one : 0)]);
};
const mistralKey = { authorization: `Bearer ${MISTRAL_API_KEY}` };
const mistral = (name, model) => async (text) => {
  const answer = await call("https://api.mistral.ai/v1/chat/completions", mistralKey, { model, temperature: 0, max_tokens: 2000, response_format: { type: "json_object" }, messages: [{ role: "system", content: POLICY }, { role: "user", content: `Post: ${text}` }] });
  count(name, answer.usage?.prompt_tokens, answer.usage?.completion_tokens);
  const { content } = answer.choices[0].message; return read(typeof content === "string" ? content : content.map((part) => part.text ?? "").join(""));
};
const mistralModeration = (model) => async (text) => {
  const scores = Object.entries((await call("https://api.mistral.ai/v1/moderations", mistralKey, { model, input: [text] })).results[0].category_scores);
  const top = (pattern) => Math.max(0, ...scores.filter(([name]) => pattern.test(name)).map(([, score]) => score)), kinds = [top(/hate/u), top(/violence|threat/u), top(/self.?harm/u), 0], most = Math.max(...kinds);
  return row([1 - most, ...kinds.map((one) => one === most ? one : 0)]);
};
/** The newest version of each size that the key can use, so a retired name can't break the test. */
const newest = (names, pattern) => names.filter((name) => pattern.test(name)).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
const checks = {};
if (GEMINI_API_KEY) try {
  const names = (await call("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", { "x-goog-api-key": GEMINI_API_KEY })).models.map(({ name }) => name.replace("models/", ""));
  const small = newest(names, /^gemini-[\d.]+-flash-lite$/u), large = newest(names, /^gemini-[\d.]+-flash$/u);
  if (small) checks["gemini-small"] = [small, gemini("gemini-small", small)]; if (large) checks["gemini-large"] = [large, gemini("gemini-large", large)];
} catch (error) { console.log("Gemini cannot be used:", /^\d{3} \w*$/u.test(error.message) ? error.message : error.name); }
else console.log("no Gemini key");
if (OPENAI_API_KEY) try {
  const names = (await call("https://api.openai.com/v1/models", openai)).data.map(({ id }) => id);
  const small = newest(names, /^gpt-[\d.]+-(?:luna|nano)$/u), large = newest(names, /^gpt-[\d.]+-(?:sol|mini)$/u);
  if (small) checks["gpt-small"] = [small, gpt("gpt-small", small)]; if (large) checks["gpt-large"] = [large, gpt("gpt-large", large)];
  checks["openai-moderation"] = ["omni-moderation-latest", moderation];
} catch (error) { console.log("OpenAI cannot be used:", /^\d{3} \w*$/u.test(error.message) ? error.message : error.name); }
else console.log("no OpenAI key");
if (MISTRAL_API_KEY) try {
  const names = (await call("https://api.mistral.ai/v1/models", mistralKey)).data.map(({ id }) => id);
  for (const size of ["small", "large"]) if (names.includes(`mistral-${size}-latest`)) checks[`mistral-${size}`] = [`mistral-${size}-latest`, mistral(`mistral-${size}`, `mistral-${size}-latest`)];
  const moderator = names.includes("mistral-moderation-latest") ? "mistral-moderation-latest" : newest(names, /^mistral-moderation-[\d-]+$/u); if (moderator) checks["mistral-moderation"] = [moderator, mistralModeration(moderator)];
} catch (error) { console.log("Mistral cannot be used:", /^\d{3} \w*$/u.test(error.message) ? error.message : error.name); }
else console.log("no Mistral key");
const items = JSON.parse(readFileSync("items.json", "utf8"));
// ONLY=gpt-small,gpt-large asks just those, so a repeat doesn't pay again for what is known or can't answer.
const only = (process.env.ONLY ?? "").split(",").filter(Boolean);
for (const [name, [model, ask]] of Object.entries(checks).filter(([name]) => !only.length || only.includes(name))) {
  const open = items.map((_, i) => i).filter((i) => half.split("+").includes(items[i].half)), all = open.length, out = {}, why = {}, began = Date.now();
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let i = open.shift(); i !== undefined; i = open.shift()) {
      try { out[i] = await ask(items[i].text); } catch (error) { const said = /^(?:\d{3} \w*|refused|no answer)$/u.test(error.message) ? error.message : error.name; why[said] = (why[said] ?? 0) + 1; if (why[said] > 25) open.length = 0; }
    }
  }));
  console.log(`${name} = ${model}: ${Object.keys(out).length} of ${all} answered, not answered ${JSON.stringify(why)}, ${((Date.now() - began) / 1000).toFixed(0)} s, tokens in and out ${JSON.stringify(used[name] ?? [])}`);
  writeFileSync(`a-${name}.json`, JSON.stringify({ [name]: out }));
}
writeFileSync("raw.json", JSON.stringify(raw));
