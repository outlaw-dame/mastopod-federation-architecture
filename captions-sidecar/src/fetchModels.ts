/**
 * Fetches the models of models.json into a folder, for the image. Each is pinned to a revision and checked against its
 * sha256, so an image never holds a file that someone changed since. Usage: node src/fetchModels.ts <folder>
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

interface Model { path: string; sha256: string; url?: string; repo?: string; file?: string; revision?: string }

const TRIES = 3;
const folder = process.argv[2];
if (!folder) throw new Error('Say which folder the models go in');
const models = JSON.parse(await readFile(new URL('../models.json', import.meta.url), 'utf8')) as Model[];

async function fetchModel(model: Model, to: string): Promise<{ digest: string; commit: string | null }> {
  const response = await fetch(model.url ?? `https://huggingface.co/${model.repo}/resolve/${model.revision}/${model.file}`);
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
  const hash = createHash('sha256');
  const counted = new Transform({ transform(chunk: Buffer, _encoding, done) { hash.update(chunk); done(null, chunk); } });
  await pipeline(Readable.fromWeb(response.body as never), counted, createWriteStream(to));
  return { digest: hash.digest('hex'), commit: response.headers.get('x-repo-commit') };
}

let wrong = 0;
for (const model of models) {
  const to = path.join(folder, model.path);
  await mkdir(path.dirname(to), { recursive: true });
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { digest, commit } = await fetchModel(model, to);
      if (digest !== model.sha256) {
        wrong += 1;
        await rm(to, { force: true });
        console.error(`${model.path}: sha256 ${digest}, not ${model.sha256 || 'pinned'}${commit ? `, at ${commit}` : ''}`);
      } else console.log(`${model.path}: right`);
      break;
    } catch (error) {
      if (attempt >= TRIES) throw error;
      console.error(`${model.path}: ${error instanceof Error ? error.message : String(error)}, trying again`);
      await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
    }
  }
}
if (wrong > 0) process.exit(1);
