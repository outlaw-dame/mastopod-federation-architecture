import path from 'node:path';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { boundedExecOptions, withLocalInputsOnly } from './ffmpegArgs';
import { promisify } from 'node:util';
import sharp from './safeSharp';
import { VideoPlaybackVariant, VideoStreamingManifest, VideoStreamingVariant } from '../contracts/CanonicalAsset';
import { config } from '../config/config';
import { logger } from '../logger';
import { NonRetryableMediaPipelineError } from '../utils/errorHandling';
import { sha256File } from '../utils/digest';
import { assertVideoToolingReady, getFfmpegPath, getFfprobePath } from '../utils/videoTooling';
import { hasEncoders } from './encoders';

const rawExecFileAsync = promisify(execFile);
// Every ffmpeg/ffprobe run here reads local files only and is killed at its timeout.
const execFileAsync = (binary: string, args: string[], options: { timeout: number }) =>
  rawExecFileAsync(binary, withLocalInputsOnly(args), boundedExecOptions(options.timeout));

const SUPPORTED_VIDEO_MIME_TYPES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime'
]);

export interface VideoProcessingResult {
  mimeType: string;
  size: number;
  sha256: string;
}

export interface VideoRenditionResult {
  duration?: string;
  width?: number;
  height?: number;
  previewPath?: string;
  thumbnailPath?: string;
  playbackVariants?: GeneratedVideoPlaybackVariant[];
  streamingManifests?: GeneratedVideoStreamingManifest[];
}

export interface GeneratedVideoPlaybackVariant extends VideoPlaybackVariant {
  filePath: string;
}

export interface GeneratedVideoStreamingArtifact {
  relativePath: string;
  filePath: string;
  contentType: string;
}

export interface GeneratedVideoStreamingVariant extends Omit<VideoStreamingVariant, 'url'> {
  filePath: string;
  relativePath: string;
}

export interface GeneratedVideoStreamingManifest extends Omit<VideoStreamingManifest, 'url' | 'variants'> {
  filePath: string;
  relativePath: string;
  variants: GeneratedVideoStreamingVariant[];
  artifactFiles: GeneratedVideoStreamingArtifact[];
}

interface StreamingSource {
  label: string;
  filePath: string;
  width?: number;
  height?: number;
  bitrateKbps?: number;
}

export async function processVideoFile(inputPath: string, mimeType: string): Promise<VideoProcessingResult> {
  ensureSupportedVideoMimeType(mimeType);

  const metadata = await stat(inputPath);
  if (!metadata.isFile() || metadata.size <= 0) {
    throw new NonRetryableMediaPipelineError({
      code: 'VIDEO_PAYLOAD_EMPTY',
      message: 'Missing video payload for processing'
    });
  }

  return {
    mimeType,
    size: metadata.size,
    sha256: await sha256File(inputPath)
  };
}

export interface VideoRenditionOptions {
  /** Also make an AV1/Opus WebM rendition (our own users' media). */
  av1?: boolean;
}

export async function renderVideoRenditions(
  inputPath: string,
  outputDir: string,
  sourceMimeType?: string,
  options: VideoRenditionOptions = {}
): Promise<VideoRenditionResult> {
  await assertVideoToolingReady();

  const probed = await probeVideoMetadata(inputPath);
  assertVideoWithinLimits(probed);
  const result: VideoRenditionResult = {
    duration: typeof probed.duration === 'number' && Number.isFinite(probed.duration)
      ? String(probed.duration)
      : undefined,
    width: probed.width,
    height: probed.height
  };

  const ffmpegBinary = getFfmpegPath()!;

  const posterSourcePath = path.join(outputDir, 'video-poster.png');
  const seekOffsetSeconds = normalizePosterOffsetSeconds(probed.duration);

  await execFileAsync(ffmpegBinary, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-ss',
    String(seekOffsetSeconds),
    '-i',
    inputPath,
    '-frames:v',
    '1',
    posterSourcePath
  ], {
    timeout: config.videoRenditionTimeoutMs
  });

  const previewPath = path.join(outputDir, 'video-preview.webp');
  const thumbnailPath = path.join(outputDir, 'video-thumb.webp');

  await Promise.all([
    sharp(posterSourcePath, { limitInputPixels: config.imageMaxInputPixels })
      .resize({ width: config.videoPreviewWidth, withoutEnlargement: true })
      .webp({ quality: 78 })
      .toFile(previewPath),
    sharp(posterSourcePath, { limitInputPixels: config.imageMaxInputPixels })
      .resize({ width: config.videoThumbnailWidth, withoutEnlargement: true })
      .webp({ quality: 70 })
      .toFile(thumbnailPath)
  ]);

  result.previewPath = previewPath;
  result.thumbnailPath = thumbnailPath;
  const playbackVariants = await transcodePlaybackVariants({
    inputPath,
    outputDir,
    sourceMimeType,
    sourceWidth: probed.width
  });
  result.playbackVariants = playbackVariants;
  result.streamingManifests = await renderStreamingManifests({
    inputPath,
    outputDir,
    sourceMimeType,
    sourceWidth: probed.width,
    sourceHeight: probed.height,
    playbackVariants
  });
  // After the streaming ladder, which is built from the H.264 renditions only.
  if (options.av1 && config.videoAv1Enabled) {
    const av1 = await transcodeAv1Playback({ inputPath, outputDir, sourceWidth: probed.width, h264: playbackVariants });
    if (av1) result.playbackVariants = [...playbackVariants, av1];
  }
  return result;
}

/**
 * One AV1 + Opus WebM rendition at the largest playback size, for our own
 * apps: SVT-AV1 at preset 8 needed ~62% fewer video bits than our H.264 for
 * the same VMAF (measured, 1080p source to 720p), at ~1.9x the encode time.
 * Federation never gets it (it is offered after the H.264 MP4s, and the
 * ActivityPub projection only picks MP4). Skipped without SVT-AV1 or Opus.
 */
async function transcodeAv1Playback(options: {
  inputPath: string;
  outputDir: string;
  sourceWidth?: number;
  h264: GeneratedVideoPlaybackVariant[];
}): Promise<GeneratedVideoPlaybackVariant | undefined> {
  const ffmpegBinary = getFfmpegPath();
  if (!ffmpegBinary || !(await hasEncoders(['libsvtav1', 'libopus'], 'video-av1'))) return undefined;
  const widths = buildPlaybackCandidateWidths('video/mp4', options.sourceWidth);
  const targetWidth = Math.max(...(options.h264.length > 0 ? options.h264.map((variant) => variant.width ?? 0) : widths));
  if (!Number.isFinite(targetWidth) || targetWidth <= 0) return undefined;
  const outputPath = path.join(options.outputDir, `video-playback-av1-${targetWidth}.webm`);
  try {
    await execFileAsync(ffmpegBinary, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-protocol_whitelist', 'file',
      '-i', options.inputPath,
      '-map_metadata', '-1', '-map_chapters', '-1',
      '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', `scale=w=min(${targetWidth}\\,iw):h=-2:force_original_aspect_ratio=decrease:force_divisible_by=2`,
      '-c:v', 'libsvtav1',
      '-preset', String(config.videoAv1Preset),
      '-crf', String(config.videoAv1Crf),
      '-pix_fmt', 'yuv420p',
      '-force_key_frames', segmentKeyframes(),
      '-c:a', 'libopus',
      '-b:a', `${config.videoAv1AudioBitrateKbps}k`,
      '-f', 'webm',
      outputPath
    ], { timeout: config.videoRenditionTimeoutMs });
    const [metadata, codecs] = await Promise.all([probeVideoMetadata(outputPath), probeAv1Codecs(outputPath)]);
    return {
      label: `av1-${metadata.width || targetWidth}w`,
      url: '',
      filePath: outputPath,
      mimeType: `video/webm; codecs="${codecs}"`,
      width: metadata.width,
      height: metadata.height,
      bitrateKbps: metadata.bitrateKbps
    };
  } catch (error) {
    logger.warn({ targetWidth, error: error instanceof Error ? error.message : String(error) }, 'video-av1-transcode-failed');
    return undefined;
  }
}

/**
 * The RFC 6381 codecs string a browser checks with canPlayType, from the
 * encoded stream: av01.<profile>.<level><tier>.<bit depth>, plus opus when
 * the file has sound. Falls back to Main profile, level 4.0, 8-bit.
 */
async function probeAv1Codecs(filePath: string): Promise<string> {
  let video = 'av01.0.08M.08';
  let hasAudio = false;
  try {
    const { stdout } = await execFileAsync(getFfprobePath()!, [
      '-protocol_whitelist', 'file', '-v', 'error',
      '-show_entries', 'stream=codec_type,codec_name,profile,level,pix_fmt',
      '-of', 'json', filePath
    ], { timeout: 30_000 });
    const streams = (JSON.parse(stdout) as { streams?: Array<Record<string, unknown>> }).streams ?? [];
    const av1 = streams.find((stream) => stream.codec_type === 'video');
    hasAudio = streams.some((stream) => stream.codec_type === 'audio');
    const level = Number(av1?.level);
    if (Number.isInteger(level) && level >= 0 && level <= 31) {
      const profile = av1?.profile === 'High' ? 1 : av1?.profile === 'Professional' ? 2 : 0;
      const depth = /10/.test(String(av1?.pix_fmt ?? '')) ? '10' : '08';
      video = `av01.${profile}.${String(level).padStart(2, '0')}M.${depth}`;
    }
  } catch {
    hasAudio = true;
  }
  return hasAudio ? `${video}, opus` : video;
}

export function videoExtensionForMime(mimeType: string): string {
  switch (mimeType) {
    case 'video/webm':
      return 'webm';
    case 'video/quicktime':
      return 'mov';
    default:
      return 'mp4';
  }
}

function ensureSupportedVideoMimeType(mimeType: string): void {
  if (!SUPPORTED_VIDEO_MIME_TYPES.has(mimeType)) {
    throw new NonRetryableMediaPipelineError({
      code: 'VIDEO_MIME_UNSUPPORTED',
      message: `Unsupported video mime type: ${mimeType}`
    });
  }
}

function normalizePosterOffsetSeconds(durationSeconds?: number): number {
  const configured = config.videoPosterCaptureOffsetSeconds;
  if (!durationSeconds || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return configured;
  }

  return Math.max(0, Math.min(configured, Math.floor(durationSeconds / 3)));
}

async function probeVideoMetadata(
  inputPath: string
): Promise<{ duration?: number; width?: number; height?: number; bitrateKbps?: number }> {
  const ffprobeBinary = getFfprobePath();
  if (!ffprobeBinary) {
    throw new NonRetryableMediaPipelineError({
      code: 'VIDEO_TOOLING_UNAVAILABLE',
      message: 'ffprobe is required for video metadata extraction'
    });
  }

  const { stdout } = await execFileAsync(ffprobeBinary, [
    '-protocol_whitelist',
    'file',
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=width,height:format=duration,bit_rate',
    '-of',
    'json',
    inputPath
  ], {
    timeout: config.videoRenditionTimeoutMs
  });

  const parsed = JSON.parse(stdout) as {
    streams?: Array<{ width?: number; height?: number }>;
    format?: { duration?: string; bit_rate?: string };
  };

  const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : undefined;
  const duration = parsed.format?.duration ? Number(parsed.format.duration) : undefined;
  const bitrate = parsed.format?.bit_rate ? Number(parsed.format.bit_rate) : undefined;
  const width = typeof stream?.width === 'number' ? stream.width : undefined;
  const height = typeof stream?.height === 'number' ? stream.height : undefined;

  return {
    duration: Number.isFinite(duration) ? duration : undefined,
    width,
    height,
    bitrateKbps: typeof bitrate === 'number' && Number.isFinite(bitrate)
      ? Math.round(bitrate / 1000)
      : undefined
  };
}

async function transcodePlaybackVariants(options: {
  inputPath: string;
  outputDir: string;
  sourceMimeType?: string;
  sourceWidth?: number;
}): Promise<GeneratedVideoPlaybackVariant[]> {
  const ffmpegBinary = getFfmpegPath();
  if (!ffmpegBinary) {
    throw new NonRetryableMediaPipelineError({
      code: 'VIDEO_TOOLING_UNAVAILABLE',
      message: 'ffmpeg is required for video playback renditions'
    });
  }

  const candidateWidths = buildPlaybackCandidateWidths(options.sourceMimeType, options.sourceWidth);
  const playbackVariants: GeneratedVideoPlaybackVariant[] = [];

  for (const targetWidth of candidateWidths) {
    const outputPath = path.join(options.outputDir, `video-playback-${targetWidth}.mp4`);
    // Even width and height: libx264 with yuv420p refuses odd sizes (720x405 for
    // a 16:9 source), which silently dropped the 720 rendition.
    const filter = `scale=w=min(${targetWidth}\\,iw):h=-2:force_original_aspect_ratio=decrease:force_divisible_by=2`;
    const bitrateKbps = playbackBitrateKbps(targetWidth);

    try {
      await execFileAsync(ffmpegBinary, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        options.inputPath,
        '-map_metadata',
        '-1',
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-c:v',
        'libx264',
        '-preset',
        config.videoPlaybackPreset,
        '-crf',
        String(config.videoPlaybackCrf),
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-vf',
        filter,
        '-c:a',
        'aac',
        '-b:a',
        `${config.videoPlaybackAudioBitrateKbps}k`,
        '-maxrate',
        `${bitrateKbps}k`,
        '-bufsize',
        `${bitrateKbps * 2}k`,
        outputPath
      ], {
        timeout: config.videoRenditionTimeoutMs
      });

      const metadata = await probeVideoMetadata(outputPath);
      playbackVariants.push({
        label: `mp4-${metadata.width || targetWidth}w`,
        url: '',
        filePath: outputPath,
        mimeType: 'video/mp4',
        width: metadata.width,
        height: metadata.height,
        bitrateKbps: metadata.bitrateKbps
      });
    } catch (error) {
      logger.warn({
        targetWidth,
        sourceMimeType: options.sourceMimeType || null,
        error: error instanceof Error ? error.message : String(error)
      }, 'video-playback-variant-transcode-failed');
    }
  }

  return playbackVariants;
}

function buildPlaybackCandidateWidths(sourceMimeType: string | undefined, sourceWidth: number | undefined): number[] {
  const configuredWidths = [...new Set(config.videoPlaybackRenditionWidths)]
    .filter((width) => width > 0)
    .sort((left, right) => left - right);

  if (configuredWidths.length === 0) {
    return [];
  }

  const boundedWidths = typeof sourceWidth === 'number'
    ? configuredWidths.filter((width) => width < sourceWidth)
    : configuredWidths;

  if (boundedWidths.length > 0) {
    return boundedWidths;
  }

  if (sourceMimeType && sourceMimeType !== 'video/mp4') {
    if (typeof sourceWidth === 'number' && sourceWidth > 0) {
      return [normalizePlaybackWidth(sourceWidth)];
    }

    return [configuredWidths[0]];
  }

  return [];
}

function normalizePlaybackWidth(width: number): number {
  const rounded = Math.max(2, Math.floor(width));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

function playbackBitrateKbps(width: number): number {
  if (width <= 480) {
    return 900;
  }

  if (width <= 720) {
    return 1800;
  }

  return 3000;
}

async function renderStreamingManifests(options: {
  inputPath: string;
  outputDir: string;
  sourceMimeType?: string;
  sourceWidth?: number;
  sourceHeight?: number;
  playbackVariants: GeneratedVideoPlaybackVariant[];
}): Promise<GeneratedVideoStreamingManifest[]> {
  const sources = buildStreamingSources(options);
  if (sources.length === 0) {
    return [];
  }

  const manifests: GeneratedVideoStreamingManifest[] = [];
  const hlsManifest = await renderHlsManifest(options.outputDir, sources);
  if (hlsManifest) {
    manifests.push(hlsManifest);
  }

  const dashManifest = await renderDashManifest(options.outputDir, sources);
  if (dashManifest) {
    manifests.push(dashManifest);
  }

  return manifests;
}

function buildStreamingSources(options: {
  inputPath: string;
  sourceMimeType?: string;
  sourceWidth?: number;
  sourceHeight?: number;
  playbackVariants: GeneratedVideoPlaybackVariant[];
}): StreamingSource[] {
  if (options.playbackVariants.length > 0) {
    return options.playbackVariants.map((variant) => ({
      label: variant.label,
      filePath: variant.filePath,
      width: variant.width,
      height: variant.height,
      bitrateKbps: variant.bitrateKbps
    }));
  }

  if (options.sourceMimeType === 'video/mp4') {
    return [{
      label: `source-${normalizePlaybackWidth(options.sourceWidth || 720)}w`,
      filePath: options.inputPath,
      width: options.sourceWidth,
      height: options.sourceHeight,
      bitrateKbps: typeof options.sourceWidth === 'number'
        ? playbackBitrateKbps(options.sourceWidth)
        : undefined
    }];
  }

  return [];
}

async function renderHlsManifest(
  outputDir: string,
  sources: StreamingSource[]
): Promise<GeneratedVideoStreamingManifest | undefined> {
  const ffmpegBinary = getFfmpegPath();
  if (!ffmpegBinary) {
    throw new NonRetryableMediaPipelineError({
      code: 'VIDEO_TOOLING_UNAVAILABLE',
      message: 'ffmpeg is required for HLS manifest generation'
    });
  }

  const hlsRootDir = path.join(outputDir, 'hls');
  await mkdir(hlsRootDir, { recursive: true });

  const variants: GeneratedVideoStreamingVariant[] = [];
  const artifactFiles: GeneratedVideoStreamingArtifact[] = [];

  for (const source of sources) {
    const slug = toVariantSlug(source.label);
    const variantDir = path.join(hlsRootDir, slug);
    await mkdir(variantDir, { recursive: true });

    const playlistPath = path.join(variantDir, 'playlist.m3u8');
    const playlistRelativePath = path.posix.join(slug, 'playlist.m3u8');
    const segmentPattern = path.join(variantDir, 'segment-%03d.ts');

    try {
      await execFileAsync(ffmpegBinary, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        source.filePath,
        '-map_metadata',
        '-1',
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-c:v',
        'libx264',
        '-preset',
        config.videoPlaybackPreset,
        '-crf',
        String(config.videoPlaybackCrf),
        '-pix_fmt',
        'yuv420p',
        // A keyframe at every segment boundary: without it x264 places them
        // every ~250 frames, so segments run 8-10 s whatever is configured
        // (slower start, coarser seeking, uneven ABR switching).
        '-force_key_frames',
        segmentKeyframes(),
        '-c:a',
        'aac',
        '-b:a',
        `${config.videoPlaybackAudioBitrateKbps}k`,
        '-maxrate',
        `${source.bitrateKbps || playbackBitrateKbps(source.width || 720)}k`,
        '-bufsize',
        `${(source.bitrateKbps || playbackBitrateKbps(source.width || 720)) * 2}k`,
        '-f',
        'hls',
        '-hls_time',
        String(config.videoStreamSegmentDurationSeconds),
        '-hls_playlist_type',
        'vod',
        '-hls_flags',
        'independent_segments',
        '-hls_segment_filename',
        segmentPattern,
        playlistPath
      ], {
        timeout: config.videoRenditionTimeoutMs
      });

      variants.push({
        label: source.label,
        filePath: playlistPath,
        relativePath: playlistRelativePath,
        mimeType: 'application/vnd.apple.mpegurl',
        width: source.width,
        height: source.height,
        bitrateKbps: source.bitrateKbps
      });

      const variantArtifacts = await collectStreamingArtifacts(variantDir, hlsRootDir, contentTypeForStreamingArtifact);
      artifactFiles.push(...variantArtifacts);
    } catch (error) {
      logger.warn({
        label: source.label,
        error: error instanceof Error ? error.message : String(error)
      }, 'video-streaming-hls-variant-render-failed');
    }
  }

  if (variants.length === 0) {
    return undefined;
  }

  const sortedVariants = sortStreamingVariants(variants);
  const defaultVariant = sortedVariants[sortedVariants.length - 1];
  const masterManifestPath = path.join(hlsRootDir, 'master.m3u8');
  const masterManifestRelativePath = 'master.m3u8';
  await writeFile(masterManifestPath, buildHlsMasterManifest(sortedVariants), 'utf-8');
  artifactFiles.push({
    relativePath: masterManifestRelativePath,
    filePath: masterManifestPath,
    contentType: 'application/vnd.apple.mpegurl'
  });

  return {
    protocol: 'hls',
    mimeType: 'application/vnd.apple.mpegurl',
    filePath: masterManifestPath,
    relativePath: masterManifestRelativePath,
    defaultVariantLabel: defaultVariant.label,
    variants: sortedVariants,
    artifactFiles
  };
}

async function renderDashManifest(
  outputDir: string,
  sources: StreamingSource[]
): Promise<GeneratedVideoStreamingManifest | undefined> {
  const ffmpegBinary = getFfmpegPath();
  if (!ffmpegBinary) {
    throw new NonRetryableMediaPipelineError({
      code: 'VIDEO_TOOLING_UNAVAILABLE',
      message: 'ffmpeg is required for DASH manifest generation'
    });
  }

  if (sources.length === 0) {
    return undefined;
  }

  const dashRootDir = path.join(outputDir, 'dash');
  await mkdir(dashRootDir, { recursive: true });

  const sortedSources = sortStreamingVariants(sources);
  const defaultSource = sortedSources[sortedSources.length - 1];
  const manifestPath = path.join(dashRootDir, 'stream.mpd');
  const manifestRelativePath = 'stream.mpd';

  try {
    await execFileAsync(ffmpegBinary, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      defaultSource.filePath,
      '-map_metadata',
      '-1',
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-c:v',
      'libx264',
      '-preset',
      config.videoPlaybackPreset,
      '-crf',
      String(config.videoPlaybackCrf),
      '-pix_fmt',
      'yuv420p',
      '-force_key_frames',
      segmentKeyframes(),
      '-c:a',
      'aac',
      '-b:a',
      `${config.videoPlaybackAudioBitrateKbps}k`,
      '-seg_duration',
      String(config.videoStreamSegmentDurationSeconds),
      '-use_template',
      '1',
      '-use_timeline',
      '1',
      '-init_seg_name',
      'init-$RepresentationID$.m4s',
      '-media_seg_name',
      'chunk-$RepresentationID$-$Number%05d$.m4s',
      '-f',
      'dash',
      manifestPath
    ], {
      timeout: config.videoRenditionTimeoutMs
    });
  } catch (error) {
    logger.warn({
      label: defaultSource.label,
      error: error instanceof Error ? error.message : String(error)
    }, 'video-streaming-dash-render-failed');
    return undefined;
  }

  const artifactFiles = await collectStreamingArtifacts(dashRootDir, dashRootDir, contentTypeForDashArtifact);
  return {
    protocol: 'dash',
    mimeType: 'application/dash+xml',
    filePath: manifestPath,
    relativePath: manifestRelativePath,
    defaultVariantLabel: defaultSource.label,
    variants: [{
      label: defaultSource.label,
      filePath: manifestPath,
      relativePath: manifestRelativePath,
      mimeType: 'application/dash+xml',
      width: defaultSource.width,
      height: defaultSource.height,
      bitrateKbps: defaultSource.bitrateKbps
    }],
    artifactFiles
  };
}

/** ffmpeg expression for a keyframe at each segment boundary. */
export function segmentKeyframes(seconds = config.videoStreamSegmentDurationSeconds): string {
  return `expr:gte(t,n_forced*${seconds})`;
}

function buildHlsMasterManifest(variants: GeneratedVideoStreamingVariant[]): string {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];

  for (const variant of variants) {
    const bandwidthKbps = variant.bitrateKbps || playbackBitrateKbps(variant.width || 720);
    const attributes = [`BANDWIDTH=${bandwidthKbps * 1000}`, `AVERAGE-BANDWIDTH=${bandwidthKbps * 1000}`];
    if (variant.width && variant.height) {
      attributes.push(`RESOLUTION=${variant.width}x${variant.height}`);
    }

    lines.push(`#EXT-X-STREAM-INF:${attributes.join(',')}`);
    lines.push(variant.relativePath);
  }

  return `${lines.join('\n')}\n`;
}

async function collectStreamingArtifacts(
  rootDir: string,
  baseDir: string,
  contentTypeResolver: (fileName: string) => string
): Promise<GeneratedVideoStreamingArtifact[]> {
  const entries = await readdir(rootDir, { withFileTypes: true });
  const artifacts: GeneratedVideoStreamingArtifact[] = [];

  for (const entry of entries) {
    const entryPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      artifacts.push(...await collectStreamingArtifacts(entryPath, baseDir, contentTypeResolver));
      continue;
    }

    const relativePath = path.relative(baseDir, entryPath).split(path.sep).join(path.posix.sep);
    artifacts.push({
      relativePath,
      filePath: entryPath,
      contentType: contentTypeResolver(entry.name)
    });
  }

  return artifacts;
}

function contentTypeForStreamingArtifact(fileName: string): string {
  if (fileName.endsWith('.m3u8')) {
    return 'application/vnd.apple.mpegurl';
  }

  return 'video/mp2t';
}

function contentTypeForDashArtifact(fileName: string): string {
  if (fileName.endsWith('.mpd')) {
    return 'application/dash+xml';
  }

  if (fileName.endsWith('.m4s')) {
    return 'video/iso.segment';
  }

  return 'application/octet-stream';
}

function sortStreamingVariants<T extends { label: string; width?: number }>(variants: T[]): T[] {
  return [...variants].sort((left, right) => {
    const leftWidth = left.width ?? Number.MAX_SAFE_INTEGER;
    const rightWidth = right.width ?? Number.MAX_SAFE_INTEGER;
    return leftWidth - rightWidth || left.label.localeCompare(right.label);
  });
}

function toVariantSlug(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  return slug || 'variant';
}

/**
 * Copies a video with container metadata removed: global and per-stream tags,
 * chapters, and the location atoms phones write (ISO 6709 `©xyz`, Apple's
 * `com.apple.quicktime.location.ISO6709`, 3GPP `loci`). Streams are copied,
 * not re-encoded. Returns false when the container cannot be remuxed; the
 * caller then keeps the source, and renditions still drop the metadata.
 */
export async function stripVideoContainerMetadata(
  inputPath: string,
  outputPath: string,
  container: 'mp4' | 'webm' = 'mp4'
): Promise<boolean> {
  const ffmpegBinary = getFfmpegPath() || 'ffmpeg';
  try {
    await execFileAsync(ffmpegBinary, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inputPath,
      '-map', '0:v', '-map', '0:a?',
      '-c', 'copy',
      '-map_metadata', '-1', '-map_chapters', '-1',
      ...(container === 'mp4' ? ['-movflags', '+faststart'] : []),
      '-f', container,
      outputPath
    ], {
      timeout: config.videoRenditionTimeoutMs
    });
    return true;
  } catch {
    return false;
  }
}


/**
 * A small file can describe a very long or very large video. Refuse those
 * before any transcode: each rendition would otherwise run to its timeout.
 */
export function assertVideoWithinLimits(probed: { duration?: number; width?: number; height?: number }): void {
  if (typeof probed.duration === 'number' && probed.duration > config.videoMaxDurationSeconds) {
    throw new NonRetryableMediaPipelineError({
      code: 'VIDEO_TOO_LONG',
      message: `Video is longer than ${config.videoMaxDurationSeconds} seconds`
    });
  }
  const width = probed.width ?? 0;
  const height = probed.height ?? 0;
  if (width * height > config.videoMaxPixels || width > 16384 || height > 16384) {
    throw new NonRetryableMediaPipelineError({
      code: 'VIDEO_TOO_LARGE',
      message: `Video frame ${width}x${height} exceeds the configured limit`
    });
  }
}
