/**
 * at:// URIs of Bluesky lists (app.bsky.graph.list) and the record names used
 * by block lists.
 *
 * A block list subscription is an app.bsky.graph.listblock record whose
 * subject is the at:// URI of a list with purpose app.bsky.graph.defs#modlist;
 * the members are the app.bsky.graph.listitem records {subject: DID, list:
 * <that URI>} in the list owner's repo. A curation list
 * (app.bsky.graph.defs#curatelist) blocks nobody.
 */

import { isValidDid } from '../identity/HandleResolutionReader.js';

export const AT_LIST_COLLECTION = 'app.bsky.graph.list';
export const AT_LISTITEM_COLLECTION = 'app.bsky.graph.listitem';
export const AT_LISTBLOCK_COLLECTION = 'app.bsky.graph.listblock';
export const AT_MODLIST_PURPOSE = 'app.bsky.graph.defs#modlist';

const RKEY_RE = /^[A-Za-z0-9._:~-]{1,512}$/u;
const LIST_URI_RE = /^at:\/\/([^/?#\s]+)\/app\.bsky\.graph\.list\/([^/?#\s]+)$/u;

export interface ParsedListUri {
  ownerDid: string;
  rkey: string;
  uri: string;
}

export function isValidRkey(rkey: unknown): rkey is string {
  return typeof rkey === 'string' && RKEY_RE.test(rkey) && rkey !== '.' && rkey !== '..';
}

/** The owner DID and record key of a list URI with a DID authority, or null. */
export function parseListUri(value: unknown): ParsedListUri | null {
  if (typeof value !== 'string') return null;
  const match = LIST_URI_RE.exec(value.trim());
  if (!match) return null;
  const ownerDid = match[1] ?? '';
  const rkey = match[2] ?? '';
  if (!isValidDid(ownerDid) || !isValidRkey(rkey)) return null;
  return { ownerDid, rkey, uri: `at://${ownerDid}/${AT_LIST_COLLECTION}/${rkey}` };
}

export function isListUri(value: unknown): value is string {
  const parsed = parseListUri(value);
  return parsed !== null && parsed.uri === (value as string);
}
