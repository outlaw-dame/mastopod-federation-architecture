import { config } from '../config/config';
import { appendWithAdmission } from './streamRetention';

/**
 * Bounded enqueue: refuses with REDIS_STREAM_AT_CAPACITY when the stream is
 * full instead of trimming pending or unread work (issue #144 / #152).
 */
export async function enqueue(stream: string, payload: Record<string, string>): Promise<void> {
  await appendWithAdmission(stream, payload, config.streamMaxLen);
}
