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
const { Speech } = await import("../src/speech.ts");
const { cuesFrom, toWebVtt } = await import("../src/cues.ts");
const say = (t) => t.words.reduce((all, w) => all + (all && !w.joined ? " " : "") + w.text, "");
const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1e6; };
const line = (o) => console.log("RESULT " + JSON.stringify(o));
const iso = (code) => (code.startsWith("cmn") ? "zh" : code.slice(0, 2));

const model = mode === "parakeet" ? "parakeet-tdt-0.6b-v3" : "whisper-large-v3-turbo";
const speech = new Speech(M, THREADS);
for (const code of langs) {
  const list = clips(code), lang = iso(code), refs = list.flatMap((c) => words(c.ref, code));
  const seconds = list.reduce((n, c) => n + c.samples.length / 16000, 0);
  for (const whole of [true, false]) {
    const c0 = cpu(), t0 = performance.now();
    const got = list.map((c) => say(speech.transcribe(c.samples, lang, undefined, { model, whole })));
    const wrong = list.reduce((n, c, i) => n + distance(words(c.ref, code), words(got[i], code)), 0);
    line({ mode, code, whole, error: +(100 * wrong / refs.length).toFixed(1), audio: +seconds.toFixed(0), wallPerAudio: +((performance.now() - t0) / 1000 / seconds).toFixed(3), cpuPerAudio: +((cpu() - c0) / seconds).toFixed(3), peakMB: Math.round(process.resourceUsage().maxRSS / 1024), sample: `${list[0].ref.slice(0, 80)} => ${got[0].slice(0, 80)}` });
  }
  const gap = new Float32Array(16000), all = Float32Array.from(list.flatMap((c) => [...c.samples, ...gap]));
  const power = Math.sqrt(all.reduce((n, x) => n + x * x, 0) / all.length);
  const pink = pcm(["-f", "lavfi", "-i", `anoisesrc=color=pink:duration=${Math.ceil(all.length / 16000)}:seed=7:sample_rate=16000`]);
  const loud = Math.sqrt(pink.reduce((n, x) => n + x * x, 0) / pink.length), gain = power / loud / 3.16;
  for (const [kind, samples] of [["long", all], ["long+noise", all.map((x, i) => x + (pink[i] ?? 0) * gain)]]) for (const whole of [true, false]) {
    const t = speech.transcribe(samples, lang, undefined, { model, whole });
    line({ mode, code, kind, whole, error: +(100 * distance(refs, words(say(t), code)) / refs.length).toFixed(1) });
    if (kind === "long" && whole === (mode === "parakeet") && /en|es|ja/.test(code)) console.log("VTT " + toWebVtt(cuesFrom(t.words)).slice(0, 700).replace(/\n/g, " | "));
  }
}
for (const [kind, src] of [["silence", "anullsrc=r=16000:cl=mono:d=20"], ["noise", "anoisesrc=color=pink:duration=20:amplitude=0.2"], ["tones", "aevalsrc='0.2*sin(2*PI*(220+110*floor(mod(t,4)))*t)':d=20:s=16000"]]) {
  line({ mode, kind, heard: say(speech.transcribe(pcm(["-f", "lavfi", "-i", src]), "en", undefined, { model })) });
}
