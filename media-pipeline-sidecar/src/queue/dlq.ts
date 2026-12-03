import { MediaStreams } from '../contracts/MediaStreams';
import { config } from '../config/config';
import { appendWithAdmission } from './streamRetention';

/**
 * Dead letters are kept for review and never trimmed. A full DLQ refuses the
 * write; the worker then leaves the source pending instead of dropping it.
 */
export async function pushToDlq(payload: Record<string, string>): Promise<void> {
  await appendWithAdmission(MediaStreams.DLQ, payload, config.dlqMaxLen);
}
