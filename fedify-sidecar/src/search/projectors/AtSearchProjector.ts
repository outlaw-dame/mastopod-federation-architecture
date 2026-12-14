/**
 * V6.5 Phase 5.25: Unified Public Indexing Addendum
 *
 * AtSearchProjector
 * Consumes: at.commit.v1 (local), at.ingress.v1 (remote verified)
 * Outputs: search.public.upsert.v1, search.public.delete.v1
 */

import type {
  SearchPublicUpsertV1,
  SearchPublicDeleteV1,
  SearchPublicDeleteByAuthorV1,
  SearchAuthorUpsertV1,
} from '../events/SearchEvents.js';
import { IdentityAliasResolver } from '../identity/IdentityAliasResolver.js';
import { SearchDocIdStrategy } from '../identity/SearchDocIdStrategy.js';
import { atContentSafety } from '../models/PublicContentSafety.js';
import { mediaItemsFromAtprotoPost, mediaItemsFromStandardSiteDocument } from '../models/PublicContentMedia.js';
import { EventPublisher } from '../../core-domain/events/CoreIdentityEvents.js';
import { AtCommitV1 } from '../../at-adapter/events/AtRepoEvents.js';
import type { AtIngressEvent } from '../../at-adapter/ingress/AtIngressEvents.js';
import { extractAtprotoTagsFromFacets, extractAtprotoTagsFromRecordTags } from '../../utils/hashtags.js';
import { extractEmojisFromText } from '../../utils/emojis.js';
import { bridgyOriginalUrlOf } from '../aliases/BridgedCopy.js';
import {
  STANDARD_SITE_DOCUMENT,
  STANDARD_SITE_PUBLICATION,
  LEAFLET_PUBLICATION,
  LEGACY_LONG_FORM_DOCUMENTS,
  readLeafletPublication,
  readLegacyLongForm,
  readStandardSiteDocument,
  readStandardSitePublication,
  standardSiteDocumentUrl,
  type StandardSitePublicationFetcher,
  type StandardSitePublicationStore,
} from './StandardSiteProjection.js';

/**
 * Self-label that asks for an account's or a post's content not to be shown
 * to logged-out viewers. Public search is a logged-out surface, so such
 * content is not indexed (the ATProto counterpart of the FEP-268d
 * searchableBy/indexable consent the AP projector honours).
 */
export const AT_NO_UNAUTHENTICATED_LABEL = '!no-unauthenticated';

const POST_COLLECTION = 'app.bsky.feed.post';
const PROFILE_COLLECTION = 'app.bsky.actor.profile';

/**
 * Remembers which ATProto accounts opted out of logged-out visibility via a
 * profile self-label, so their later posts are skipped as well.
 */
export interface AtSearchConsentStore {
  isOptedOut(did: string): Promise<boolean>;
  setOptedOut(did: string, optedOut: boolean): Promise<void>;
}

export class InMemoryAtSearchConsentStore implements AtSearchConsentStore {
  private readonly optedOut = new Map<string, true>();
  constructor(private readonly maxEntries = 100_000) {}
  async isOptedOut(did: string): Promise<boolean> { return this.optedOut.has(did); }
  async setOptedOut(did: string, optedOut: boolean): Promise<void> {
    this.optedOut.delete(did);
    if (!optedOut) return;
    if (this.optedOut.size >= this.maxEntries) {
      const oldest = this.optedOut.keys().next().value;
      if (oldest !== undefined) this.optedOut.delete(oldest);
    }
    this.optedOut.set(did, true);
  }
}

export function hasAtSelfLabel(record: unknown, label: string): boolean {
  if (!record || typeof record !== 'object') return false;
  const labels = (record as Record<string, unknown>)['labels'];
  if (!labels || typeof labels !== 'object') return false;
  const values = (labels as Record<string, unknown>)['values'];
  if (!Array.isArray(values)) return false;
  return values.some((entry) =>
    entry && typeof entry === 'object' && (entry as Record<string, unknown>)['val'] === label);
}

type AtCommitOp = AtCommitV1['ops'][number];

export class AtSearchProjector {
  constructor(
    private readonly identityResolver: IdentityAliasResolver,
    private readonly eventPublisher: EventPublisher,
    private readonly consentStore?: AtSearchConsentStore,
    private readonly publicationStore?: StandardSitePublicationStore,
    private readonly publicationFetcher?: StandardSitePublicationFetcher,
  ) {}

  /**
   * The publication's url and discovery preference: from what we saw on the
   * firehose, else from the author's PDS (remembered either way).
   */
  private async lookupPublication(uri: string) {
    const known = await this.publicationStore?.get(uri) ?? null;
    if (known || !this.publicationFetcher || !this.publicationStore) return known;
    if (await this.publicationStore.isMarkedMissing?.(uri)) return null;
    const fetched = await this.publicationFetcher.fetch(uri);
    if (fetched === 'missing') {
      await this.publicationStore.markMissing?.(uri);
      return null;
    }
    if (fetched) await this.publicationStore.set(uri, fetched);
    return fetched;
  }

  /**
   * Process a verified remote event from at.ingress.v1 (relay intake or
   * Jetstream). Commits become post/profile projections; a deleted or taken
   * down account is removed from public search.
   */
  async onAtIngressEvent(event: AtIngressEvent): Promise<void> {
    if (!event || typeof event.did !== 'string' || !event.did.startsWith('did:')) return;

    if (event.eventType === '#commit' && event.commit) {
      const commit = event.commit;
      await this.onAtCommitEvent({
        did: event.did,
        canonicalAccountId: '',
        rev: commit.rev,
        commitCid: '',
        prevCommitCid: null,
        repoVersion: 3,
        ops: [{
          action: commit.operation,
          collection: commit.collection,
          rkey: commit.rkey,
          uri: `at://${event.did}/${commit.collection}/${commit.rkey}`,
          ...(commit.cid ? { cid: commit.cid } : {}),
          record: commit.record ?? null,
        }],
        emittedAt: event.verifiedAt,
      }, 'remote', commit.engagement ? { engagement: commit.engagement } : undefined);
      return;
    }

    if (event.eventType === '#account' && event.account && event.account.active === false &&
        (event.account.status === 'deleted' || event.account.status === 'takendown')) {
      const deleteByAuthor: SearchPublicDeleteByAuthorV1 = {
        author: { did: event.did },
        reason: event.account.status === 'deleted' ? 'account_deactivated' : 'moderation',
        deleteMode: 'hard',
        deletedAt: event.verifiedAt || new Date().toISOString(),
      };
      await this.eventPublisher.publish('search.public.delete-by-author.v1', deleteByAuthor as any);
      return;
    }

    if (event.eventType === '#identity' && typeof event.identity?.handle === 'string' && event.identity.handle) {
      if (await this.consentStore?.isOptedOut(event.did)) return;
      const identity = await this.identityResolver.resolveByAtDid(event.did);
      const upsert: SearchAuthorUpsertV1 = {
        stableAuthorId: identity.canonicalId || SearchDocIdStrategy.forRemoteAt(event.did),
        canonicalAccountId: identity.canonicalId,
        protocolSource: 'at',
        sourceKind: 'remote',
        did: event.did,
        handle: event.identity.handle,
        updatedAt: event.verifiedAt || new Date().toISOString(),
      };
      await this.eventPublisher.publish('search.author.upsert.v1', upsert as any);
    }
  }

  /**
   * Process an ATProto Commit event (local or remote)
   */
  async onAtCommitEvent(
    event: AtCommitV1,
    sourceKind: 'local' | 'remote',
    extra?: { engagement?: { likeCount?: number; repostCount?: number; replyCount?: number } },
  ): Promise<void> {
    const did = event.did;
    
    // Resolve identity
    const identity = await this.identityResolver.resolveByAtDid(did);

    for (const op of event.ops) {
      if (op.collection === PROFILE_COLLECTION) {
        await this.projectProfile(did, op, identity, sourceKind, event.emittedAt);
        continue;
      }

      if (op.collection === STANDARD_SITE_PUBLICATION || op.collection === LEAFLET_PUBLICATION) {
        await this.projectStandardSitePublication(did, op);
        continue;
      }
      if (LEGACY_LONG_FORM_DOCUMENTS.has(op.collection)) {
        await this.projectLegacyLongForm(did, op, identity, sourceKind, event.emittedAt);
        continue;
      }
      if (op.collection === STANDARD_SITE_DOCUMENT) {
        await this.projectStandardSiteDocument(did, op, identity, sourceKind, event.emittedAt);
        continue;
      }

      // Otherwise only index app.bsky.feed.post
      if (op.collection !== POST_COLLECTION) continue;

      const atUri = op.uri || `at://${did}/${op.collection}/${op.rkey}`;
      // Local content is keyed by its canonical id so the AT and AP copies of
      // a dual-published post merge into one document. An rkey is not a
      // canonical id (rkeys repeat across repos), so it is never used as one.
      const canonicalRefId = sourceKind === 'local' && typeof op.canonicalRefId === 'string' && op.canonicalRefId
        ? op.canonicalRefId
        : undefined;

      if (op.action === 'delete') {
        const stableDocId = canonicalRefId
          ? SearchDocIdStrategy.forLocal(canonicalRefId)
          : SearchDocIdStrategy.forRemoteAt(atUri);

        const del: SearchPublicDeleteV1 = {
          stableDocId,
          reason: 'at_delete',
          deleteMode: 'soft',
          deletedAt: event.emittedAt || new Date().toISOString()
        };

        await this.eventPublisher.publish('search.public.delete.v1', del as any);
        continue;
      }

      // For create/update, we need the record
      // In a real implementation, the record might be in the event or we'd need to fetch it.
      // For Phase 5.25, we assume the record is attached to the op (like in AtRepoOpV1)
      // or we simulate it.
      const record: any = (op as any).record;
      if (!record || typeof record !== 'object') continue;

      // Search consent: a post or account self-labelled for logged-in viewers
      // only stays out of public search; an edit adding the label removes it.
      if (hasAtSelfLabel(record, AT_NO_UNAUTHENTICATED_LABEL) ||
          (await this.consentStore?.isOptedOut(did))) {
        if (op.action === 'update') {
          const del: SearchPublicDeleteV1 = {
            stableDocId: canonicalRefId
              ? SearchDocIdStrategy.forLocal(canonicalRefId)
              : SearchDocIdStrategy.forRemoteAt(atUri),
            reason: 'search_consent_revoked',
            deleteMode: 'hard',
            deletedAt: new Date().toISOString(),
          };
          await this.eventPublisher.publish('search.public.delete.v1', del as any);
        }
        continue;
      }

      const stableDocId = canonicalRefId
        ? SearchDocIdStrategy.forLocal(canonicalRefId)
        : SearchDocIdStrategy.forRemoteAt(atUri);

      // Extract media
      let mediaCount = 0;
      if (record.embed) {
        if (record.embed.$type === 'app.bsky.embed.images' && record.embed.images) {
          mediaCount = record.embed.images.length;
        } else if (record.embed.$type === 'app.bsky.embed.video') {
          mediaCount = 1;
        } else if (record.embed.$type === 'app.bsky.embed.recordWithMedia' && record.embed.media) {
          if (record.embed.media.$type === 'app.bsky.embed.images' && record.embed.media.images) {
            mediaCount = record.embed.media.images.length;
          } else if (record.embed.media.$type === 'app.bsky.embed.video') {
            mediaCount = 1;
          }
        }
      }

      // ATProto hashtags can come from facets and post.tags.
      const tagsFromFacets = extractAtprotoTagsFromFacets(record.facets);
      const tagsFromRecord = extractAtprotoTagsFromRecordTags(record.tags);
      const tags = Array.from(new Set([...tagsFromFacets, ...tagsFromRecord]));
      const emojis = extractEmojisFromText(record.text || '');
      const replyToStableId = typeof record.reply?.parent?.uri === 'string'
        ? SearchDocIdStrategy.forRemoteAt(record.reply.parent.uri)
        : undefined;
      const quoteUri = extractQuotedAtUri(record.embed);
      const quoteOfStableId = quoteUri ? SearchDocIdStrategy.forRemoteAt(quoteUri) : undefined;
      const relations = replyToStableId || quoteOfStableId
        ? {
            ...(replyToStableId ? { replyToStableId } : {}),
            ...(quoteOfStableId ? { quoteOfStableId } : {}),
          }
        : undefined;

      const upsert: SearchPublicUpsertV1 = {
        stableDocId,
        upsertKind: 'full',
        canonicalContentId: canonicalRefId,
        protocolSource: 'at',
        sourceKind,
        at: {
          uri: atUri,
          cid: op.cid,
          did
        },
        author: {
          canonicalId: identity.canonicalId,
          apUri: identity.apUri,
          did,
          handle: identity.atHandle
        },
        content: {
          text: record.text || '',
          sourceSafety: atContentSafety(record),
          createdAt: record.createdAt || event.emittedAt || new Date().toISOString(),
          langs: record.langs,
          tags: tags.length > 0 ? tags : undefined,
          emojis: emojis.length > 0 ? emojis : undefined
        },
        relations,
        ...(bridgyOriginalUrlOf(record) ? { bridge: { originalUrl: bridgyOriginalUrlOf(record) } } : {}),
        ...(extra?.engagement ? {
          engagement: {
            ...(extra.engagement.likeCount !== undefined ? { likeCount: extra.engagement.likeCount } : {}),
            ...(extra.engagement.repostCount !== undefined ? { repostCount: extra.engagement.repostCount } : {}),
            ...(extra.engagement.replyCount !== undefined ? { replyCount: extra.engagement.replyCount } : {}),
          },
        } : {}),
        media: {
          hasMedia: mediaCount > 0,
          mediaCount,
          items: mediaItemsFromAtprotoPost(did, record)
        },
        indexedAt: new Date().toISOString()
      };

      await this.eventPublisher.publish('search.public.upsert.v1', upsert as any);
    }
  }

  private async projectStandardSitePublication(did: string, op: AtCommitOp): Promise<void> {
    const uri = op.uri || `at://${did}/${op.collection}/${op.rkey}`;
    const read = op.collection === LEAFLET_PUBLICATION ? readLeafletPublication : readStandardSitePublication;
    const info = op.action === 'delete' ? null : read((op as any).record);
    if (info) await this.publicationStore?.set(uri, info);
    else await this.publicationStore?.delete(uri);
    // Gone, unreadable or opted out of discovery: its documents leave search.
    if (!info || !info.showInDiscover) {
      await this.eventPublisher.publish('search.public.delete-by-publication.v1', {
        publicationUri: uri,
        deletedAt: new Date().toISOString(),
      } as any);
    }
  }

  /**
   * A standard.site long-form document (Leaflet, Offprint, pckt, GreenGale,
   * ...) becomes an 'article' search document with its title, standfirst,
   * body text and, when the publication is known, its web address. A
   * publication that opted out of discovery keeps its documents out.
   */
  private async projectStandardSiteDocument(
    did: string,
    op: AtCommitOp,
    identity: { canonicalId?: string; apUri?: string; atHandle?: string },
    sourceKind: 'local' | 'remote',
    emittedAt: string | undefined,
  ): Promise<void> {
    const atUri = op.uri || `at://${did}/${STANDARD_SITE_DOCUMENT}/${op.rkey}`;
    const canonicalRefId = sourceKind === 'local' && typeof op.canonicalRefId === 'string' && op.canonicalRefId
      ? op.canonicalRefId
      : undefined;
    const stableDocId = canonicalRefId
      ? SearchDocIdStrategy.forLocal(canonicalRefId)
      : SearchDocIdStrategy.forRemoteAt(atUri);
    const remove = async (reason: SearchPublicDeleteV1['reason'], deleteMode: 'soft' | 'hard') => {
      const del: SearchPublicDeleteV1 = {
        stableDocId,
        reason,
        deleteMode,
        deletedAt: emittedAt || new Date().toISOString(),
      };
      await this.eventPublisher.publish('search.public.delete.v1', del as any);
    };

    if (op.action === 'delete') {
      await remove('at_delete', 'soft');
      return;
    }
    const record = (op as any).record;
    if (!record || typeof record !== 'object') return;
    if (hasAtSelfLabel(record, AT_NO_UNAUTHENTICATED_LABEL) || (await this.consentStore?.isOptedOut(did))) {
      if (op.action === 'update') await remove('search_consent_revoked', 'hard');
      return;
    }
    const fields = readStandardSiteDocument(record);
    if (!fields) return;
    // An older copy of this document (Leaflet and pckt migrated theirs under
    // the same rkey) leaves search; this record speaks for it from now on.
    if (sourceKind === 'remote' && this.publicationStore?.longFormAt) {
      const before = await this.publicationStore.longFormAt(did, op.rkey);
      if (before && before !== STANDARD_SITE_DOCUMENT && LEGACY_LONG_FORM_DOCUMENTS.has(before)) {
        await this.eventPublisher.publish('search.public.delete.v1', {
          stableDocId: SearchDocIdStrategy.forRemoteAt(`at://${did}/${before}/${op.rkey}`),
          reason: 'at_delete',
          deleteMode: 'hard',
          deletedAt: emittedAt || new Date().toISOString(),
        } satisfies SearchPublicDeleteV1 as any);
      }
      if (before !== STANDARD_SITE_DOCUMENT) await this.publicationStore.noteLongForm?.(did, op.rkey, STANDARD_SITE_DOCUMENT);
    }

    let url: string | null = null;
    const ownPublication = fields.publicationUri && fields.publicationUri.startsWith(`at://${did}/`)
      ? fields.publicationUri
      : undefined;
    // Only the author's own publication lends a document its address, so a
    // document can't borrow someone else's site.
    if (ownPublication) {
      const publication = await this.lookupPublication(ownPublication);
      if (publication && !publication.showInDiscover) {
        if (op.action === 'update') await remove('search_consent_revoked', 'hard');
        return;
      }
      if (publication) url = standardSiteDocumentUrl(publication.url, fields.path);
    } else if (fields.looseSiteUrl) {
      url = standardSiteDocumentUrl(fields.looseSiteUrl, fields.path);
    }

    const upsert: SearchPublicUpsertV1 = {
      stableDocId,
      upsertKind: 'full',
      canonicalContentId: canonicalRefId,
      protocolSource: 'at',
      sourceKind,
      at: { uri: atUri, cid: op.cid, did },
      author: {
        canonicalId: identity.canonicalId,
        apUri: identity.apUri,
        did,
        handle: identity.atHandle,
      },
      content: {
        // Search needs some body; a document with no extractable text is
        // still found by its standfirst and title.
        text: fields.text || fields.summary || '',
        sourceSafety: atContentSafety(record),
        createdAt: fields.publishedAt,
        tags: fields.tags,
        kind: 'article',
        title: fields.title,
        ...(fields.summary ? { summary: fields.summary } : {}),
        ...(url ? { url } : {}),
        ...(ownPublication ? { publicationUri: ownPublication } : {}),
      },
      media: (() => {
        const items = mediaItemsFromStandardSiteDocument(did, record);
        return { hasMedia: items.length > 0, mediaCount: items.length, items };
      })(),
      indexedAt: new Date().toISOString(),
    };
    await this.eventPublisher.publish('search.public.upsert.v1', upsert as any);
  }

  /**
   * A WhiteWind entry, or a Leaflet or pckt record from before standard.site,
   * becomes an 'article' like a standard.site document, unless a
   * standard.site record stands at the same DID and rkey.
   */
  private async projectLegacyLongForm(
    did: string,
    op: AtCommitOp,
    identity: { canonicalId?: string; apUri?: string; atHandle?: string },
    sourceKind: 'local' | 'remote',
    emittedAt: string | undefined,
  ): Promise<void> {
    const atUri = op.uri || `at://${did}/${op.collection}/${op.rkey}`;
    const stableDocId = SearchDocIdStrategy.forRemoteAt(atUri);
    const remove = async (reason: SearchPublicDeleteV1['reason'], deleteMode: 'soft' | 'hard') => {
      await this.eventPublisher.publish('search.public.delete.v1', {
        stableDocId, reason, deleteMode, deletedAt: emittedAt || new Date().toISOString(),
      } satisfies SearchPublicDeleteV1 as any);
    };
    if (op.action === 'delete') {
      await remove('at_delete', 'soft');
      return;
    }
    const record = (op as any).record;
    if (!record || typeof record !== 'object') return;
    if (hasAtSelfLabel(record, AT_NO_UNAUTHENTICATED_LABEL) || (await this.consentStore?.isOptedOut(did))) {
      if (op.action === 'update') await remove('search_consent_revoked', 'hard');
      return;
    }
    const read = readLegacyLongForm(op.collection, record, did, op.rkey, emittedAt || new Date().toISOString());
    if (!read) return;
    if (read.kind === 'hidden') {
      if (op.action === 'update') await remove('search_consent_revoked', 'hard');
      return;
    }
    if ((await this.publicationStore?.longFormAt?.(did, op.rkey)) === STANDARD_SITE_DOCUMENT) return;

    const fields = read.fields;
    let url = fields.url ?? null;
    const ownPublication = fields.publicationUri && fields.publicationUri.startsWith(`at://${did}/`)
      ? fields.publicationUri
      : undefined;
    if (ownPublication) {
      const publication = await this.lookupPublication(ownPublication);
      if (publication && !publication.showInDiscover) {
        if (op.action === 'update') await remove('search_consent_revoked', 'hard');
        return;
      }
      // Leaflet publications serve their documents at the rkey.
      if (publication) url = standardSiteDocumentUrl(publication.url, op.rkey);
    }
    await this.publicationStore?.noteLongForm?.(did, op.rkey, op.collection);

    const upsert: SearchPublicUpsertV1 = {
      stableDocId,
      upsertKind: 'full',
      protocolSource: 'at',
      sourceKind,
      at: { uri: atUri, cid: op.cid, did },
      author: { canonicalId: identity.canonicalId, apUri: identity.apUri, did, handle: identity.atHandle },
      content: {
        text: fields.text || fields.summary || '',
        sourceSafety: atContentSafety(record),
        createdAt: fields.publishedAt,
        tags: fields.tags,
        kind: 'article',
        title: fields.title,
        ...(fields.summary ? { summary: fields.summary } : {}),
        ...(url ? { url } : {}),
        ...(ownPublication ? { publicationUri: ownPublication } : {}),
      },
      media: { hasMedia: false, mediaCount: 0 },
      indexedAt: new Date().toISOString(),
    };
    await this.eventPublisher.publish('search.public.upsert.v1', upsert as any);
  }

  private async projectProfile(
    did: string,
    op: AtCommitOp,
    identity: { canonicalId?: string; apUri?: string; atHandle?: string },
    sourceKind: 'local' | 'remote',
    emittedAt: string | undefined,
  ): Promise<void> {
    if (op.rkey !== 'self') return;
    const now = emittedAt || new Date().toISOString();
    const record = op.action === 'delete' ? null : (op.record ?? null);
    const optedOut = hasAtSelfLabel(record, AT_NO_UNAUTHENTICATED_LABEL);
    if (op.action !== 'delete' && !record) return;

    await this.consentStore?.setOptedOut(did, optedOut);

    const upsert: SearchAuthorUpsertV1 = {
      stableAuthorId: identity.canonicalId || SearchDocIdStrategy.forRemoteAt(did),
      canonicalAccountId: identity.canonicalId,
      protocolSource: 'at',
      sourceKind,
      did,
      ...(identity.apUri ? { apUri: identity.apUri } : {}),
      ...(identity.atHandle ? { handle: identity.atHandle } : {}),
      ...(!optedOut && typeof record?.['displayName'] === 'string' ? { displayName: record['displayName'] as string } : {}),
      ...(!optedOut && typeof record?.['description'] === 'string' ? { summaryText: record['description'] as string } : {}),
      searchConsent: {
        publicSearchable: !optedOut,
        explicitlySet: optedOut,
        source: 'none',
      },
      updatedAt: now,
    };
    await this.eventPublisher.publish('search.author.upsert.v1', upsert as any);

    if (optedOut) {
      const deleteByAuthor: SearchPublicDeleteByAuthorV1 = {
        // By DID only: the label speaks for the ATProto account, and must not
        // override the consent the same person set on the ActivityPub side.
        author: { did },
        reason: 'search_consent_revoked',
        deleteMode: 'hard',
        deletedAt: now,
      };
      await this.eventPublisher.publish('search.public.delete-by-author.v1', deleteByAuthor as any);
    }
  }
}

function extractQuotedAtUri(embed: any): string | undefined {
  if (!embed || typeof embed !== 'object') {
    return undefined;
  }

  if (embed.$type === 'app.bsky.embed.record' && typeof embed.record?.uri === 'string') {
    return embed.record.uri;
  }

  if (embed.$type === 'app.bsky.embed.recordWithMedia' && typeof embed.record?.uri === 'string') {
    return embed.record.uri;
  }

  return undefined;
}
