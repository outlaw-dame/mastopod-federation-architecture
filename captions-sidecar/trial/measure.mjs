// Trial only: measures speech models on FLEURS clips (Google, CC BY 4.0). Not shipped.
import { createRequire } from "node:module";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
const sherpa = createRequire(import.meta.url)("sherpa-onnx-node");
const [mode, langsArg] = process.argv.slice(2);
const langs = langsArg.split(",");
const M = "models", THREADS = Number(process.env.THREADS || 2), N = Number(process.env.CLIPS || 12);
const CJK = /^(ja|zh|cmn|ko)/;

const words = (text, lang) => {
  const t = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s]/gu, lang.startsWith("en") || lang.startsWith("fr") || lang.startsWith("it") ? " " : "").replace(/\s+/g, " ").trim();
  return CJK.test(lang) ? [...t.replace(/ /g, "")] : t.split(" ").filter(Boolean);
};
function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
function pcm(args) {
  const r = spawnSync("ffmpeg", ["-v", "error", ...args, "-ac", "1", "-ar", "16000", "-f", "f32le", "-"], { maxBuffer: 1 << 30 });
  if (r.status) throw Error(String(r.stderr));
  return new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + r.stdout.length));
}
function clips(code) {
  const dir = `clips/${code}`, text = new Map();
  for (const line of readFileSync(`${dir}/dev.tsv`, "utf8").split("\n")) { const f = line.split("\t"); if (f[1]) text.set(f[1], f[2]); }
  return readdirSync(`${dir}/wav`).filter((f) => text.has(f)).sort().slice(0, N).map((f) => ({ file: `${dir}/wav/${f}`, ref: text.get(f), samples: pcm(["-i", `${dir}/wav/${f}`]) }));
}
const recognizer = {
  parakeet: () => new sherpa.OfflineRecognizer({ modelConfig: { transducer: { encoder: `${M}/parakeet/encoder.int8.onnx`, decoder: `${M}/parakeet/decoder.int8.onnx`, joiner: `${M}/parakeet/joiner.int8.onnx` }, tokens: `${M}/parakeet/tokens.txt`, modelType: "nemo_transducer", numThreads: THREADS, provider: "cpu" } }),
  turbo: (language) => new sherpa.OfflineRecognizer({ modelConfig: { whisper: { encoder: `${M}/turbo/turbo-encoder.int8.onnx`, decoder: `${M}/turbo/turbo-decoder.int8.onnx`, language, task: "transcribe", tailPaddings: -1 }, tokens: `${M}/turbo/turbo-tokens.txt`, numThreads: THREADS, provider: "cpu" } }),
};
const vad = () => new sherpa.Vad({ sileroVad: { model: `${M}/silero_vad.onnx`, threshold: 0.5, minSilenceDuration: 0.3, minSpeechDuration: 0.25, windowSize: 512, maxSpeechDuration: 18 }, sampleRate: 16000, numThreads: 1, provider: "cpu" }, 60);
function split(samples) {
  const v = vad(), out = [];
  const drain = () => { while (!v.isEmpty()) { const s = v.front(false); out.push({ start: s.start / 16000, samples: Float32Array.from(s.samples) }); v.pop(); } };
  for (let i = 0; i + 512 <= samples.length; i += 512) { v.acceptWaveform(samples.subarray(i, i + 512)); drain(); }
  v.flush(); drain();
  return out;
}
function read(rec, samples) {
  const s = rec.createStream(); s.acceptWaveform({ sampleRate: 16000, samples }); rec.decode(s); return rec.getResult(s);
}
const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1e6; };
const line = (o) => console.log("RESULT " + JSON.stringify(o));
const iso = (code) => (code.startsWith("cmn") ? "zh" : code.slice(0, 2));

if (mode === "lid") {
  for (const size of ["tiny", "base"]) {
    const id = new sherpa.SpokenLanguageIdentification({ whisper: { encoder: `${M}/${size}/${size}-encoder.int8.onnx`, decoder: `${M}/${size}/${size}-decoder.int8.onnx` }, numThreads: THREADS, provider: "cpu" });
    for (const code of langs) {
      const list = clips(code), c0 = cpu(), got = list.map((c) => { const s = id.createStream(); s.acceptWaveform({ sampleRate: 16000, samples: c.samples }); return id.compute(s); });
      line({ mode, size, code, right: got.filter((g) => g === iso(code)).length, of: got.length, wrong: got.filter((g) => g !== iso(code)), cpuPerClip: +((cpu() - c0) / got.length).toFixed(2) });
    }
  }
} else {
  let rec = mode === "parakeet" ? recognizer.parakeet() : null;
  for (const code of langs) {
    if (mode === "turbo") rec = recognizer.turbo(iso(code));
    const list = clips(code);
    let wrong = 0, total = 0, seconds = 0; const c0 = cpu(), t0 = performance.now(); let sample = "";
    for (const c of list) {
      const text = split(c.samples).map((p) => read(rec, p.samples).text.trim()).join(" ");
      const ref = words(c.ref, code), hyp = words(text, code);
      wrong += distance(ref, hyp); total += ref.length; seconds += c.samples.length / 16000; sample ||= `${c.ref.slice(0, 90)} => ${text.slice(0, 90)}`;
    }
    const used = cpu() - c0;
    line({ mode, code, error: +(100 * wrong / total).toFixed(1), audio: +seconds.toFixed(0), wallPerAudio: +((performance.now() - t0) / 1000 / seconds).toFixed(3), cpuPerAudio: +(used / seconds).toFixed(3), peakMB: Math.round(process.resourceUsage().maxRSS / 1024), sample });
    if (code !== "en_us" && code !== "es_419") continue;
    // One long file with pauses, then the same with pink noise 10 dB under the speech.
    const gap = new Float32Array(16000), all = Float32Array.from(list.flatMap((c) => [...c.samples, ...gap]));
    const power = Math.sqrt(all.reduce((n, x) => n + x * x, 0) / all.length);
    const pink = pcm(["-f", "lavfi", "-i", `anoisesrc=color=pink:duration=${Math.ceil(all.length / 16000)}:seed=7:sample_rate=16000`]);
    const loud = Math.sqrt(pink.reduce((n, x) => n + x * x, 0) / pink.length), gain = power / loud / 3.16;
    for (const [kind, samples] of [["long", all], ["long+noise", all.map((x, i) => x + (pink[i] ?? 0) * gain)]]) {
      const parts = split(samples), res = parts.map((p) => read(rec, p.samples));
      const ref = list.flatMap((c) => words(c.ref, code)), hyp = words(res.map((r) => r.text).join(" "), code);
      line({ mode, code, kind, error: +(100 * distance(ref, hyp) / ref.length).toFixed(1), parts: parts.length, peakMB: Math.round(process.resourceUsage().maxRSS / 1024), firstTokens: (res[0].tokens ?? []).slice(0, 8), firstTimes: (res[0].timestamps ?? []).slice(0, 8) });
    }
  }
  if (mode === "turbo") rec = recognizer.turbo("");
  for (const [kind, src] of [["silence", "anullsrc=r=16000:cl=mono:d=20"], ["noise", "anoisesrc=color=pink:duration=20:amplitude=0.2"], ["tones", "aevalsrc='0.2*sin(2*PI*(220+110*floor(mod(t,4)))*t)':d=20:s=16000"]]) {
    const samples = pcm(["-f", "lavfi", "-i", src]), parts = split(samples);
    line({ mode, kind, parts: parts.length, afterPause: parts.map((p) => read(rec, p.samples).text), withoutSplitting: read(rec, samples).text.slice(0, 120) });
  }
}
