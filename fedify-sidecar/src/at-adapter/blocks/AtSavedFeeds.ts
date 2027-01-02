/**
 * Saved and pinned feeds, kept the way Bluesky keeps them: one
 * app.bsky.actor.defs#savedFeedsPrefV2 entry in the account's private
 * preferences (app.bsky.actor.getPreferences), so a Bluesky app signed in to
 * this PDS and Memory see the same list.
 *
 * Items: { id, type: 'feed' | 'list' | 'timeline', value, pinned }
 *   feed      at://<did>/app.bsky.feed.generator/<rkey>
 *   list      at://<did>/app.bsky.graph.list/<rkey>
 *   timeline  'following'
 *
 * An account with no V2 entry yet gets Bluesky's own defaults first (the
 * Following timeline, pinned), or its old app.bsky.actor.defs#savedFeedsPref
 * converted, so saving one feed never takes away what a Bluesky app showed.
 */

import { nextTid } from '../repo/AtRkeyService.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';

export const SAVED_FEEDS_PREF_V2 = 'app.bsky.actor.defs#savedFeedsPrefV2';
export const SAVED_FEEDS_PREF_V1 = 'app.bsky.actor.defs#savedFeedsPref';
export const MAX_SAVED_FEEDS = 100;

export type SavedFeedType = 'feed' | 'list' | 'timeline';

export interface SavedFeed {
  id: string;
  /** feed, list or timeline for anything ActivityPods saves; an entry a Bluesky app saved is kept as it was. */
  type: SavedFeedType | string;
  value: string;
  pinned: boolean;
}

/** A change to one saved feed: pinned true/false saves it; remove takes it off. */
export interface SavedFeedChange {
  type: SavedFeedType;
  value: string;
  pinned?: boolean;
  remove?: boolean;
}

export class SavedFeedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'SavedFeedError';
  }
}

const RKEY_RE = /^[A-Za-z0-9._:~-]{1,512}$/u;
const COLLECTION_OF: Record<Exclude<SavedFeedType, 'timeline'>, string> = {
  feed: 'app.bsky.feed.generator',
  list: 'app.bsky.graph.list',
};
const TIMELINES = new Set(['following']);

type Pref = Record<string, unknown>;

function prefType(pref: Pref): string {
  return typeof pref['$type'] === 'string' ? pref['$type'] : '';
}

function lastOfType(preferences: readonly Pref[], type: string): Pref | undefined {
  for (let i = preferences.length - 1; i >= 0; i -= 1) {
    if (prefType(preferences[i]!) === type) return preferences[i];
  }
  return undefined;
}

/** The type a value belongs to, or null when it is not a feed, list or timeline Bluesky saves. */
export function savedFeedTypeOf(value: string): SavedFeedType | null {
  if (TIMELINES.has(value)) return 'timeline';
  if (!value.startsWith('at://')) return null;
  const parts = value.slice('at://'.length).split('/');
  if (parts.length !== 3 || !isValidDid(parts[0]!) || !RKEY_RE.test(parts[2]!) || parts[2] === '.' || parts[2] === '..') {
    return null;
  }
  if (parts[1] === COLLECTION_OF.feed) return 'feed';
  if (parts[1] === COLLECTION_OF.list) return 'list';
  return null;
}

/** Checks a change and returns it in canonical form. */
export function validateSavedFeedChange(input: unknown): SavedFeedChange {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SavedFeedError('A saved feed change must be an object');
  }
  const body = input as Record<string, unknown>;
  const value = typeof body['value'] === 'string' ? body['value'].trim() : '';
  const type = body['type'];
  if (type !== 'feed' && type !== 'list' && type !== 'timeline') {
    throw new SavedFeedError("type must be 'feed', 'list' or 'timeline'");
  }
  if (savedFeedTypeOf(value) !== type) {
    throw new SavedFeedError(`value is not a ${type} that can be saved`);
  }
  const remove = body['remove'] === true;
  if (!remove && typeof body['pinned'] !== 'boolean') {
    throw new SavedFeedError('pinned must be true or false');
  }
  return remove ? { type, value, remove: true } : { type, value, pinned: body['pinned'] as boolean };
}

/**
 * An entry already in the list. A Bluesky app may have saved entries this server would not accept from
 * ActivityPods (a handle in the URI, a type added later), and putPreferences takes them, so they are kept as
 * they are rather than dropped when ActivityPods changes another feed.
 */
function readItem(raw: unknown): SavedFeed | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const value = typeof item['value'] === 'string' ? item['value'] : '';
  const type = typeof item['type'] === 'string' ? item['type'] : '';
  if (!value || !type) return null;
  const id = typeof item['id'] === 'string' && item['id'] ? item['id'] : nextTid();
  return { ...item, id, type, value, pinned: item['pinned'] === true };
}

/** Converts an old savedFeedsPref (pinned and saved AT URIs) to V2 items. */
function fromV1(pref: Pref | undefined): SavedFeed[] | null {
  if (!pref) return null;
  const pinned = Array.isArray(pref['pinned']) ? (pref['pinned'] as unknown[]) : [];
  const saved = Array.isArray(pref['saved']) ? (pref['saved'] as unknown[]) : [];
  const items: SavedFeed[] = [];
  const seen = new Set<string>();
  for (const [uri, isPinned] of [
    ...pinned.map((uri) => [uri, true] as const),
    ...saved.map((uri) => [uri, false] as const),
  ]) {
    if (typeof uri !== 'string' || seen.has(uri)) continue;
    const type = savedFeedTypeOf(uri);
    if (!type || type === 'timeline') continue;
    seen.add(uri);
    items.push({ id: nextTid(), type, value: uri, pinned: isPinned });
  }
  return [{ id: nextTid(), type: 'timeline', value: 'following', pinned: true }, ...items];
}

/**
 * The saved feeds of an account: its V2 list, else its V1 list converted,
 * else Bluesky's default (Following, pinned). `stored` says whether a V2
 * entry exists.
 */
export function savedFeedsOf(preferences: readonly Pref[]): { items: SavedFeed[]; stored: boolean } {
  // Like the Bluesky SDK, the last entry of each kind is the one that counts.
  const v2 = lastOfType(preferences, SAVED_FEEDS_PREF_V2);
  if (v2) {
    const raw = Array.isArray(v2['items']) ? (v2['items'] as unknown[]) : [];
    const items: SavedFeed[] = [];
    for (const entry of raw) {
      const item = readItem(entry);
      if (item) items.push(item);
    }
    return { items, stored: true };
  }
  const v1 = fromV1(lastOfType(preferences, SAVED_FEEDS_PREF_V1));
  return {
    items: v1 ?? [{ id: nextTid(), type: 'timeline', value: 'following', pinned: true }],
    stored: false,
  };
}

/**
 * Applies one change. Returns the new preferences, or null when nothing
 * changed. Every other preference is kept as it was, V1 included (Bluesky
 * leaves it once V2 exists).
 */
export function applySavedFeedChange(
  preferences: readonly Pref[],
  change: SavedFeedChange,
): { preferences: Pref[]; items: SavedFeed[] } | null {
  const { items, stored } = savedFeedsOf(preferences);
  const index = items.findIndex((item) => item.value === change.value);
  let next: SavedFeed[];
  if (change.remove) {
    if (index < 0) return null;
    next = items.filter((_, i) => i !== index);
  } else if (index >= 0) {
    if (items[index]!.pinned === change.pinned && stored) return null;
    next = items.map((item, i) => (i === index ? { ...item, pinned: change.pinned === true } : item));
  } else {
    if (items.length >= MAX_SAVED_FEEDS) {
      throw new SavedFeedError(`At most ${MAX_SAVED_FEEDS} feeds can be saved`);
    }
    next = [...items, { id: nextTid(), type: change.type, value: change.value, pinned: change.pinned === true }];
  }
  const kept = preferences.filter((pref) => prefType(pref) !== SAVED_FEEDS_PREF_V2);
  return {
    preferences: [...kept, { $type: SAVED_FEEDS_PREF_V2, items: next }],
    items: next,
  };
}
