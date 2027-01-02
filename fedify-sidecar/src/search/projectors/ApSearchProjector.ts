/**
 * V6.5 Phase 5.25: Unified Public Indexing Addendum
 *
 * ApSearchProjector
 * Consumes: ap.firehose.v1, ap.tombstone.v1
 * Outputs: search.public.upsert.v1, search.public.delete.v1
 */

import {
  SearchPublicUpsertV1,
  SearchPublicDeleteV1,
  SearchPublicDeleteByAuthorV1,
  SearchAuthorUpsertV1,
  SearchAuthorDeleteV1,
} from '../events/SearchEvents.js';
import { IdentityAliasResolver } from '../identity/IdentityAliasResolver.js';
import { SearchDocIdStrategy } from '../identity/SearchDocIdStrategy.js';
import { readOriginEngagementCounts, type OriginEngagementCounts } from '../../federation/conversation-backfill/apRefs.js';
import { apContentSafety } from '../models/PublicContentSafety.js';
import { MAX_INDEXED_MEDIA_ITEMS, isMediaPost, mediaItemsFromActivityPub, ownMediaItem, pageOfPost } from '../models/PublicContentMedia.js';
import { EventPublisher } from '../../core-domain/events/CoreIdentityEvents.js';
import { extractHashtagsFromActivityPubTags, extractHashtagsFromText } from '../../utils/hashtags.js';
import {
  AS_PUBLIC,
  getSearchableBy,
  hasPublicSearchOptOut,
  isPublicSearchIndexable,
  isPublicHashtagDiscoverable,
  normalizePublicSearchConsent,
  resolvePublicSearchConsent,
} from '../../utils/searchConsent.js';
import { languageCodes } from '../../discovery/Languages.js';

function epochMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * When this version was sent: our Pods' own time for local posts, the time we
 * received it for remote ones. Tombstones carry the same clock (deletedAt).
 */
function observedAtOf(event: any): number | undefined {
  return epochMs(event.meta?.originFetch?.fetchedAt) ?? epochMs(event.streamTimestamp) ??
    epochMs(event.origin === 'local' ? event.publishedAt : event.receivedAt);
}

const withRemovalTime = (removedAt: number | undefined) => removedAt === undefined ? {} : { removedAt };

export class ApSearchProjector {
  /** Object types indexed from a Tier 2 hydrated relay Announce. */
  static readonly ANNOUNCE_OBJECT_TYPES: ReadonlySet<string> = new Set(['Note', 'Article', 'Page', 'Video', 'Audio']);

  constructor(
    private readonly identityResolver: IdentityAliasResolver,
    private readonly eventPublisher: EventPublisher
  ) {}

  /**
   * Process an ActivityPub Create Note event
   */
  async onApFirehoseEvent(event: any): Promise<void> {
    const activity = event.activity;
    if (!activity) return;

    if ((activity.type === 'Create' || activity.type === 'Update') && activity.object?.type === 'Person') {
      const actorUri = typeof activity.actor === 'string' ? activity.actor : activity.actor?.id;
      if (typeof actorUri !== 'string' || actorUri !== activity.object.id ||
          (event.actorUri !== undefined && event.actorUri !== actorUri)) return;
      await this.projectActor(activity.object, event.origin === 'local');
      return;
    }

    let object: any;
    let actorUri: string | undefined;
    let authorDocument: unknown;

    let originCounts: OriginEngagementCounts | null = null;
    if (activity.type === 'Create' || activity.type === 'Update') {
      object = activity.object;
      if (!object || typeof object !== 'object' || !ApSearchProjector.ANNOUNCE_OBJECT_TYPES.has(object.type)) return;
      actorUri = typeof activity.actor === 'string' ? activity.actor : activity.actor?.id;
      if (activity.type === 'Update') {
        // An edit counts only from the post's own author: the writer then
        // replaces the text and keeps first-seen time and presence.
        const attributedTo = Array.isArray(object.attributedTo) ? object.attributedTo[0] : object.attributedTo;
        const authorUri = typeof attributedTo === 'string' ? attributedTo : attributedTo?.id;
        if (!actorUri || authorUri !== actorUri) return;
      }
      // A remote server speaks only for posts on its own host: otherwise one
      // server could claim another's post id and take its search document.
      if (event.origin !== 'local' && !ApSearchProjector.sameHost(object.id, actorUri)) return;
      authorDocument = activity.actor && typeof activity.actor === 'object' ? activity.actor : undefined;
      const originFetch = event.meta?.originFetch;
      if (originFetch) {
        // A post Tier 2 read from its own server (conversation backfill):
        // only the verified form it describes is indexed.
        if (event.origin === 'local') return;
        if (typeof object.id !== 'string' || object.id !== originFetch.objectId) return;
        if (actorUri !== originFetch.authorUri) return;
        originCounts = originFetch.counts ?? null;
      } else if (event.origin !== 'local') {
        // Delivered by its author's server: the counts it states are the origin's.
        originCounts = readOriginEngagementCounts(object);
      }
    } else if (activity.type === 'Announce') {
      // A relay's Announce{object: URL} carries nothing to index. Tier 2
      // dereferences it from the object's origin, verifies it and inlines it
      // (meta.relayHydration). Only that verified form is indexed: an inline
      // object in an arbitrary remote Announce is the booster's claim about
      // someone else's post, so Tier 3 never trusts it on its own.
      const hydration = event.meta?.relayHydration;
      object = activity.object;
      if (!hydration || event.origin === 'local') return;
      if (!object || typeof object !== 'object' || !ApSearchProjector.ANNOUNCE_OBJECT_TYPES.has(object.type)) return;
      if (typeof object.id !== 'string' || object.id !== hydration.objectId) return;
      // The author is the object's (verified) attributedTo, never the relay.
      actorUri = typeof hydration.authorUri === 'string' ? hydration.authorUri : undefined;
      const attributedTo = Array.isArray(object.attributedTo) ? object.attributedTo[0] : object.attributedTo;
      authorDocument = attributedTo && typeof attributedTo === 'object' ? attributedTo : undefined;
    } else {
      return;
    }

    if (!actorUri) return;

    const objectUri = typeof object.id === 'string' ? object.id : undefined;
    if (!objectUri) return;

    const searchConsent =
      normalizePublicSearchConsent(event.meta?.searchConsent) ??
      resolvePublicSearchConsent(object, { attributedToActor: authorDocument as any });

    // The object's own public addressing and explicit consent are required.
    // Provider exclusions and opt-out tags are independent vetoes; an account's
    // indexable: false yields to the post's own searchableBy (FEP-268d).
    const postDecides = searchConsent.source === 'object_searchableBy';
    const objectSearchableBy = getSearchableBy(object);
    const metadataRestrictsObject = searchConsent.objectSearchableBy.length > 0 &&
      !searchConsent.objectSearchableBy.includes(AS_PUBLIC);
    const directObjectRestriction = objectSearchableBy.length > 0 && !objectSearchableBy.includes(AS_PUBLIC);
    const shouldIndex = event.meta?.isPublicIndexable !== false &&
      (!event.meta?.visibility || event.meta.visibility === 'public') &&
      !metadataRestrictsObject && !directObjectRestriction &&
      !hasPublicSearchOptOut(authorDocument, { ignoreIndexable: postDecides }) &&
      isPublicSearchIndexable(object, { consent: searchConsent });

    // As on Mastodon, an author who is out of search can still be found by the
    // hashtags they put on a fully public post, and by nothing else in it.
    const tags = this.extractTags(object.tag, object.content);
    const hashtagOnly = !shouldIndex && tags !== undefined &&
      (!event.meta?.visibility || event.meta.visibility === 'public') &&
      !metadataRestrictsObject && !directObjectRestriction &&
      !hasPublicSearchOptOut(authorDocument, { ignoreIndexable: true }) &&
      isPublicHashtagDiscoverable(object, searchConsent);

    if (!shouldIndex && !hashtagOnly) {
      // An authenticated author's edit may withdraw search consent or public
      // visibility. An ignored edit would leave the previous text searchable.
      // Creates and relay copies remain no-ops when they lack consent.
      // Not knowing the author's choice (their profile could not be read) is
      // not a withdrawal: the post stays as it was indexed. Our own Pods
      // always state it, so for a local post silence means the read failed.
      const consentUnknown = (searchConsent.unresolved === true || (event.origin === 'local' && !searchConsent.explicitlySet)) &&
        isPublicSearchIndexable(object, { consent: { ...searchConsent, isPublic: true, explicitlySet: true } }) &&
        !metadataRestrictsObject && !directObjectRestriction;
      if (activity.type === 'Update' && !consentUnknown &&
          (event.actorUri === undefined || event.actorUri === actorUri)) {
        const withdrawal: SearchPublicDeleteV1 = {
          stableDocId: SearchDocIdStrategy.forRemoteAp(objectUri),
          reason: 'search_consent_revoked',
          deleteMode: 'hard',
          deletedAt: new Date().toISOString(),
          ...withRemovalTime(observedAtOf(event)),
          apOwner: { objectUri, actorUri },
        };
        await this.eventPublisher.publish('search.public.delete.v1', withdrawal as any);
      }
      return;
    }

    // Resolve identity
    const identity = await this.identityResolver.resolveByApUri(actorUri);
    const observedAt = observedAtOf(event);

    // Determine stable ID
    const isLocal = event.origin === 'local';
    // A post written in an ATProto app is one document with its ATProto side, which is filed under the alias's id.
    const atRefId = isLocal ? event.meta?.protocolBridge?.object?.canonicalRefId : undefined;
    const canonicalContentId = typeof atRefId === 'string' && atRefId ? atRefId : objectUri;
    const stableDocId = isLocal && identity.canonicalId
      ? SearchDocIdStrategy.forLocal(canonicalContentId)
      : SearchDocIdStrategy.forRemoteAp(objectUri);

    // Strip HTML from content
    const text = this.stripHtml(object.content || '');

    // Extract media
    const attachments = Array.isArray(object.attachment) ? object.attachment : (object.attachment ? [object.attachment] : []);
    // A PeerTube video or a Funkwhale sound is itself the media.
    const itself = isMediaPost(object);
    const mediaCount = attachments.length + (itself ? 1 : 0);
    const own = itself ? ownMediaItem(object) : null;
    const page = pageOfPost(object);

    // Extract reply
    const inReplyTo = typeof object.inReplyTo === 'string' ? object.inReplyTo : object.inReplyTo?.id;
    const quoteUrl = this.extractQuoteUrl(object);
    const relations = inReplyTo || quoteUrl ? {
      ...(inReplyTo ? {
        replyToStableId: isLocal
          ? SearchDocIdStrategy.forLocal(inReplyTo)
          : SearchDocIdStrategy.forRemoteAp(inReplyTo)
      } : {}),
      ...(quoteUrl ? {
        quoteOfStableId: isLocal
          ? SearchDocIdStrategy.forLocal(quoteUrl)
          : SearchDocIdStrategy.forRemoteAp(quoteUrl)
      } : {}),
    } : undefined;

    const upsert: SearchPublicUpsertV1 = {
      upsertKind: 'full',
      stableDocId,
      canonicalContentId: isLocal ? canonicalContentId : undefined,
      protocolSource: 'ap',
      sourceKind: isLocal ? 'local' : 'remote',
      ap: {
        objectUri,
        activityUri: activity.id
      },
      author: {
        canonicalId: identity.canonicalId,
        apUri: actorUri,
        did: identity.atDid,
        handle: identity.atHandle
      },
      content: {
        text,
        ...(object.type === 'Article' || object.type === 'Page' || itself ? { kind: 'article' as const } : {}),
        ...(typeof object.name === 'string' && object.name.trim() ? { title: this.stripHtml(object.name).slice(0, 500) } : {}),
        ...(typeof object.summary === 'string' && object.summary.trim() ? { summary: this.stripHtml(object.summary).slice(0, 2048) } : {}),
        ...(page ? { url: page } : {}),
        sourceSafety: apContentSafety(object),
        createdAt: object.published || activity.published || new Date().toISOString(),
        langs: object.contentMap ? languageCodes(Object.keys(object.contentMap)) : undefined,
        tags
      },
      relations,
      ...(observedAt !== undefined ? { observedAt } : {}),
      // What Tier 2 read from the post's server says when it was read, not when it was written.
      ...(activity.type !== 'Announce' && !event.meta?.originFetch
        ? { authorSent: activity.type === 'Update' ? 'edit' as const : 'create' as const }
        : {}),
      searchableByPost: postDecides && shouldIndex,
      hashtagOnly,
      ...(hashtagOnly && activity.type === 'Update' && (event.actorUri === undefined || event.actorUri === actorUri)
        ? { searchWithdrawn: true }
        : {}),
      ...(originCounts ? { engagement: originCounts } : {}),
      media: {
        hasMedia: mediaCount > 0,
        mediaCount,
        items: [...(own ? [own] : []), ...mediaItemsFromActivityPub(object.attachment)].slice(0, MAX_INDEXED_MEDIA_ITEMS)
      },
      indexedAt: new Date().toISOString()
    };

    await this.eventPublisher.publish('search.public.upsert.v1', upsert as any);
  }

  /**
   * Process an ActivityPub Delete/Tombstone event
   */
  async onApTombstoneEvent(event: any): Promise<void> {
    const objectUri = event.objectId;
    if (!objectUri) return;

    if (event.reason === 'made_private') {
      // Hard, and bound to the author: a soft delete would keep the post out
      // of search for good, even after its author makes it public again.
      if (typeof event.actorUri !== 'string') return;
      const withdrawal: SearchPublicDeleteV1 = {
        stableDocId: SearchDocIdStrategy.forRemoteAp(objectUri),
        reason: 'visibility_narrowed',
        deleteMode: 'hard',
        deletedAt: new Date().toISOString(),
        ...withRemovalTime(epochMs(event.deletedAt)),
        apOwner: { objectUri, actorUri: event.actorUri },
      };
      await this.eventPublisher.publish('search.public.delete.v1', withdrawal as any);
      return;
    }

    const isLocal = event.origin === 'local';
    
    // We don't know the canonical ID here easily without a lookup,
    // so we emit with the AP-based stable ID. The IndexWriter will need to handle this.
    const stableDocId = SearchDocIdStrategy.forRemoteAp(objectUri);

    // A tombstone without its sender can't be checked against the post's
    // author, so it removes nothing.
    if (typeof event.actorUri !== 'string' || event.actorUri.length === 0) return;

    const del: SearchPublicDeleteV1 = {
      stableDocId,
      reason: 'ap_tombstone',
      deleteMode: 'soft',
      deletedAt: new Date().toISOString(),
      ...withRemovalTime(epochMs(event.deletedAt)),
      apDeleter: event.actorUri,
    };

    await this.eventPublisher.publish('search.public.delete.v1', del as any);
  }

  private async projectActor(actor: any, isLocal: boolean): Promise<void> {
    const apUri = actor.id;
    if (!apUri) return;

    const stableAuthorId = await SearchDocIdStrategy.forRemoteAp(apUri);
    
    // Try to resolve canonical ID if known
    const identity = await this.identityResolver.resolveByApUri(apUri);
    const actorConsent = resolvePublicSearchConsent({}, { attributedToActor: actor });

    const upsert: SearchAuthorUpsertV1 = {
      stableAuthorId: identity.canonicalId || stableAuthorId,
      canonicalAccountId: identity.canonicalId,
      protocolSource: 'ap',
      sourceKind: isLocal ? 'local' : 'remote',
      apUri,
      displayName: actor.name,
      summaryText: actor.summary ? this.stripHtml(actor.summary) : undefined,
      handle: actor.preferredUsername,
      searchConsent: {
        publicSearchable: actorConsent.isPublic,
        explicitlySet: actorConsent.explicitlySet,
        source: actorConsent.source === 'object_searchableBy' ? 'none' : actorConsent.source,
        searchableBy: actorConsent.actorSearchableBy.length > 0 ? actorConsent.actorSearchableBy : undefined,
        indexable: actorConsent.actorIndexable,
      },
      updatedAt: new Date().toISOString()
    };

    // Account discovery and full-text post eligibility are separate. The
    // local opt-out convention is also a veto on indexing the profile itself.
    if (actorConsent.policyOptOut === true || actorConsent.actorDiscoverable === false) {
      const deletion: SearchAuthorDeleteV1 = {
        stableAuthorId: upsert.stableAuthorId, reason: 'search_consent_revoked',
        deleteMode: 'hard', deletedAt: new Date().toISOString(),
      };
      await this.eventPublisher.publish('search.author.delete.v1', deletion as any);
    } else {
      await this.eventPublisher.publish('search.author.upsert.v1', upsert as any);
    }

    if (!actorConsent.isPublic) {
      const deleteByAuthor: SearchPublicDeleteByAuthorV1 = {
        author: {
          canonicalId: identity.canonicalId,
          apUri,
          did: identity.atDid,
          // A mutable display handle is not an authority for bulk removal.
        },
        // Turning account search off leaves posts marked searchable on their
        // own, and hashtagged posts to be found by hashtag; an opt-out tag or noindex on the profile removes everything.
        keepSearchableByPost: !hasPublicSearchOptOut(actor, { ignoreIndexable: true }),
        keepHashtagged: !hasPublicSearchOptOut(actor, { ignoreIndexable: true }),
        reason: 'search_consent_revoked',
        deleteMode: 'hard',
        deletedAt: new Date().toISOString(),
      };

      await this.eventPublisher.publish('search.public.delete-by-author.v1', deleteByAuthor as any);
    }
  }

  private stripHtml(html: string): string {
    return html.replace(/<[^>]*>?/gm, '').trim();
  }

  private extractTags(tags: any, content?: string): string[] | undefined {
    const fromTags = extractHashtagsFromActivityPubTags(tags);
    const fromContent = typeof content === 'string'
      ? extractHashtagsFromText(this.stripHtml(content))
      : [];

    const hashtags = Array.from(new Set([...fromTags, ...fromContent]));

    return hashtags.length > 0 ? hashtags : undefined;
  }

  private static sameHost(objectId: unknown, actorUri: unknown): boolean {
    if (typeof objectId !== 'string' || typeof actorUri !== 'string') return false;
    try {
      return new URL(objectId).host.toLowerCase() === new URL(actorUri).host.toLowerCase();
    } catch {
      return false;
    }
  }

  private extractQuoteUrl(object: any): string | undefined {
    // FEP-044f `quote`, then the older forms and Misskey's.
    const raw = object?.quote ?? object?.quoteUrl ?? object?.quoteUri ?? object?.quoteURI ?? object?._misskey_quote;
    if (typeof raw === 'string') {
      return raw;
    }
    if (raw && typeof raw === 'object' && typeof raw.id === 'string') {
      return raw.id;
    }
    if (raw && typeof raw === 'object' && typeof raw.href === 'string') {
      return raw.href;
    }
    return undefined;
  }

}
