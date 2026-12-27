import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../logger';
import { hasEncoders } from './encoders';
import { promisify } from 'node:util';
import { config } from '../config/config';
import { NonRetryableMediaPipelineError } from '../utils/errorHandling';
import { sha256File } from '../utils/digest';
import { getFfmpegPath, getFfprobePath } from '../utils/videoTooling';
import { boundedExecOptions, withLocalInputsOnly } from './ffmpegArgs';

const rawExecFileAsync = promisify(execFile);
// Every ffmpeg/ffprobe run here reads local files only and is killed at its timeout.
const execFileAsync = (binary: string, args: string[], timeoutMs: number) =>
  rawExecFileAsync(binary, withLocalInputsOnly(args), boundedExecOptions(timeoutMs));

/**
 * Audio attachments (ActivityPub `Audio`; Mastodon, Funkwhale, Castopod).
 *
 * The stored file never carries the source's tags (title, artist, comments,
 * encoder, location, chapters) or embedded cover art: only the first audio
 * stream is kept and all metadata is dropped. Formats every browser and
 * fediverse client plays are kept as they are, with no re-encoding:
 *   MP3 -> MP3, AAC/ALAC in MP4 -> M4A, Vorbis/Opus -> Ogg.
 * Anything else (WAV, FLAC, AIFF, ...) is encoded once to MP3 with LAME
 * (VBR quality 2, about 190 kbit/s), the format Mastodon also converts
 * uploads to; MP3 has been patent-free since 2017 and plays everywhere.
 */

export interface AudioStreamsProbe {
  hasVideo: boolean;
  hasAudio: boolean;
  audioCodec?: string;
  duration?: number;
}

export interface ProcessedAudio {
  filePath: string;
  mimeType: string;
  extension: string;
  size: number;
  sha256: string;
  duration?: string;
  /** True when the source was encoded (lossless or uncommon codecs), not copied. */
  reencoded: boolean;
}

/** What the streams of a file are; also tells an audio-only MP4 or WebM from a video. */
export async function probeMediaStreams(inputPath: string): Promise<AudioStreamsProbe> {
  const ffprobe = getFfprobePath();
  if (!ffprobe) {
    throw new NonRetryableMediaPipelineError({ code: 'AUDIO_TOOLING_UNAVAILABLE', message: 'ffprobe is required for audio' });
  }
  const { stdout } = await execFileAsync(ffprobe, [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name:stream_disposition=attached_pic:format=duration',
    '-of', 'json',
    '-i', inputPath
  ], config.videoRenditionTimeoutMs);
  const parsed = JSON.parse(stdout) as {
    streams?: Array<{ codec_type?: string; codec_name?: string; disposition?: { attached_pic?: number } }>;
    format?: { duration?: string };
  };
  const streams = parsed.streams ?? [];
  // Cover art is a "video" stream flagged attached_pic; it is not a video.
  const video = streams.filter((stream) => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1);
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const duration = parsed.format?.duration ? Number(parsed.format.duration) : undefined;
  return {
    hasVideo: video.length > 0,
    hasAudio: Boolean(audio),
    audioCodec: audio?.codec_name?.toLowerCase(),
    duration: Number.isFinite(duration) ? duration : undefined
  };
}

function outputFor(codec: string | undefined): { format: string; extension: string; mimeType: string; copy: boolean } {
  switch (codec) {
    case 'mp3':
      return { format: 'mp3', extension: 'mp3', mimeType: 'audio/mpeg', copy: true };
    case 'aac':
    case 'alac':
      return { format: 'ipod', extension: 'm4a', mimeType: 'audio/mp4', copy: true };
    case 'vorbis':
    case 'opus':
      return { format: 'ogg', extension: 'ogg', mimeType: 'audio/ogg', copy: true };
    default:
      return { format: 'mp3', extension: 'mp3', mimeType: 'audio/mpeg', copy: false };
  }
}

export async function processAudioFile(inputPath: string, scratchDir: string): Promise<ProcessedAudio> {
  const ffmpeg = getFfmpegPath();
  if (!ffmpeg) {
    throw new NonRetryableMediaPipelineError({ code: 'AUDIO_TOOLING_UNAVAILABLE', message: 'ffmpeg is required for audio' });
  }
  const probe = await probeMediaStreams(inputPath);
  if (!probe.hasAudio) {
    throw new NonRetryableMediaPipelineError({ code: 'AUDIO_STREAM_MISSING', message: 'File has no audio stream' });
  }
  if (typeof probe.duration === 'number' && probe.duration > config.audioMaxDurationSeconds) {
    throw new NonRetryableMediaPipelineError({
      code: 'AUDIO_TOO_LONG',
      message: `Audio is longer than ${config.audioMaxDurationSeconds} seconds`
    });
  }

  const output = outputFor(probe.audioCodec);
  const outputPath = path.join(scratchDir, `audio-clean.${output.extension}`);
  const codecArgs = output.copy ? ['-c:a', 'copy'] : ['-c:a', 'libmp3lame', '-q:a', '2'];
  const containerArgs = output.format === 'mp3'
    ? ['-id3v2_version', '0', '-write_id3v1', '0']
    : output.format === 'ipod'
      ? ['-movflags', '+faststart']
      : [];
  try {
    await execFileAsync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inputPath,
      '-map', '0:a:0', '-vn', '-sn', '-dn',
      ...codecArgs,
      // -1 drops global and per-stream tags (measured on ffmpeg 7.0.2); the
      // stream form is spelled out too, so the guarantee doesn't rest on that.
      '-map_metadata', '-1', '-map_metadata:s:a', '-1', '-map_chapters', '-1',
      '-fflags', '+bitexact', '-flags:a', '+bitexact',
      ...containerArgs,
      '-f', output.format,
      outputPath
    ], config.videoRenditionTimeoutMs);
  } catch (error) {
    throw new NonRetryableMediaPipelineError({
      code: 'AUDIO_PROCESSING_FAILED',
      message: `Audio could not be processed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`
    });
  }

  const info = await stat(outputPath);
  if (!info.isFile() || info.size === 0) {
    throw new NonRetryableMediaPipelineError({ code: 'AUDIO_PROCESSING_FAILED', message: 'Audio output is empty' });
  }
  return {
    filePath: outputPath,
    mimeType: output.mimeType,
    extension: output.extension,
    size: info.size,
    sha256: await sha256File(outputPath),
    duration: typeof probe.duration === 'number' ? String(probe.duration) : undefined,
    reencoded: !output.copy
  };
}

/** The file has no sound to make captions from. */
export class NoSoundError extends Error {}

/** The first sound of a file as 16 kHz mono samples, for the captions service. No longer than that service takes. */
export async function speechSamples(inputPath: string, outputPath: string): Promise<void> {
  const ffmpeg = getFfmpegPath();
  if (!ffmpeg) {
    throw new NonRetryableMediaPipelineError({ code: 'AUDIO_TOOLING_UNAVAILABLE', message: 'ffmpeg is required for audio' });
  }
  if (!(await probeMediaStreams(inputPath)).hasAudio) throw new NoSoundError('File has no audio stream');
  await execFileAsync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', inputPath,
    '-map', '0:a:0', '-vn', '-sn', '-dn',
    // Sound that starts after the picture keeps its place, so the captions do too.
    '-af', 'aresample=async=1:first_pts=0',
    '-ac', '1', '-ar', '16000', '-t', String(config.captionsMaxSeconds + 1),
    '-f', 's16le', outputPath
  ], config.videoRenditionTimeoutMs);
}

/**
 * The same sound as Opus in Ogg, for our own apps: royalty-free and about
 * half the size of the MP3 at the same quality. Made only from sources we
 * encode anyway (WAV, FLAC, AIFF...); re-encoding an MP3 or AAC would only
 * lose quality. Returns undefined when it can't be made.
 */
export async function encodeOpusAlternate(inputPath: string, scratchDir: string): Promise<string | undefined> {
  const ffmpeg = getFfmpegPath();
  if (!ffmpeg || !config.audioOpusEnabled || !(await hasEncoders(['libopus'], 'audio-opus'))) return undefined;
  const outputPath = path.join(scratchDir, 'audio-opus.ogg');
  try {
    await execFileAsync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inputPath,
      '-map', '0:a:0', '-vn', '-sn', '-dn',
      '-c:a', 'libopus', '-b:a', `${config.audioOpusBitrateKbps}k`,
      '-map_metadata', '-1', '-map_metadata:s:a', '-1', '-map_chapters', '-1',
      '-fflags', '+bitexact', '-flags:a', '+bitexact',
      '-f', 'ogg',
      outputPath
    ], config.videoRenditionTimeoutMs);
    const info = await stat(outputPath);
    return info.isFile() && info.size > 0 ? outputPath : undefined;
  } catch (error) {
    logger.warn({ error: error instanceof Error ? error.message.split('\n')[0] : String(error) }, 'audio-opus-encode-failed');
    return undefined;
  }
}
