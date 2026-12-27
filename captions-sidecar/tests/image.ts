/**
 * Tries the image as it is deployed (see captions-checks.yml): one English and one Japanese recording of FLEURS (Google,
 * CC BY 4.0) go in, and captions with their words have to come out, by both models and without saying the language.
 */
import { spawnSync } from 'node:child_process';
import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';

const token = process.argv[2]!;
const service = 'http://127.0.0.1:8790';
const headers = { authorization: `Bearer ${token}` };
const data = 'https://huggingface.co/datasets/google/fleurs/resolve/main/data';

async function get(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

/** The first recordings of a language's archive, which is read no further than that. */
async function* recordings(code: string): AsyncGenerator<{ name: string; wav: Buffer }> {
  const response = await get(`${data}/${code}/audio/dev.tar.gz`);
  const unpacked = Readable.fromWeb(response.body as never).on('error', () => {}).pipe(createGunzip());
  let held = Buffer.alloc(0);
  for await (const chunk of unpacked) {
    held = Buffer.concat([held, chunk as Buffer]);
    while (held.length >= 512) {
      const size = parseInt(held.toString('latin1', 124, 135), 8) || 0;
      const whole = 512 + Math.ceil(size / 512) * 512;
      if (held.length < whole) break;
      const name = held.toString('utf8', 0, 100).replace(/\0.*$/s, '');
      if (name.endsWith('.wav')) yield { name: name.split('/').pop()!, wav: held.subarray(512, 512 + size) };
      held = held.subarray(whole);
    }
  }
}

const threes = (text: string) => {
  const letters = [...text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')];
  return new Set(letters.slice(2).map((letter, index) => letters[index]! + letters[index + 1]! + letter));
};

for (let tries = 0; ; tries += 1) {
  if (await fetch(`${service}/health`).then((response) => response.ok, () => false)) break;
  if (tries > 60) throw new Error('The service did not start');
  await wait(500);
}
const refused = await fetch(`${service}/v1/captions`, { method: 'POST', body: Buffer.alloc(32_000) });
if (refused.status !== 401) throw new Error(`Without a token it answered ${refused.status}`);

for (const [code, language] of [['en_us', 'en'], ['ja_jp', 'ja']] as const) {
  const written = new Map((await (await get(`${data}/${code}/dev.tsv`)).text()).split('\n').map((line) => line.split('\t')).map((fields) => [fields[1], fields[2]]));
  for await (const { name, wav } of recordings(code)) {
    const expected = written.get(name);
    if (!expected) continue;
    const { stdout, status, stderr } = spawnSync('ffmpeg', ['-v', 'error', '-i', '-', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], { input: wav, maxBuffer: 1 << 28 });
    if (status !== 0) throw new Error(String(stderr));
    const started = performance.now();
    let job = await (await fetch(`${service}/v1/captions`, { method: 'POST', headers, body: stdout })).json() as Record<string, any>;
    while (job.status === 'waiting' || job.status === 'working') {
      await wait(500);
      job = await (await fetch(`${service}/v1/captions/${job.id}`, { headers })).json() as Record<string, any>;
    }
    const heard = threes(String(job.vtt).replace(/^.*-->.*$/gm, '').replace(/^WEBVTT/, ''));
    const wanted = [...threes(expected)];
    const share = wanted.filter((part) => heard.has(part)).length / wanted.length;
    console.log(JSON.stringify({ code, seconds: stdout.length / 32_000, tookSeconds: +((performance.now() - started) / 1000).toFixed(1), share: +share.toFixed(2), ...job }, null, 1));
    if (job.status !== 'done' || job.language !== language || share < 0.7) throw new Error(`${code}: not what was said`);
    break;
  }
}
process.exit(0);
