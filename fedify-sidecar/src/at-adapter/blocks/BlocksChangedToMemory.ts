/**
 * Tells Memory whose blocks changed, so that a block made in the Pod's Settings or in another app hides the two people
 * from each other in Memory at once. Only the account whose blocks changed is named, never whom it blocked: Memory
 * reads the blocks from the Pod itself, with that account's own session.
 *
 * On when posts are passed on to Memory (AtIngressToMemory), to the same server with the same secret.
 */
import type { MemoryApWebhookConfig } from '../../delivery/memory-ap-webhook-config.js';

const INGRESS_PATH = '/at/webhook/ingress';
const TIMEOUT_MS = 4_000;

export function blocksChangedToMemory(
  memoryAt: MemoryApWebhookConfig,
  fetchImpl: typeof fetch = fetch,
): ((canonicalAccountIds: string[]) => Promise<void>) | null {
  if (!memoryAt.enabled || !memoryAt.url.endsWith(INGRESS_PATH)) return null;
  const url = `${memoryAt.url.slice(0, -INGRESS_PATH.length)}/at/webhook/blocks-changed`;
  const { secret } = memoryAt;
  return async (accounts) => {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-secret': secret },
      body: JSON.stringify({ accounts }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw new Error(`Memory answered ${response.status}`);
  };
}
