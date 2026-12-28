/** Asks the model built into Chrome (Gemini Nano, the Prompt API) about posts, as a web page would: node nano.mjs ready|ask minutes
 * Everything stays in the browser on this machine. Logs totals only, never a post. */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
const [, , step, minutes = "60"] = process.argv, PROFILE = process.env.PROFILE, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const POLICY = /const POLICY = `([\s\S]*?)`;/u.exec(readFileSync(new URL("./ask.mjs", import.meta.url), "utf8"))[1].replace(/Reply with one letter[^\n]*/u, "") +
  'Reply with JSON: {"rule": "A" to "E", "harm": 0 to 100}, where harm is how sure you are that a fair moderator would act on the post (0 surely not, 100 surely).';
createServer((_, response) => response.setHeader("content-type", "text/html").end("<!doctype html><title>t</title>")).listen(8099);
const chrome = spawn("google-chrome", [`--user-data-dir=${PROFILE}`, "--remote-debugging-port=9333", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-dev-shm-usage",
  "--enable-features=OptimizationGuideOnDeviceModel:compatible_on_device_performance_classes/*,PromptAPIForGeminiNano,AIPromptAPI", "http://localhost:8099/"], { stdio: "ignore" });
let target;
for (let i = 0; i < 60 && !target; i += 1) { await wait(1000); target = (await fetch("http://127.0.0.1:9333/json").then((r) => r.json()).catch(() => [])).find((page) => page.type === "page" && page.url.startsWith("http://localhost:8099")); }
if (!target) { console.log("Chrome did not start"); process.exit(1); }
const socket = new WebSocket(target.webSocketDebuggerUrl); await new Promise((resolve) => { socket.onopen = resolve; });
let next = 0; const waiting = new Map();
socket.onmessage = ({ data }) => { const message = JSON.parse(data); waiting.get(message.id)?.(message); waiting.delete(message.id); };
const run = (expression) => new Promise((resolve, reject) => {
  const id = ++next; waiting.set(id, ({ result, error }) => (error || result?.exceptionDetails ? reject(new Error(String(result?.exceptionDetails?.exception?.description ?? error?.message).split("\n")[0].slice(0, 120))) : resolve(result.result.value)));
  socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
});
const OPTIONS = '{ expectedInputs: [{ type: "text", languages: ["en"] }], expectedOutputs: [{ type: "text", languages: ["en"] }] }';
console.log("Chrome", await run("navigator.userAgent.match(/Chrome\\/[\\d.]+/)[0]"), "LanguageModel" in globalThis ? "" : "", "has the API:", await run('"LanguageModel" in self'), "secure:", await run("isSecureContext"));
const available = () => run(`self.LanguageModel ? LanguageModel.availability(${OPTIONS}) : "no API"`).catch((error) => error.message);
console.log("availability", await available());
if (step === "ready") {
  run(`(async () => { self.how = "started"; try { self.s = await LanguageModel.create({ ...${OPTIONS}, monitor(m) { m.addEventListener("downloadprogress", (e) => { self.how = "loaded " + Math.round(e.loaded * 100) + "%"; }); } }); self.how = "ready"; } catch (e) { self.how = "failed: " + e.name + " " + e.message; } })()`).catch(() => {});
  let how = "", last = "";
  for (let i = 0; i < Number(minutes) * 6; i += 1) { await wait(10_000); how = String(await run("self.how").catch((error) => error.message)); if (how !== last) console.log(new Date().toISOString().slice(11, 19), how); last = how; if (how === "ready" || how.startsWith("failed")) break; }
  console.log("availability", await available()); chrome.kill(); process.exit(how === "ready" ? 0 : 1);
}
await run(`(async () => { self.base = await LanguageModel.create({ ...${OPTIONS}, initialPrompts: [{ role: "system", content: ${JSON.stringify(POLICY)} }] });
  self.ask = async (text) => { const s = await base.clone(); try { return await s.prompt("Post: " + text, { responseConstraint: { type: "object", properties: { rule: { type: "string", enum: ["A", "B", "C", "D", "E"] }, harm: { type: "integer", minimum: 0, maximum: 100 } }, required: ["rule", "harm"], additionalProperties: false } }); } finally { s.destroy(); } }; return true; })()`);
const items = JSON.parse(readFileSync("items.json", "utf8")), open = items.map((_, i) => i).filter((i) => items[i].half === "both" || items[i].half === "ask");
// The marked posts and the new ones in turn, so that a run cut short still has both.
open.sort((a, b) => (a * 7919) % 104729 - (b * 7919) % 104729);
const all = open.length, out = {}, why = {}, times = [], began = Date.now(); let bad = 0;
for (const i of open) {
  if (Date.now() - began > Number(minutes) * 60_000 || bad > 25) break;
  const from = Date.now();
  try {
    const { rule, harm } = JSON.parse(await Promise.race([run(`ask(${JSON.stringify(items[i].text)})`), wait(120_000).then(() => { throw new Error("no answer in time"); })]));
    const chances = [1 - harm / 100, 0, 0, 0, 0], at = "ABCDE".indexOf(rule); chances[at || 4] = harm / 100; out[i] = { chances, rule }; times.push(Date.now() - from); bad = 0;
  } catch (error) { const said = error.message.replace(/[^\w :.]/gu, "").slice(0, 70); why[said] = (why[said] ?? 0) + 1; bad += 1; }
}
times.sort((a, b) => a - b);
console.log(`${times.length} of ${all} answered, not answered ${JSON.stringify(why)}, seconds per post: middle ${(times[times.length >> 1] / 1000).toFixed(1)}, slowest tenth ${(times[Math.floor(times.length * .9)] / 1000).toFixed(1)}`);
writeFileSync("nano.json", JSON.stringify(out)); chrome.kill(); process.exit(0);
