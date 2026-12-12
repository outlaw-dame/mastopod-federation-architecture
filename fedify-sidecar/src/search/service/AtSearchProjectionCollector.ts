import type { IdentityAliasResolver } from '../identity/IdentityAliasResolver.js';
import { AtSearchProjector, type AtSearchConsentStore } from '../projectors/AtSearchProjector.js';
import { CollectingSearchPublisher, type CollectedSearchEvent } from './ApSearchProjectionCollector.js';

/**
 * Reuses the authoritative AT projector while capturing its output before any
 * Tier-3 side effect, so verified ATProto post creates can share the OS4b
 * OpenSearch bulk path with ActivityPub Create/Note.
 */
export async function collectAtIngressEvents(
  identityResolver: IdentityAliasResolver,
  sourceEvent: unknown,
  consentStore?: AtSearchConsentStore,
): Promise<CollectedSearchEvent[]> {
  const collector = new CollectingSearchPublisher();
  const projector = new AtSearchProjector(identityResolver, collector, consentStore);
  await projector.onAtIngressEvent(sourceEvent as any);
  return collector.events;
}

/** True for a verified ATProto post create that can join a content batch. */
export function isBatchableAtIngressEvent(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  const e = event as Record<string, any>;
  return e['eventType'] === '#commit' &&
    e['commit']?.operation === 'create' &&
    e['commit']?.collection === 'app.bsky.feed.post' &&
    !!e['commit']?.record && typeof e['commit'].record === 'object';
}
