/**
 * The accounts a write interacts with, for refusing interactions across a
 * block. On ATProto a block stops replies, quote posts (record embeds),
 * mentions, likes, reposts and new follows between the two accounts,
 * whichever side blocked (atproto.com/blog/block-implementation). Existing
 * follow records are left as they are; only a new follow is refused.
 */

import type { CanonicalMutationEnvelope } from '../writes/AtWriteTypes.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';

export type AtInteractionKind = 'reply' | 'quote' | 'mention' | 'like' | 'repost' | 'reaction' | 'follow';

export interface AtInteractionTarget {
  did: string;
  kind: AtInteractionKind;
}

const MENTION_FEATURE = 'app.bsky.richtext.facet#mention';

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The repo DID of an at:// URI, or null (a handle authority is not trusted here). */
export function didOfAtUri(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^at:\/\/([^/?#]+)/u.exec(value.trim());
  const authority = match?.[1] ?? '';
  return isValidDid(authority) ? authority : null;
}

function quotedUri(embed: Record<string, unknown> | null): unknown {
  if (!embed) return null;
  const type = embed['$type'];
  if (type === 'app.bsky.embed.record') return asObject(embed['record'])?.['uri'];
  if (type === 'app.bsky.embed.recordWithMedia') {
    return asObject(asObject(embed['record'])?.['record'])?.['uri'];
  }
  return null;
}

export function extractInteractionTargets(mutation: CanonicalMutationEnvelope): AtInteractionTarget[] {
  const payload = mutation.payload ?? {};
  const targets: AtInteractionTarget[] = [];
  const add = (did: string | null, kind: AtInteractionKind) => {
    if (did && !targets.some((target) => target.did === did && target.kind === kind)) targets.push({ did, kind });
  };

  switch (mutation.mutationType) {
    case 'follow_create': {
      const subject = typeof payload['subject'] === 'string' ? payload['subject'].trim() : '';
      add(isValidDid(subject) ? subject : null, 'follow');
      break;
    }
    case 'like_create':
      add(didOfAtUri(asObject(payload['subject'])?.['uri']), 'like');
      break;
    case 'repost_create':
      add(didOfAtUri(asObject(payload['subject'])?.['uri']), 'repost');
      break;
    case 'emoji_reaction_create':
      add(didOfAtUri(asObject(payload['subject'])?.['uri']), 'reaction');
      break;
    case 'post_create': {
      const reply = asObject(payload['reply']);
      add(didOfAtUri(asObject(reply?.['parent'])?.['uri']), 'reply');
      add(didOfAtUri(asObject(reply?.['root'])?.['uri']), 'reply');
      add(didOfAtUri(quotedUri(asObject(payload['embed']))), 'quote');
      const facets = Array.isArray(payload['facets']) ? payload['facets'] : [];
      for (const facet of facets) {
        const features = asObject(facet)?.['features'];
        if (!Array.isArray(features)) continue;
        for (const feature of features) {
          const entry = asObject(feature);
          if (entry?.['$type'] !== MENTION_FEATURE) continue;
          const did = typeof entry['did'] === 'string' ? entry['did'].trim() : '';
          add(isValidDid(did) ? did : null, 'mention');
        }
      }
      break;
    }
    default:
      break;
  }
  return targets;
}

const VERBS: Record<AtInteractionKind, string> = {
  reply: 'reply to',
  quote: 'quote',
  mention: 'mention',
  like: 'like a post by',
  repost: 'repost a post by',
  reaction: 'react to a post by',
  follow: 'follow',
};

export function blockRefusalMessage(target: AtInteractionTarget, direction: 'blocking' | 'blockedBy'): string {
  const subject = `${VERBS[target.kind]} ${target.did}`;
  return direction === 'blocking'
    ? `Cannot ${subject}: you have blocked this account`
    : `Cannot ${subject}: this account has blocked you`;
}
