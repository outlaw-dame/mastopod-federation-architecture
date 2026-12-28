/** Runs in the browser: EmbeddingGemma 2 and the harm classifier on each text, with nothing sent but the scores and times, to this machine's own server. */
const ask = new URLSearchParams(location.search), engine = ask.get("engine"), device = ask.get("device"), name = ask.get("name");
const say = (path, body) => fetch(path, { method: "POST", body: JSON.stringify(body) }).catch(() => {});
const step = (text) => { document.body.textContent = text; return say(`/say?name=${name}`, text); };
addEventListener("securitypolicyviolation", (e) => step(`blocked by Paper's rules for pages: ${e.violatedDirective} ${String(e.blockedURI).slice(0, 80)}`));
addEventListener("error", (e) => step(`error: ${String(e.message).slice(0, 300)}`));
const get = (path) => fetch(path).then((r) => r.json());

async function transformers() {
  const T = await import("@huggingface/transformers");
  T.env.allowRemoteModels = false; T.env.localModelPath = "/models/"; T.env.useWasmCache = false; T.env.useBrowserCache = false;
  Object.assign(T.env.backends.onnx.wasm, { numThreads: 1, wasmPaths: { mjs: "/ort/ort-wasm-simd-threaded.asyncify.mjs", wasm: "/ort/ort-wasm-simd-threaded.asyncify.wasm" } });
  const id = device === "wasm" ? "onnx-wasm" : "onnx";
  const config = await T.AutoConfig.from_pretrained(id); config.vision_config = config.audio_config = null;
  const model = await T.AutoModel.from_pretrained(id, { config, dtype: "q4", device });
  const tokenizer = await T.AutoTokenizer.from_pretrained(id);
  return async (text) => {
    const out = (await model(await tokenizer([text], { truncation: true, max_length: 512 }))).sentence_embedding;
    return out.data ?? out.getData();
  };
}
async function litert() {
  const L = await import("@litert-lm/core");
  await L.loadLiteRtLm("/litert/");
  const made = await L.EmbeddingEngine.create({ model: "/models/text.litertlm", backend: device === "wasm" ? L.Backend.CPU : L.Backend.GPU, modelCache: false, minInputLength: 128, maxInputLength: 512, numThreads: 1 });
  return async (text) => (await made.computeEmbedding(text, { normalize: true, inputOverflowStrategy: 1 })).embedding;
}

try {
  const [texts, { questions, dims }] = await Promise.all([get("/texts.json"), get("/harm.json")]);
  const rows = Object.values(questions).map(({ weights, scale }) => { const b = Uint8Array.from(atob(weights), (c) => c.charCodeAt(0)), v = new DataView(b.buffer); return Float64Array.from({ length: dims + 1 }, (_, i) => v.getInt16(i * 2, true) * scale); });
  await step(`starts, WebGPU ${"gpu" in navigator && !!(await navigator.gpu.requestAdapter().catch(() => null))}, ${navigator.userAgent.match(/(Chrome|Version)\/[\d.]+/)?.[0]}`);
  const began = performance.now(), embed = await (engine === "litert" ? litert() : transformers());
  const prompt = (text) => `task: classification | query: ${text}`;
  await embed(prompt("We planted tomatoes and basil on the balcony this weekend"));
  const load = performance.now() - began, scores = {}, times = [], from = performance.now();
  await step(`ready in ${(load / 1000).toFixed(1)} s`);
  for (const [i, text] of texts) {
    if (performance.now() - from > Number(ask.get("minutes")) * 60_000) break;
    const at = performance.now(), vector = await embed(prompt(text)); times.push(performance.now() - at);
    const length = Math.hypot(...vector); scores[i] = rows.map((w) => w.reduce((sum, x, k) => sum + x * (k < dims ? vector[k] / length : 1), 0));
  }
  await say(`/result?name=${name}`, { load, times, scores });
  document.body.textContent = "done";
} catch (error) { await say(`/result?name=${name}`, { failed: String(error?.stack ?? error).slice(0, 700) }); }
