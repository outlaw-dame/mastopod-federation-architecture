/**
 * The private, per-account app.bsky.* state this PDS serves itself (it does not
 * proxy app.bsky.* to an AppView): preferences, mutes and bookmarks. Every method needs
 * the account's own session (registered behind the XRPC bridge's
 * authentication, OAuth DPoP or legacy bearer), works only for accounts hosted
 * here (a binding left over from retired linking is refused), and never writes a repo record.
 *
 *   GET  /xrpc/app.bsky.actor.getPreferences            -> { preferences }
 *   POST /xrpc/app.bsky.actor.putPreferences  { preferences }
 *   POST /xrpc/app.bsky.graph.muteActor       { actor }
 *   POST /xrpc/app.bsky.graph.unmuteActor     { actor }
 *   GET  /xrpc/app.bsky.graph.getMutes?limit=&cursor= -> { mutes, cursor? }
 *   POST /xrpc/app.bsky.graph.muteActorList   { list }   (a moderation list's at:// URI)
 *   POST /xrpc/app.bsky.graph.unmuteActorList { list }
 *   GET  /xrpc/app.bsky.graph.getListMutes?limit=&cursor= -> { lists, cursor? }
 *   POST /xrpc/app.bsky.bookmark.createBookmark { uri, cid }
 *   POST /xrpc/app.bsky.bookmark.deleteBookmark { uri }
 *   GET  /xrpc/app.bsky.bookmark.getBookmarks?limit=&cursor= -> { bookmarks, cursor? }
 */

import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import { AtActorPreferencesService, AtPreferencesError } from './AtActorPreferencesService.js';
import { AtBookmarkError, type AtBookmarkService } from './AtBookmarkService.js';
import { AtMuteError, type AtMuteService } from './AtMuteService.js';

export const AT_PRIVATE_STATE_GET_ROUTES = [
  '/xrpc/app.bsky.actor.getPreferences',
  '/xrpc/app.bsky.graph.getMutes',
  '/xrpc/app.bsky.graph.getListMutes',
  '/xrpc/app.bsky.bookmark.getBookmarks',
] as const;

export const AT_PRIVATE_STATE_POST_ROUTES = [
  '/xrpc/app.bsky.actor.putPreferences',
  '/xrpc/app.bsky.graph.muteActor',
  '/xrpc/app.bsky.graph.unmuteActor',
  '/xrpc/app.bsky.graph.muteActorList',
  '/xrpc/app.bsky.graph.unmuteActorList',
  '/xrpc/app.bsky.bookmark.createBookmark',
  '/xrpc/app.bsky.bookmark.deleteBookmark',
] as const;

export interface AtPrivateStateResult {
  status: number;
  body: unknown;
}

const HEADERS = { 'cache-control': 'no-store' };

type AtMutesUsed = Pick<AtMuteService, 'muteActor' | 'unmuteActor' | 'getMutes'>
  & Partial<Pick<AtMuteService, 'muteActorList' | 'unmuteActorList' | 'getListMutes'>>;

export class AtPrivateStateXrpc {
  public readonly headers = HEADERS;

  public constructor(
    private readonly deps: {
      preferences: Pick<AtActorPreferencesService, 'getPreferences' | 'putPreferences'>;
      mutes?: AtMutesUsed;
      bookmarks?: Pick<AtBookmarkService, 'createBookmark' | 'deleteBookmark' | 'getBookmarks'>;
      logger?: { warn(message: string, meta?: Record<string, unknown>): void };
    },
  ) {}

  async handle(path: string, input: Record<string, unknown>, session: AtSessionContext): Promise<AtPrivateStateResult> {
    const caller = { canonicalAccountId: session.canonicalAccountId, did: session.did, scope: session.scope };
    try {
      switch (path) {
        case '/xrpc/app.bsky.actor.getPreferences':
          return { status: 200, body: await this.deps.preferences.getPreferences(caller) };
        case '/xrpc/app.bsky.actor.putPreferences':
          await this.deps.preferences.putPreferences(caller, input['preferences']);
          return { status: 200, body: {} };
        case '/xrpc/app.bsky.graph.muteActor':
          await this.requireMutes().muteActor(caller, input['actor']);
          return { status: 200, body: {} };
        case '/xrpc/app.bsky.graph.unmuteActor':
          await this.requireMutes().unmuteActor(caller, input['actor']);
          return { status: 200, body: {} };
        case '/xrpc/app.bsky.graph.getMutes':
          return {
            status: 200,
            body: await this.requireMutes().getMutes(caller, { limit: input['limit'], cursor: input['cursor'] }),
          };
        case '/xrpc/app.bsky.graph.muteActorList':
          await this.requireListMutes().muteActorList!(caller, input['list']);
          return { status: 200, body: {} };
        case '/xrpc/app.bsky.graph.unmuteActorList':
          await this.requireListMutes().unmuteActorList!(caller, input['list']);
          return { status: 200, body: {} };
        case '/xrpc/app.bsky.graph.getListMutes':
          return {
            status: 200,
            body: await this.requireListMutes().getListMutes!(caller, { limit: input['limit'], cursor: input['cursor'] }),
          };
        case '/xrpc/app.bsky.bookmark.createBookmark':
          await this.requireBookmarks().createBookmark(caller, { uri: input['uri'], cid: input['cid'] });
          return { status: 200, body: {} };
        case '/xrpc/app.bsky.bookmark.deleteBookmark':
          await this.requireBookmarks().deleteBookmark(caller, { uri: input['uri'] });
          return { status: 200, body: {} };
        case '/xrpc/app.bsky.bookmark.getBookmarks':
          return {
            status: 200,
            body: await this.requireBookmarks().getBookmarks(caller, { limit: input['limit'], cursor: input['cursor'] }),
          };
        default:
          return { status: 501, body: { error: 'MethodNotImplemented', message: 'Method not implemented' } };
      }
    } catch (error) {
      if (error instanceof AtPreferencesError || error instanceof AtMuteError || error instanceof AtBookmarkError) {
        return { status: error.status, body: { error: error.code, message: error.message } };
      }
      this.deps.logger?.warn('[at-private-state] request failed', {
        path,
        error: error instanceof Error ? error.message : String(error),
      });
      return { status: 500, body: { error: 'InternalServerError', message: 'Internal server error' } };
    }
  }

  private requireMutes(): AtMutesUsed {
    if (!this.deps.mutes) throw new AtMuteError(501, 'MethodNotImplemented', 'Mutes are not available on this server');
    return this.deps.mutes;
  }

  private requireListMutes(): AtMutesUsed {
    const mutes = this.requireMutes();
    if (!mutes.muteActorList || !mutes.unmuteActorList || !mutes.getListMutes) {
      throw new AtMuteError(501, 'MethodNotImplemented', 'Mute lists are not available on this server');
    }
    return mutes;
  }

  private requireBookmarks(): Pick<AtBookmarkService, 'createBookmark' | 'deleteBookmark' | 'getBookmarks'> {
    if (!this.deps.bookmarks) {
      throw new AtBookmarkError(501, 'MethodNotImplemented', 'Bookmarks are not available on this server');
    }
    return this.deps.bookmarks;
  }
}
