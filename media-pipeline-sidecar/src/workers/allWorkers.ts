import { logger } from '../logger';
import { mediaFederationBlocks } from '../remote/federationBlocks';
import { checkVisualReview } from '../processing/localVisualReview';
import { WORKER_MODULES, selectWorkers } from './workerSelection';
import { objectStoreSettingsShape } from '../storage/credentialShape';

/**
 * Runs several media workers in one process: MEDIA_WORKERS=all (default) or a
 * comma-separated list such as "ingest,fetch,process-image,finalize".
 * Each worker keeps its own Redis connection for blocking reads, so they don't
 * wait on each other. A worker that fails to start ends the process, so the
 * platform restarts it rather than leaving some queues silently unserved.
 */
const workers = selectWorkers(process.env.MEDIA_WORKERS);
logger.info({ workers }, 'media-workers-starting');
// Lengths and character classes only, never the keys: an R2 key pair that R2
// refuses with SignatureDoesNotMatch shows up here as the wrong shape.
logger.info(objectStoreSettingsShape(), 'object-store-settings-shape');
// Before the first file is fetched, and so that a missing list shows in the log at every start.
await mediaFederationBlocks().fresh();
// The workers don't wait for it: media that can't be reviewed still goes on, marked as such.
if (workers.some((name) => name === 'process-image' || name === 'process-video')) void checkVisualReview();
for (const name of workers) {
  // Each module starts its worker loop when imported.
  await import(WORKER_MODULES[name]);
}
