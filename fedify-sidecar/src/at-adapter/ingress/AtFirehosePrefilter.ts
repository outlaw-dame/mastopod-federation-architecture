/**
 * Drops relay frames nobody here needs before they reach the broker.
 *
 * A relay sends every event on the network and has no server-side filter.
 * With the default relevance policy well over 99% of them are discarded, so
 * writing them all to the raw topic first costs disk, broker and CPU time for
 * nothing. The same policy is asked here, earlier; the verifier still asks it
 * again for every frame that is kept, and nothing is trusted because of this.
 *
 * It only ever errs towards keeping a frame:
 *  - a frame without a DID, or a failed lookup, is kept;
 *  - per-repo budgets are left to the verifier, which alone spends them;
 *  - a repo that had a frame kept stays kept for a while. An undone like can
 *    arrive before the like itself was verified and its author marked as
 *    interacting, and dropping that delete would leave the like in place.
 */
import { metrics } from '../../metrics/index.js';
import type { AtFirehoseEventType } from './AtIngressEvents.js';
import { hasLikeCreateOp, type RelayFeedCounts } from '../../discovery/RelayFeedCounts.js';
import { hasEngagementCreateOp, type RelayPostCounts } from '../../discovery/RelayPostCounts.js';
import type { LikedTogether } from '../../discovery/LikedTogether.js';
import type { RelayTagCounts } from '../../discovery/RelayTagCounts.js';
import type { RelayLinkCounts } from '../../discovery/RelayLinkCounts.js';
import type { RelayTagPosts } from '../../discovery/RelayTagPosts.js';
import { hasPostCreateOp } from './AtIngressRelevancePolicy.js';
import type { AtIngressRelevanceDecision, AtIngressRelevancePolicy } from './AtIngressRelevancePolicy.js';

const RECENT_TTL_MS = 60 * 60 * 1000;
const RECENT_MAX_REPOS = 50_000;

export interface PrefilterFrame {
  eventType: AtFirehoseEventType;
  did?: string | null;
  body: unknown;
}

export interface AtFirehosePrefilter {
  /** Looks the frame up. May run for many frames at once; never rejects. */
  classify(frame: PrefilterFrame): Promise<AtIngressRelevanceDecision | null>;
  /** Final answer. Called once per frame, in stream order. */
  shouldQueue(frame: PrefilterFrame, decision: AtIngressRelevanceDecision | null): boolean;
}

export class RelevanceAtFirehosePrefilter implements AtFirehosePrefilter {
  private readonly recent = new Map<string, number>();

  constructor(
    private readonly policy: AtIngressRelevancePolicy,
    private readonly now: () => number = Date.now,
    private readonly maxRecent = RECENT_MAX_REPOS,
    /** Counts the hashtags of every new post that passes, kept or not (discovery/RelayTagCounts). */
    private readonly tagCounts?: Pick<RelayTagCounts, 'observe'>,
    /** Counts who likes, reposts, answers and quotes what, for popular posts (discovery/RelayPostCounts). */
    private readonly postCounts?: Pick<RelayPostCounts, 'observe'>,
    /** Remembers where the newest posts of each hashtag are (discovery/RelayTagPosts). */
    private readonly tagPosts?: Pick<RelayTagPosts, 'observe'>,
    /** Counts who likes which feed, for trending feeds (discovery/RelayFeedCounts). */
    private readonly feedCounts?: Pick<RelayFeedCounts, 'observe'>,
    /** Counts who links to which web page, and remembers where those posts are (discovery/RelayLinkCounts). */
    private readonly links?: { counts: Pick<RelayLinkCounts, 'observe'>; posts: Pick<RelayTagPosts, 'observe'> },
    /** Finds videos the same people like, for Clips (discovery/LikedTogether). */
    private readonly likedTogether?: Pick<LikedTogether, 'observe'>,
  ) {}

  async classify(frame: PrefilterFrame): Promise<AtIngressRelevanceDecision | null> {
    if (!frame.did) return null;
    try {
      if ((this.tagCounts || this.postCounts || this.tagPosts || this.feedCounts || this.links || this.likedTogether) && frame.eventType === '#commit') {
        const body = frame.body as Record<string, unknown> | null;
        if ((this.tagCounts || this.tagPosts || this.links) && hasPostCreateOp(body?.['ops'])) {
          this.tagCounts?.observe(frame.did, body?.['blocks']);
          this.tagPosts?.observe(frame.did, body?.['blocks'], body?.['ops']);
          this.links?.counts.observe(frame.did, body?.['blocks']);
          this.links?.posts.observe(frame.did, body?.['blocks'], body?.['ops']);
        }
        if (this.postCounts && hasEngagementCreateOp(body?.['ops'])) this.postCounts.observe(frame.did, body?.['blocks']);
        if (this.feedCounts && hasLikeCreateOp(body?.['ops'])) this.feedCounts.observe(frame.did, body?.['blocks']);
        this.likedTogether?.observe(frame.did, body?.['blocks'], body?.['ops']);
      }
      return await this.policy.classifyFrame({
        eventType: frame.eventType, did: frame.did, body: frame.body, peek: true,
      });
    } catch {
      return null;
    }
  }

  shouldQueue(frame: PrefilterFrame, decision: AtIngressRelevanceDecision | null): boolean {
    if (!decision || !frame.did) {
      metrics.atFirehosePrefilter.inc({ outcome: 'kept_unclassified' });
      return true;
    }
    if (decision.relevant) {
      this.remember(frame.did);
      metrics.atFirehosePrefilter.inc({ outcome: 'kept' });
      return true;
    }
    // Echoes of repos hosted here are never needed.
    if (decision.reason !== 'locally_hosted_echo' && this.isRecent(frame.did)) {
      metrics.atFirehosePrefilter.inc({ outcome: 'kept_recent_repo' });
      return true;
    }
    metrics.atFirehosePrefilter.inc({ outcome: 'dropped' });
    // The verifier counts the frames that are kept.
    metrics.atIngressRelevanceDecisions.inc({
      relevant: 'false', scope: decision.scope, reason: decision.reason,
    });
    return false;
  }

  private remember(did: string): void {
    this.recent.delete(did);
    if (this.recent.size >= this.maxRecent) {
      const oldest = this.recent.keys().next().value;
      if (oldest !== undefined) this.recent.delete(oldest);
    }
    this.recent.set(did, this.now() + RECENT_TTL_MS);
  }

  private isRecent(did: string): boolean {
    const expiresAt = this.recent.get(did);
    if (expiresAt === undefined) return false;
    if (expiresAt > this.now()) return true;
    this.recent.delete(did);
    return false;
  }
}
