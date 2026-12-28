/** One job in a process of its own: reads 16 kHz mono samples from a file, answers with captions, and ends. */
import { readFile } from 'node:fs/promises';
import { cuesFrom, toWebVtt } from './cues.ts';
import { Speech } from './speech.ts';

export type WorkerMessage =
  | { type: 'progress'; share: number }
  | { type: 'done'; language: string | null; model: string | null; vtt: string; cues: number };

const [file, language, models, threads] = process.argv.slice(2);
const bytes = await readFile(file!);
const samples = new Float32Array(bytes.length >> 1);
for (let index = 0; index < samples.length; index += 1) samples[index] = bytes.readInt16LE(index * 2) / 32_768;

const send = (message: WorkerMessage) => new Promise<void>((resolve) => process.send!(message, () => resolve()));
const speech = new Speech(models!, Number(threads));
const result = speech.transcribe(samples, language || null, (share) => void send({ type: 'progress', share }));
const cues = cuesFrom(result.words);
await send({ type: 'done', language: result.language, model: result.model, vtt: toWebVtt(cues), cues: cues.length });
process.exit(0);
