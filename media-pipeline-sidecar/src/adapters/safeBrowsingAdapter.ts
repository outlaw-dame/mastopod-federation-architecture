import type { SafetySignal, SafetySignalAdapter } from './safetySignals';
import { type LinkSafetyChecker, linkSafetyFromEnv } from './linkSafety';
import { RetryableMediaPipelineError } from '../utils/errorHandling';

/**
 * MEDIA PIPELINE RULE:
 * This service MUST NOT make moderation decisions.
 * Only emits raw safety signals.
 * Policy decisions are handled by MRF.
 *
 * Asks whether a media source URL is a page Google lists (malware, phishing,
 * unwanted software) by hash prefix only, through the same checker the
 * federation sidecar uses (linkSafety.ts): Safe Browsing v5 by default, Web
 * Risk with LINK_SAFETY_PROVIDER=web-risk. Off without an API key.
 */
export class SafeBrowsingAdapter implements SafetySignalAdapter {
  name = 'safe-browsing';
  private checker: LinkSafetyChecker | null | undefined;

  public constructor(checker?: LinkSafetyChecker | null) {
    this.checker = checker;
  }

  async execute(input: { url?: string; buffer?: Buffer; mimeType?: string }): Promise<SafetySignal | null> {
    const { url } = input;
    if (!url) return null;
    if (this.checker === undefined) this.checker = linkSafetyFromEnv(process.env);
    if (!this.checker) return null;

    const result = await this.checker.check(url);
    if (result.verdict === 'unknown' && result.reason === 'provider-error') {
      throw new RetryableMediaPipelineError({
        code: 'SAFE_BROWSING_TRANSIENT',
        message: 'Link safety provider did not answer'
      });
    }
    if (result.verdict === 'unknown') return null;

    return {
      source: 'safe-browsing',
      labels: result.verdict === 'unsafe' ? ['malicious-source'] : [],
      raw: { provider: this.checker.provider, verdict: result.verdict, threats: result.threats }
    };
  }
}
