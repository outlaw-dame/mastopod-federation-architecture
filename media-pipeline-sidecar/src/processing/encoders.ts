import { execFile } from 'node:child_process';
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
