/**
 * Speech to timed words, with two open models run on the CPU by sherpa-onnx (Apache 2.0):
 *
 *  - Parakeet TDT 0.6B v3 (NVIDIA, CC BY 4.0) for the languages it reads best; it times every word itself.
 *  - Whisper large-v3-turbo (OpenAI, MIT) for every other language. It gives no times here, so its words are shared out
 *    over the speech in each part by their length.
 *
 * Both read a clip in parts of 10 to 20 seconds, since they need what is around a word to hear it right. Whisper makes
 * words up on silence and music, so it gets only the parts in which a voice detector finds speech. Parakeet doesn't, and
 * gets them all: the detector misses speech under noise.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Word } from './cues.ts';

const RATE = 16_000;
const FRAME = 512;
/** Kept around the speech in a part: the detector notices it late and lets go early, when someone starts softly. */
const PAD_SECONDS = 1;
const MAX_STRETCH_SECONDS = 18;
/** A clip is cut at its quietest moment between these. */
const CUT_FROM_SECONDS = 10;
const CUT_BY_SECONDS = 20;
/** Enough speech to tell its language by. */
const LANGUAGE_SECONDS = 28;

/** The languages Parakeet reads better than, or about as well as, Whisper: see README.md for the measurements. */
export const PARAKEET_LANGUAGES: ReadonlySet<string> = new Set([
  'bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de', 'el', 'hu', 'it', 'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'sk', 'sl', 'es', 'sv', 'ru', 'uk',
]);
/** What Whisper knows, as it spells them. */
export const WHISPER_LANGUAGES: ReadonlySet<string> = new Set(
  ('en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn '
    + 'bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su').split(' '),
);
const OTHER_NAMES: Record<string, string> = { nb: 'no', iw: 'he', in: 'id', fil: 'tl', jv: 'jw', cmn: 'zh', yue: 'zh' };
/** Written without spaces between words. */
const UNSPACED = new Set(['zh', 'ja', 'th', 'lo', 'my', 'km', 'bo']);

export type Model = 'parakeet-tdt-0.6b-v3' | 'whisper-large-v3-turbo';
export interface Transcript {
  language: string | null;
  model: Model | null;
  words: Word[];
}
export interface Stretch {
  start: number;
  end: number;
}

/** "pt-BR" as "pt"; null for a language neither model knows. */
export function knownLanguage(tag: string | null | undefined): string | null {
  const base = tag?.trim().toLowerCase().split(/[-_]/)[0] ?? '';
  const name = OTHER_NAMES[base] ?? base;
  return WHISPER_LANGUAGES.has(name) ? name : null;
}

export const modelFor = (language: string): Model => (PARAKEET_LANGUAGES.has(language) ? 'parakeet-tdt-0.6b-v3' : 'whisper-large-v3-turbo');

/** The whole clip in parts of 10 to 20 seconds, each cut at its quietest moment, so that no word is lost or halved. */
export function atQuietMoments(samples: Float32Array): Stretch[] {
  const step = RATE / 20;
  const loudness = Array.from({ length: Math.ceil(samples.length / step) }, (_, index) => {
    let sum = 0;
    for (const sample of samples.subarray(index * step, (index + 1) * step)) sum += sample * sample;
    return sum;
  });
  const around = (index: number) => [-2, -1, 0, 1, 2].reduce((sum, near) => sum + (loudness[index + near] ?? 0), 0);
  // In steps of a twentieth of a second.
  const parts: Stretch[] = [];
  let from = 0;
  while (loudness.length - from > CUT_BY_SECONDS * 20) {
    let best = from + CUT_FROM_SECONDS * 20;
    for (let index = best; index < from + CUT_BY_SECONDS * 20; index += 1) if (around(index) < around(best)) best = index;
    parts.push({ start: from / 20, end: best / 20 });
    from = best;
  }
  return [...parts, { start: from / 20, end: samples.length / RATE }];
}

/**
 * The parts in which something is said, without the silence before and after it: Whisper makes words up for silence.
 * Each comes with the stretches of speech in it, which the words are timed by.
 */
export function partsWithSpeech(parts: readonly Stretch[], speech: readonly Stretch[]): Array<Stretch & { said: Stretch[] }> {
  return parts.flatMap((part) => {
    const said = speech
      .map((entry) => ({ start: Math.max(entry.start, part.start), end: Math.min(entry.end, part.end) }))
      .filter((entry) => entry.end > entry.start);
    if (said.length === 0) return [];
    return [{ start: Math.max(part.start, said[0]!.start - PAD_SECONDS), end: Math.min(part.end, said[said.length - 1]!.end + PAD_SECONDS), said }];
  });
}

/** Parakeet's word pieces, each with its time, as words. A piece that begins a word begins with a space. */
export function wordsFromPieces(pieces: readonly string[], times: readonly number[], lengths: readonly number[], offset: number): Word[] {
  const words: Word[] = [];
  for (const [index, piece] of pieces.entries()) {
    const start = offset + (times[index] ?? 0);
    const end = start + (lengths[index] || 0.08);
    const text = piece.replace(/^[\s▁]+/u, '');
    const last = words[words.length - 1];
    if (last && text.length === piece.length) {
      last.text += text;
      // Punctuation comes late, and is not said.
      if (/[\p{L}\p{N}]/u.test(text)) last.end = end;
    } else if (text !== '') {
      words.push({ text, start, end });
    }
  }
  return words;
}

/** A text without times, shared out over the stretches it was said in: none of it falls in the silence between them. */
export function wordsOverSpeech(text: string, said: readonly Stretch[], language: string): Word[] {
  const joined = UNSPACED.has(language);
  const units = joined ? [...new Intl.Segmenter(language, { granularity: 'word' }).segment(text.trim())].map((entry) => entry.segment) : text.trim().split(/\s+/);
  const kept: string[] = [];
  for (const unit of units.filter((entry) => entry.trim() !== '')) {
    // A full stop stays with its word.
    if (joined && kept.length > 0 && !/[\p{L}\p{N}]/u.test(unit)) kept[kept.length - 1] += unit;
    else kept.push(unit);
  }
  const total = kept.reduce((sum, unit) => sum + unit.length + 1, 0);
  const spoken = said.reduce((sum, { start, end }) => sum + end - start, 0);
  /** When `share` of the speaking is over; at a pause, before it for a word's end and after it for a word's start. */
  const timeAt = (share: number, starts: boolean): number => {
    let left = share * spoken;
    for (const [index, { start, end }] of said.entries()) {
      const length = end - start;
      if (index === said.length - 1 || (starts ? left < length - 1e-6 : left <= length + 1e-6)) return Math.min(start + left, end);
      left -= length;
    }
    return 0;
  };
  let at = 0;
  return kept.map((unit) => {
    const start = timeAt(at / total, true);
    at += unit.length + 1;
    return { text: unit, start, end: Math.max(start, timeAt(at / total, false)), ...(joined ? { joined } : {}) };
  });
}

interface Stream { acceptWaveform(wave: { sampleRate: number; samples: Float32Array }): void }
interface Recognizer {
  createStream(): Stream;
  decode(stream: Stream): void;
  getResult(stream: Stream): { text: string; tokens?: string[]; timestamps?: number[]; durations?: number[] };
}
interface LanguageReader { createStream(): Stream; compute(stream: Stream): string }
interface VoiceDetector {
  acceptWaveform(samples: Float32Array): void;
  isEmpty(): boolean;
  front(external?: boolean): { start: number; samples: Float32Array };
  pop(): void;
  flush(): void;
}
interface Sherpa {
  OfflineRecognizer: new (config: object) => Recognizer;
  SpokenLanguageIdentification: new (config: object) => LanguageReader;
  Vad: new (config: object, bufferSeconds: number) => VoiceDetector;
}

/** Loads each model when it is first needed. Meant for a process of its own, whose end gives the memory back. */
export class Speech {
  private readonly sherpa = createRequire(import.meta.url)('sherpa-onnx-node') as Sherpa;
  private parakeet: Recognizer | null = null;
  private whisper: { language: string; recognizer: Recognizer } | null = null;
  private languages: LanguageReader | null = null;
  private readonly models: string;
  private readonly threads: number;

  constructor(models: string, threads: number) {
    this.models = models;
    this.threads = threads;
  }

  private file(...parts: string[]): string {
    return path.join(this.models, ...parts);
  }

  findSpeech(samples: Float32Array): Stretch[] {
    const detector = new this.sherpa.Vad({
      sileroVad: { model: this.file('silero_vad.onnx'), threshold: 0.3, minSilenceDuration: 0.35, minSpeechDuration: 0.2, windowSize: FRAME, maxSpeechDuration: MAX_STRETCH_SECONDS },
      sampleRate: RATE, numThreads: 1, provider: 'cpu',
    }, 60);
    const found: Stretch[] = [];
    const take = () => {
      while (!detector.isEmpty()) {
        const { start, samples: said } = detector.front(false);
        found.push({ start: start / RATE, end: (start + said.length) / RATE });
        detector.pop();
      }
    };
    for (let at = 0; at + FRAME <= samples.length; at += FRAME) {
      detector.acceptWaveform(samples.subarray(at, at + FRAME));
      take();
    }
    detector.flush();
    take();
    return found;
  }

  tellLanguage(samples: Float32Array, speech: readonly Stretch[]): string | null {
    this.languages ??= new this.sherpa.SpokenLanguageIdentification({
      whisper: { encoder: this.file('language', 'encoder.int8.onnx'), decoder: this.file('language', 'decoder.int8.onnx') },
      numThreads: this.threads, provider: 'cpu',
    });
    const said: number[] = [];
    for (const entry of speech) {
      for (const sample of cut(samples, entry)) said.push(sample);
      if (said.length >= LANGUAGE_SECONDS * RATE) break;
    }
    const stream = this.languages.createStream();
    stream.acceptWaveform({ sampleRate: RATE, samples: Float32Array.from(said.slice(0, LANGUAGE_SECONDS * RATE)) });
    return knownLanguage(this.languages.compute(stream));
  }

  private recognizer(model: Model, language: string): Recognizer {
    const common = { numThreads: this.threads, provider: 'cpu' };
    if (model === 'parakeet-tdt-0.6b-v3') {
      this.whisper = null;
      return (this.parakeet ??= new this.sherpa.OfflineRecognizer({
        modelConfig: {
          transducer: { encoder: this.file('parakeet', 'encoder.int8.onnx'), decoder: this.file('parakeet', 'decoder.int8.onnx'), joiner: this.file('parakeet', 'joiner.int8.onnx') },
          tokens: this.file('parakeet', 'tokens.txt'), modelType: 'nemo_transducer', ...common,
        },
      }));
    }
    this.parakeet = null;
    if (this.whisper?.language !== language) {
      this.whisper = {
        language,
        recognizer: new this.sherpa.OfflineRecognizer({
          modelConfig: {
            whisper: { encoder: this.file('whisper', 'encoder.int8.onnx'), decoder: this.file('whisper', 'decoder.int8.onnx'), language, task: 'transcribe', tailPaddings: -1 },
            tokens: this.file('whisper', 'tokens.txt'), ...common,
          },
        }),
      };
    }
    return this.whisper!.recognizer;
  }

  transcribe(samples: Float32Array, given: string | null, progress: (share: number) => void = () => {}, wanted: { model?: Model } = {}): Transcript {
    const speech = this.findSpeech(samples);
    if (speech.length === 0) return { language: given, model: null, words: [] };
    const language = given ?? this.tellLanguage(samples, speech) ?? 'en';
    const model = wanted.model ?? modelFor(language);
    const recognizer = this.recognizer(model, language);
    const words: Word[] = [];
    const all = atQuietMoments(samples);
    // Parakeet writes nothing for silence, and hears quiet words that the detector doesn't.
    const parts = model === 'parakeet-tdt-0.6b-v3' ? all.map((part) => ({ ...part, said: [part] })) : partsWithSpeech(all, speech);
    for (const [index, stretch] of parts.entries()) {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate: RATE, samples: cut(samples, stretch) });
      recognizer.decode(stream);
      const { text, tokens = [], timestamps = [], durations = [] } = recognizer.getResult(stream);
      words.push(...(model === 'parakeet-tdt-0.6b-v3' && timestamps.length === tokens.length && tokens.length > 0
        ? wordsFromPieces(tokens, timestamps, durations, stretch.start)
        : wordsOverSpeech(text, stretch.said, language)));
      progress((index + 1) / parts.length);
    }
    return { language, model, words };
  }
}

const cut = (samples: Float32Array, { start, end }: Stretch): Float32Array => samples.slice(Math.floor(start * RATE), Math.ceil(end * RATE));
