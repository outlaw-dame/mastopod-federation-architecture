import { execFile } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { promisify } from 'node:util';
import { logger } from '../logger';
import { getFfmpegPath } from '../utils/videoTooling';

const execFileAsync = promisify(execFile);
const cache = new Map<string, Promise<Set<string>>>();

/** Encoders the configured ffmpeg was built with (read once per binary). */
export function ffmpegEncoders(binary = getFfmpegPath()): Promise<Set<string>> {
  if (!binary) return Promise.resolve(new Set());
  let pending = cache.get(binary);
  if (!pending) {
    pending = execFileAsync(binary, ['-hide_banner', '-encoders'], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })
      .then(({ stdout }) => new Set(
        stdout.split('\n').flatMap((line) => {
          const match = /^\s[VAS][.A-Z]{5}\s+(\S+)/.exec(line);
          return match ? [match[1]!] : [];
        })
      ))
      .catch((error: unknown) => {
        cache.delete(binary);
        logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'ffmpeg-encoder-list-failed');
        return new Set<string>();
      });
    cache.set(binary, pending);
  }
  return pending;
}

/** Where a system ffmpeg usually lives, for steps the configured one can't do. */
const SYSTEM_FFMPEG_PATHS = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg'];

/**
 * An ffmpeg that has every named encoder: the configured one when it does,
 * else FFMPEG_AV1_PATH, else a system ffmpeg. The bundled
 * ffmpeg-static build has no SVT-AV1, so outside our Docker image the AV1 step
 * would otherwise always be skipped. Undefined (with one warning) when none has them.
 */
export async function ffmpegWithEncoders(
  names: string[],
  purpose: string,
  candidates: Array<string | undefined> = [getFfmpegPath(), process.env.FFMPEG_AV1_PATH, ...SYSTEM_FFMPEG_PATHS]
): Promise<string | undefined> {
  const seen = new Set<string>();
  for (const binary of candidates) {
    if (!binary || seen.has(binary)) continue;
    seen.add(binary);
    // A bare name ("ffmpeg") is looked up on PATH by execFile.
    if (binary.includes('/') && !(await isExecutable(binary))) continue;
    const encoders = await ffmpegEncoders(binary);
    if (names.every((name) => encoders.has(name))) return binary;
  }
  await hasEncoders(names, purpose);
  return undefined;
}

async function isExecutable(binary: string): Promise<boolean> {
  try {
    await access(binary, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const warned = new Set<string>();

/** True when every named encoder is available; warns once per missing set. */
export async function hasEncoders(names: string[], purpose: string): Promise<boolean> {
  const encoders = await ffmpegEncoders();
  const missing = names.filter((name) => !encoders.has(name));
  if (missing.length === 0) return true;
  const key = `${purpose}:${missing.join(',')}`;
  if (!warned.has(key)) {
    warned.add(key);
    logger.warn({ purpose, missing }, 'ffmpeg-encoder-missing-step-skipped');
  }
  return false;
}
