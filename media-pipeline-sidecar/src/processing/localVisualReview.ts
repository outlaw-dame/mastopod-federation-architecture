import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from './safeSharp';
import { withLocalInputsOnly } from './ffmpegArgs';
import { getFfmpegPath, getFfprobePath } from '../utils/videoTooling';
import { config } from '../config/config';
import { logger } from '../logger';
import type { SafetySignal } from '../adapters/safetySignals';

export const VISUAL_MODEL = {
  id: 'OwenElliott/image-safety-classifier-xs',
  revision: '606ad3dfd6a023215e3ab0797040437cc365977b',
  sha256: '8c28c49d9075f3ad15ebdc2961f02d5b3f99be944815b848b49c9f0e6f3fb689',
} as const;
const SIDE = 224;
const PIXELS = SIDE * SIDE;
const FRAME_BYTES = PIXELS * 3;
const MAX_FRAMES = 8;
/** For reading one frame: seconds on a busy machine, where several videos are made ready at once. */
const FRAME_TIMEOUT_MS = 10_000;
/** For all frames of a video together, since the next review waits. */
const VIDEO_TIMEOUT_MS = 30_000;
const exec = promisify(execFile);
const VISUAL_SOURCE = 'local-visual-review-v1' as const;
const PDQ_SOURCE = 'local-pdq-candidate-v1' as const;

export type VisualScores = { nsfl: number; nsfw: number; sfw: number };
type Fingerprint = { hash: string; quality: number };
type Model = { classify(rgb: Buffer): Promise<VisualScores>; hash(rgb: Buffer): Fingerprint };
type ReviewConfig = { path: string };
// One review at a time, so the model's memory stays bounded; the image and video
// workers share a process, and a review that arrives meanwhile waits its turn.
let reviewQueue: Promise<void> = Promise.resolve();
let loaded: Promise<Model> | undefined;
let retryAfter = 0;

function reviewConfig(): ReviewConfig | undefined {
  const modelPath = process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH;
  return modelPath ? { path: modelPath } : undefined;
}

/** The publisher's graph already normalizes RGB and applies softmax. */
export function rgbToTensorValues(rgb: Uint8Array): Float32Array {
  if (rgb.byteLength !== FRAME_BYTES) throw Error('Invalid review frame size');
  const planar = new Float32Array(FRAME_BYTES);
  for (let i = 0; i < PIXELS; i++) {
    planar[i] = rgb[3 * i];
    planar[PIXELS + i] = rgb[3 * i + 1];
    planar[2 * PIXELS + i] = rgb[3 * i + 2];
  }
  return planar;
}
export function parseVisualScores(values: ArrayLike<number>): VisualScores {
  if (values.length !== 3) throw Error('Invalid model output size');
  const result = Array.from(values);
  if (result.some(x => !Number.isFinite(x) || x < 0 || x > 1) || Math.abs(result.reduce((a, b) => a + b, 0) - 1) > .01) throw Error('Invalid model output probabilities');
  return { nsfl: result[0], nsfw: result[1], sfw: result[2] };
}
export function videoSampleSeconds(duration: number): number[] {
  if (!Number.isFinite(duration) || duration <= 0 || duration > config.videoMaxDurationSeconds) throw Error('Unsupported review duration');
  const count = Math.min(MAX_FRAMES, Math.max(1, Math.ceil(duration)));
  return Array.from({ length: count }, (_, i) => duration * ((i + .5) / count));
}
// pdq-wasm 0.1.0 prints w[0] first. Native Hash256::format prints
// w[15] first, preserving the byte order inside each 16-bit word.
export function formatCandidatePdq(value: string): string {
  if (typeof value !== 'string' || !/^[a-fA-F0-9]{64}$/.test(value)) throw Error('Invalid PDQ candidate hash');
  return value.toLowerCase().match(/.{4}/g)!.reverse().join('');
}

async function loadModel(options: ReviewConfig): Promise<Model> {
  if (!isAbsolute(options.path)) throw Error('Review model path must be absolute');
  // Validate and read the same descriptor. A replaced or growing file must
  // not bypass the size bound, and a special file must not stall admission.
  const file = await open(options.path, constants.O_RDONLY | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size <= 0 || info.size > 16 * 1024 * 1024) throw Error('Review model size outside bound');
    const bounded = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bounded.length) {
      const { bytesRead } = await file.read(bounded, offset, bounded.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw Error('Review model size changed during read');
    bytes = bounded.subarray(0, offset);
  } finally { await file.close(); }
  if (createHash('sha256').update(bytes).digest('hex') !== VISUAL_MODEL.sha256) throw Error('Review model digest mismatch');
  // onnxruntime-web 1.31.1 and pdq-wasm 0.1.0 are locked dependencies, and the image
  // bakes in the pinned model file (Dockerfile). Nothing is downloaded at run time.
  const ortName: string = 'onnxruntime-web';
  const pdqName: string = 'pdq-wasm';
  const ort = await import(ortName);
  const { PDQ } = await import(pdqName);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  const session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
  if (session.inputNames.length !== 1 || session.inputNames[0] !== 'image' || session.outputNames.length !== 1) {
    await session.release();
    throw Error('Review model input/output mismatch');
  }
  try { await PDQ.init(); } catch (error) { await session.release(); throw error; }
  return {
    async classify(rgb) {
      const input = new ort.Tensor('float32', rgbToTensorValues(rgb), [1, 3, SIDE, SIDE]);
      let outputs;
      try {
        outputs = await session.run({ image: input });
        const data = outputs[session.outputNames[0]].data;
        return parseVisualScores(data);
      } finally {
        input.dispose();
        if (outputs) for (const output of Object.values(outputs) as Array<{ dispose: () => void }>) output.dispose();
      }
    },
    hash(rgb) {
      const value = PDQ.hash({ data: new Uint8Array(rgb), width: SIDE, height: SIDE, channels: 3 });
      const hash = formatCandidatePdq(PDQ.toHex(value.hash));
      if (!Number.isInteger(value.quality) || value.quality < 0 || value.quality > 100) throw Error('Invalid PDQ candidate output');
      return { hash, quality: value.quality };
    },
  };
}
async function getModel(options: ReviewConfig): Promise<Model> {
  if (!loaded) {
    if (Date.now() < retryAfter) throw Error('Review model unavailable');
    loaded = loadModel(options).catch(error => { loaded = undefined; retryAfter = Date.now() + 60_000; throw error; });
  }
  return loaded;
}

export function summarizeVisualReview(frames: Array<{ at: number; scores: VisualScores; fingerprint: Fingerprint }>, expected: number): SafetySignal[] {
  if (!Number.isInteger(expected) || expected < 1 || expected > MAX_FRAMES || frames.length !== expected) {
    return [{ source: VISUAL_SOURCE, labels: ['review-unavailable'], raw: { sampled: frames.length, expected } }];
  }
  const nsfw = Math.max(...frames.map(frame => frame.scores.nsfw));
  const nsfl = Math.max(...frames.map(frame => frame.scores.nsfl));
  const labels = [
    ...(nsfw >= .8 ? ['review-nsfw'] : []),
    ...(nsfl >= .8 ? ['review-graphic-media'] : []),
  ];
  return [{
    source: VISUAL_SOURCE, labels, confidence: Math.max(nsfw, nsfl),
    raw: { model: VISUAL_MODEL.id, revision: VISUAL_MODEL.revision, sampled: expected, nsfw, nsfl, coverage: expected === 1 ? 'single-frame' : 'sampled-video' },
  }, {
    source: PDQ_SOURCE, labels: ['review-pdq-candidate'],
    // Resized frame hashes are not qualified PDQ reference hashes or a vPDQ verdict.
    raw: { format: 'pdq-resized-224-candidate-v2', frames: frames.map(frame => ({ at: frame.at, ...frame.fingerprint })) },
  }];
}

function reasonOf(error: unknown): string {
  // The message of a failed ffmpeg repeats the whole command; that it was ended, or what it printed, says more.
  const { killed, stderr } = (error ?? {}) as { killed?: boolean; stderr?: unknown };
  if (killed) return 'a frame took too long to read';
  return (String(stderr ?? '').trim() || (error instanceof Error ? error.message : String(error))).slice(0, 200);
}

/** The model takes one question at a time. */
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const previous = reviewQueue;
  let release!: () => void;
  reviewQueue = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return await work(); } finally { release(); }
}

/**
 * Tries the model once at the start of the workers, so that one that can't be loaded shows in the log then, not as
 * media that go on unreviewed. True when it answers; null when no model is set.
 */
export async function checkVisualReview(): Promise<boolean | null> {
  const options = reviewConfig();
  if (!options) {
    logger.warn('visual-review-off: no model is set, pictures and videos are not reviewed');
    return null;
  }
  try {
    await inTurn(async () => {
      const model = await getModel(options);
      const grey = Buffer.alloc(FRAME_BYTES, 128);
      await model.classify(grey);
      model.hash(grey);
    });
    logger.info({ model: VISUAL_MODEL.id }, 'visual-review-ready');
    return true;
  } catch (error) {
    logger.error({ reason: reasonOf(error) }, 'visual-review-not-working: pictures and videos go on unreviewed');
    return false;
  }
}

async function review(visibility: string, getFrames: () => AsyncIterable<{ at: number; rgb: Buffer }>, expected: () => number): Promise<SafetySignal[]> {
  const options = reviewConfig();
  if (visibility !== 'public' || !options) return [];
  return inTurn(async () => {
    const started = Date.now();
    const frames: Array<{ at: number; scores: VisualScores; fingerprint: Fingerprint }> = [];
    try {
      const model = await getModel(options);
      for await (const frame of getFrames()) {
        if (frames.length >= MAX_FRAMES) throw Error('Review frame bound');
        frames.push({ at: frame.at, scores: await model.classify(frame.rgb), fingerprint: model.hash(frame.rgb) });
      }
      const signals = summarizeVisualReview(frames, expected());
      // What was found, never of whom: enough to count how often it finds something.
      logger.info({ labels: signals[0].labels, frames: frames.length, ms: Date.now() - started }, 'visual-review-done');
      return signals;
    } catch (error) {
      logger.warn({ reason: reasonOf(error), frames: frames.length }, 'local-visual-review-unavailable');
      return [{ source: VISUAL_SOURCE, labels: ['review-unavailable'], raw: { sampled: frames.length } }];
    }
  });
}

export async function reviewPublicImage(buffer: Buffer, visibility: string): Promise<SafetySignal[]> {
  return review(visibility, async function* () {
    // Only the first frame of animated images is represented here; no clean GIF verdict.
    const rgb = await sharp(buffer, { limitInputPixels: config.imageMaxInputPixels })
      .rotate().resize(SIDE, SIDE, { fit: 'fill' }).flatten({ background: '#ffffff' })
      .toColourspace('srgb').removeAlpha().raw().toBuffer();
    yield { at: 0, rgb };
  }, () => 1);
}

export async function reviewPublicVideo(inputPath: string, visibility: string): Promise<SafetySignal[]> {
  let expected = 0;
  return review(visibility, async function* () {
    const deadline = Date.now() + VIDEO_TIMEOUT_MS;
    const ffprobe = getFfprobePath(), ffmpeg = getFfmpegPath();
    if (!ffprobe || !ffmpeg || !isAbsolute(inputPath)) throw Error('Local video review tooling unavailable');
    const { stdout } = await exec(ffprobe, ['-protocol_whitelist', 'file', '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height:format=duration', '-of', 'json', inputPath], { timeout: FRAME_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 16_384 });
    const metadata = JSON.parse(stdout);
    const width = Number(metadata.streams?.[0]?.width), height = Number(metadata.streams?.[0]?.height);
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
        width * height > config.videoMaxPixels || width > 16384 || height > 16384) throw Error('Video review dimensions invalid');
    const offsets = videoSampleSeconds(Number(metadata.format?.duration));
    expected = offsets.length;
    for (const at of offsets) {
      const left = deadline - Date.now();
      if (left <= 0) throw Error('the video took too long to read');
      const frame = await exec(ffmpeg, withLocalInputsOnly(['-hide_banner', '-loglevel', 'error', '-nostdin',
        '-threads', '1', '-ss', at.toFixed(6), '-i', inputPath, '-map', '0:v:0', '-an', '-sn', '-dn',
        '-frames:v', '1', '-vf', `scale=${SIDE}:${SIDE}:flags=bilinear`, '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', 'pipe:1']),
        { encoding: 'buffer', timeout: Math.min(FRAME_TIMEOUT_MS, left), killSignal: 'SIGKILL', maxBuffer: FRAME_BYTES + 16_384 });
      if (frame.stdout.byteLength !== FRAME_BYTES) throw Error('Incomplete sampled video frame');
      yield { at, rgb: frame.stdout };
    }
  }, () => expected);
}
