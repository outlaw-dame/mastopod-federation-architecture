import type { SafetySignal, SafetySignalAdapter } from './safetySignals';
import { type LinkSafetyChecker, linkSafetyFromEnv } from './linkSafety';
import { RetryableMediaPipelineError } from '../utils/errorHandling';
import { retryAsync } from '../utils/retry';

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
  private readonly retries: number;

  public constructor(checker?: LinkSafetyChecker | null, options: { retries?: number } = {}) {
    this.checker = checker;
    this.retries = options.retries ?? 2;
  }

  async execute(input: { url?: string; buffer?: Buffer; mimeType?: string }): Promise<SafetySignal | null> {
    const { url } = input;
    if (!url) return null;
    if (this.checker === undefined) this.checker = linkSafetyFromEnv(process.env);
    if (!this.checker) return null;

    const checker = this.checker;
    // A brief provider failure is retried here, as before: the safety-adapter
    // runner treats a thrown error as "no signal" and the media moves on, so
    // this is the only retry the check gets.
    const result = await retryAsync(
      async () => {
        const answer = await checker.check(url);
        if (answer.verdict === 'unknown' && answer.reason === 'provider-error') {
          throw new RetryableMediaPipelineError({
            code: 'SAFE_BROWSING_TRANSIENT',
            message: 'Link safety provider did not answer'
          });
        }
        return answer;
      },
      {
        retries: this.retries,
        baseDelayMs: 300,
        maxDelayMs: 2000,
        shouldRetry: (error) => error instanceof RetryableMediaPipelineError
      }
    );
    if (result.verdict === 'unknown') return null;
    // The offline provider is a separate, unqualified review source; do
    // not relabel it as Google's trusted media-blocking evidence.
    if (checker.provider === 'local-phishing') return result.verdict === 'unsafe' ? {
      source: 'local-phishing-review-v1', labels: ['review-phishing-source'],
      raw: { provider: checker.provider, verdict: result.verdict, threats: result.threats }
    } : null;

    return {
      source: 'safe-browsing',
      labels: result.verdict === 'unsafe' ? ['malicious-source'] : [],
      raw: { provider: this.checker.provider, verdict: result.verdict, threats: result.threats }
    };
  }
}
