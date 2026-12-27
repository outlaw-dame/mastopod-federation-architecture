/**
 * V6.5 Phase 3: ATProto Record Key Service
 *
 * Deterministic rkey allocation for AT records:
 * - Profiles: fixed "self" rkey
 * - Posts: TID-based rkey from timestamp
 * - Updates: reuse existing rkey
 * - Deletes: require prior alias lookup
 */

import { createHash, randomInt } from 'node:crypto';

/**
 * TID (Timestamp Identifier) - 13-character base32-encoded timestamp + random
 * Used for posts and other time-ordered records
 */
export function generateTidFromTimestamp(publishedAt: string): string {
  const timestamp = new Date(publishedAt).getTime();
  
  // TID format: 53-bit timestamp (milliseconds since epoch) + 10-bit random
  // Encoded as 13-character base32
  const timestampBits = BigInt(timestamp) << 10n;
  const randomBits = BigInt(Math.floor(Math.random() * 1024));
  const tidValue = timestampBits | randomBits;
  
  // Convert to base32
  return encodeBase32(tidValue);
}

let lastTidMicros = 0;
const TID_CLOCK_ID = BigInt(randomInt(0, 1024));

/**
 * A fresh TID for a new record (ATProto TID: 53-bit microseconds since the epoch, then a 10-bit clock id), strictly
 * increasing within this process, so many records made in the same millisecond (a list's items, say) never share
 * a key. generateTidFromTimestamp is for keys tied to a publication time and can repeat within one millisecond.
 */
export function nextTid(nowMs: number = Date.now()): string {
  let micros = Math.floor(nowMs) * 1000;
  if (micros <= lastTidMicros) micros = lastTidMicros + 1;
  lastTidMicros = micros;
  return encodeBase32((BigInt(micros) << 10n) | TID_CLOCK_ID);
}

/**
 * A TID that always comes out the same for the same hash (hex, at least 16 digits): a record key tied to one thing
 * (a starter pack, say), so the record can be found again from that thing alone. A valid TID (63 bits, high bit 0);
 * its time part means nothing.
 */
export function tidFromHash(hex: string): string {
  if (!/^[0-9a-f]{16}/i.test(hex)) throw new Error('tidFromHash needs at least 16 hex digits');
  return encodeBase32(BigInt(`0x${hex.slice(0, 16)}`) & ((1n << 63n) - 1n));
}

/**
 * Collections whose Bluesky lexicons declare `key: "tid"`. A record in one of them under any other key is valid
 * atproto, but Bluesky's index leaves it out, so it never shows in the Bluesky app.
 */
export const TID_KEY_COLLECTIONS: ReadonlySet<string> = new Set([
  'app.bsky.feed.post',
  'app.bsky.feed.like',
  'app.bsky.feed.repost',
  'app.bsky.feed.threadgate',
  'app.bsky.feed.postgate',
  'app.bsky.graph.follow',
  'app.bsky.graph.block',
  'app.bsky.graph.list',
  'app.bsky.graph.listitem',
  'app.bsky.graph.listblock',
  'app.bsky.graph.starterpack',
  'app.bsky.graph.verification',
]);

const TID_RE = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;

/** Whether a record key is a TID as the atproto TID spec writes one. */
export function isValidTid(rkey: string): boolean {
  return TID_RE.test(rkey);
}

/** Whether a record key suits its collection: a TID where the lexicon asks for one, anything else otherwise. */
export function rkeyFitsCollection(collection: string, rkey: string): boolean {
  return !TID_KEY_COLLECTIONS.has(collection) || isValidTid(rkey);
}

/**
 * A TID derived from a string: the same input always gives the same key, so a retried write lands on the same
 * record, and the key is a valid TID (63 bits, top bit clear). Its time part means nothing.
 */
export function tidFromSeed(seed: string): string {
  return tidFromHash(createHash('sha256').update(seed).digest('hex'));
}

/** Keys made before posts got TIDs: 13 hex digits. Kept only so an old article still finds its teaser. */
const LEGACY_HEX_RKEY = /^[0-9a-f]{13}$/;

/** The record key of an article's teaser post, from the article's own key; the same every time. */
export function articleTeaserRkey(articleRkey: string): string {
  if (LEGACY_HEX_RKEY.test(articleRkey) && !isValidTid(articleRkey)) {
    return createHash('sha256').update(`article-teaser:${articleRkey}`).digest('hex').slice(0, 13);
  }
  return tidFromSeed(`article-teaser:${articleRkey}`);
}

/**
 * Encode BigInt as base32 (RFC 4648 alphabet)
 */
function encodeBase32(value: bigint): string {
  const alphabet = '234567abcdefghijklmnopqrstuvwxyz';
  let result = '';
  let n = value;
  
  while (n > 0n) {
    result = alphabet[Number(n & 31n)] + result;
    n = n >> 5n;
  }
  
  // Pad to 13 characters
  return result.padStart(13, '2');
}

/**
 * ATProto Record Key Service
 *
 * Allocates deterministic record keys for different collection types.
 */
export interface AtRkeyService {
  /**
   * Get rkey for profile record (always "self")
   */
  profileRkey(): string;
  
  /**
   * Allocate rkey for new post record (TID-based)
   */
  postRkey(publishedAt: string): string;
}

/**
 * Default implementation
 */
export class DefaultAtRkeyService implements AtRkeyService {
  /**
   * Profile records use fixed "self" rkey
   * This ensures there's only one profile record per repository
   */
  profileRkey(): string {
    return 'self';
  }
  
  /**
   * Post records use TID-based rkey
   * TIDs are timestamp-based, ensuring temporal ordering
   */
  postRkey(publishedAt: string): string {
    return generateTidFromTimestamp(publishedAt);
  }
}

/**
 * Validate rkey format
 */
export function validateRkey(rkey: string): boolean {
  // rkey must be 1-256 characters, alphanumeric + hyphen
  if (rkey.length === 0 || rkey.length > 256) {
    return false;
  }
  
  return /^[a-zA-Z0-9_-]+$/.test(rkey);
}
