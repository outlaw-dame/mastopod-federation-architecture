/**
 * Tells ActivityPods about a block, block-list or preferences change that
 * involves one of its accounts: POST {ACTIVITYPODS_URL}/api/internal/atproto-blocks/notify with
 * the internal bearer token (ACTIVITYPODS_TOKEN), like the other sidecar ->
 * ActivityPods internal calls.
 *
 * The Pod uses it to keep the owner's Settings "blocks" list in step with
 * their repo (a block or a block-list subscription made in an ATProto app),
 * to drop cached answers (a moderation list's members changed) and to follow
 * the owner's ATProto preferences (labelers).
 */

import { isSecureOrTrustedInternalUrl } from '../../utils/internalAuthority.js';
import type { AtBlockChangeNotifier, AtBlockNotice } from './AtBlockRelationService.js';

export const AT_BLOCK_NOTIFY_PATH = '/api/internal/atproto-blocks/notify';

export interface AtBlockPodNotifierConfig {
  activityPodsBaseUrl: string;
  bearerToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class AtBlockPodNotifier implements AtBlockChangeNotifier {
  private readonly endpointUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  public constructor(private readonly config: AtBlockPodNotifierConfig) {
    if (!config.bearerToken.trim()) {
      throw new Error('AtBlockPodNotifier requires a non-empty bearer token');
    }
    const base = new URL(config.activityPodsBaseUrl);
    if (!isSecureOrTrustedInternalUrl(base)) {
      throw new Error('AtBlockPodNotifier requires https unless ActivityPods is a trusted internal host');
    }
    this.endpointUrl = new URL(AT_BLOCK_NOTIFY_PATH, base).toString();
    this.timeoutMs = config.timeoutMs ?? 5_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async notify(event: AtBlockNotice): Promise<void> {
    const response = await this.fetchImpl(this.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.config.bearerToken}`,
      },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`ActivityPods refused the block notice (${response.status}): ${body.slice(0, 200)}`);
    }
  }
}
