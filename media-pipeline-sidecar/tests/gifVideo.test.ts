/**
 * GIFs as video: an animated GIF with no transparency is published as a short
 * silent H.264 MP4 marked presentation "gif"; one with transparency, a still
 * GIF or anything else stays on the image path (animated WebP).
 * Before: every animated GIF became animated WebP.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';

const run = promisify(execFile);
let tmpDir = '';
let FFPROBE = '';

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'media-gif-video-'));
  process.env.FFPROBE_PATH ||= (await import('ffprobe-static')).default.path;
  FFPROBE = process.env.FFPROBE_PATH;
});

after(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

/** An animated GIF: frames of a moving gradient, each `delayMs` long. */
async function makeAnimatedGif(name: string, options: { frames: number; transparent?: boolean; width?: number; height?: number; delayMs?: number }): Promise<string> {
  const { frames, transparent = false, width = 121, height = 81, delayMs = 70 } = options;
  const raw = Buffer.alloc(width * height * frames * 4);
  for (let frame = 0; frame < frames; frame += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = ((frame * height + y) * width + x) * 4;
        raw[i] = (x * 2 + frame * 30) & 255;
        raw[i + 1] = (y * 3) & 255;
        raw[i + 2] = (frame * 60) & 255;
        raw[i + 3] = transparent && x < 10 ? 0 : 255;
      }
    }
  }
  const file = path.join(tmpDir, name);
  await sharp(raw, { raw: { width, height: height * frames, channels: 4, pageHeight: height } as never })
    .gif({ delay: Array(frames).fill(delayMs), loop: 0 })
    .toFile(file);
  return file;
}

test('only an animated GIF with no transparency becomes video', async () => {
  const { inspectGif } = await import('../src/processing/gifVideo');
  const opaque = await makeAnimatedGif('opaque.gif', { frames: 6 });
  const transparent = await makeAnimatedGif('alpha.gif', { frames: 6, transparent: true });
  const still = await makeAnimatedGif('still.gif', { frames: 1 });

  assert.deepEqual(await inspectGif(opaque, 'image/gif'), { publishAs: 'video' });
  assert.deepEqual(await inspectGif(transparent, 'image/gif'), { publishAs: 'image', reason: 'transparent' });
  assert.deepEqual(await inspectGif(still, 'image/gif'), { publishAs: 'image', reason: 'not-animated-gif' });
  assert.deepEqual(await inspectGif(opaque, 'image/webp'), { publishAs: 'image', reason: 'not-animated-gif' });
});

test('the video is a silent H.264 MP4 at even sizes that keeps each frame\'s delay', async () => {
  const { convertGifToMp4 } = await import('../src/processing/gifVideo');
  const gif = await makeAnimatedGif('timed.gif', { frames: 6, delayMs: 70 });
  const mp4 = path.join(tmpDir, 'timed.mp4');
  await convertGifToMp4(gif, mp4);

  const { stdout } = await run(FFPROBE, ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,pix_fmt:format=duration', '-of', 'json', mp4]);
  const probe = JSON.parse(stdout) as { streams: Array<Record<string, unknown>>; format: { duration: string } };
  assert.equal(probe.streams.length, 1, 'no audio, subtitle or data stream');
  assert.equal(probe.streams[0]!.codec_name, 'h264');
  assert.equal(probe.streams[0]!.pix_fmt, 'yuv420p');
  assert.equal(probe.streams[0]!.width, 120);
  assert.equal(probe.streams[0]!.height, 80);
  assert.ok(Math.abs(Number(probe.format.duration) - 0.42) < 0.02, `duration ${probe.format.duration}`);

  const frames = await run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pkt_pts_time,pts_time', '-of', 'json', mp4]);
  const times = (JSON.parse(frames.stdout) as { frames: Array<{ pts_time?: string; pkt_pts_time?: string }> }).frames
    .map((frame) => Number(frame.pts_time ?? frame.pkt_pts_time));
  assert.deepEqual(times.map((t) => Math.round(t * 100) / 100), [0, 0.07, 0.14, 0.21, 0.28, 0.35]);
  assert.ok((await stat(mp4)).size < (await stat(gif)).size);
});

test('asset repair counts no HLS/DASH and no smaller rendition on a GIF as healthy', async () => {
  const { playbackUrlsToCheck, videoExpectsStreaming, videoRequiresPlaybackRendition } = await import('../src/repair/reconcileCanonicalAssets');
  assert.equal(videoExpectsStreaming({ presentation: 'gif' }), false);
  assert.equal(videoRequiresPlaybackRendition({ presentation: 'gif' }), false);
  assert.equal(videoExpectsStreaming({}), true);
  assert.equal(videoRequiresPlaybackRendition({}), true);
  // Nor has a copy of another server's video, unless one of our accounts holds the same file.
  assert.equal(videoRequiresPlaybackRendition({ ownerId: 'remote:tube.example' }), false);
  assert.equal(videoExpectsStreaming({ ownerId: 'remote:tube.example' }), false);
  assert.equal(videoRequiresPlaybackRendition({ ownerId: 'remote:tube.example', ownerIds: ['remote:tube.example', 'https://pod.example/ada'] }), true);
  // Renditions an older copy still lists are not looked for either: no repair would remake them.
  const variants = { playback: [{ url: 'https://media.example/360.mp4' }] } as never;
  assert.deepEqual(playbackUrlsToCheck({ ownerId: 'remote:tube.example', variants }), []);
  assert.deepEqual(playbackUrlsToCheck({ ownerId: 'https://pod.example/ada', variants }), ['https://media.example/360.mp4']);
});

test('a short video without sound is a GIF from another server; one with sound, or a long one, is a video', async () => {
  const { isSilentLoop } = await import('../src/processing/gifVideo');
  const make = async (name: string, seconds: number, sound: boolean) => {
    const file = path.join(tmpDir, name);
    await run('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=red:s=64x64:r=2:d=${seconds}`,
      ...(sound ? ['-f', 'lavfi', '-i', `sine=d=${seconds}`] : []), '-pix_fmt', 'yuv420p', file]);
    return file;
  };
  assert.equal(await isSilentLoop(await make('silent.mp4', 3, false)), true);
  assert.equal(await isSilentLoop(await make('sound.mp4', 3, true)), false);
  assert.equal(await isSilentLoop(await make('long.mp4', 90, false)), false);
  assert.equal(await isSilentLoop(path.join(tmpDir, 'missing.mp4')), false);
});
