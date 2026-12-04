/**
 * Which media workers a process runs. Each worker can still run as its own
 * process (npm run worker:<name>); `npm run worker:all` runs the ones listed
 * in MEDIA_WORKERS together, so a small deployment can use one process and a
 * larger one can split them across services without a code change.
 */
export const WORKER_MODULES = {
  ingest: './ingestWorker',
  fetch: './fetchWorker',
  'process-image': './processImageWorker',
  'process-video': './processVideoWorker',
  'rendition-video': './videoRenditionWorker',
  finalize: './finalizeWorker'
} as const;

export type WorkerName = keyof typeof WORKER_MODULES;

/** Parses MEDIA_WORKERS ("all" or a comma-separated list). Unknown or repeated names throw. */
export function selectWorkers(raw: string | undefined): WorkerName[] {
  const value = (raw ?? '').trim();
  if (value === '' || value === 'all') return Object.keys(WORKER_MODULES) as WorkerName[];
  const names = value.split(',').map((name) => name.trim()).filter(Boolean);
  if (names.length === 0) throw new Error('MEDIA_WORKERS lists no workers');
  const seen = new Set<string>();
  for (const name of names) {
    if (!Object.hasOwn(WORKER_MODULES, name)) {
      throw new Error(`MEDIA_WORKERS: unknown worker "${name}"; known: ${Object.keys(WORKER_MODULES).join(', ')}`);
    }
    if (seen.has(name)) throw new Error(`MEDIA_WORKERS: "${name}" is listed twice`);
    seen.add(name);
  }
  return names as WorkerName[];
}
