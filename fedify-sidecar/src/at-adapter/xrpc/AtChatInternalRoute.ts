/**
 * Bluesky chat for an account's ActivityPods apps, through its Pod provider: POST /internal/atproto/chat.
 *
 * A Bluesky app signed in to this PDS reaches chat at /xrpc/chat.bsky.* (AtChatProxy). An ActivityPods app (Memory
 * for Paper, say) is signed in to the account's Pod instead, so the Pod provider, which checks that the app was
 * granted the account's Chat permission, calls this route with the sidecar token and the account's WebID. The call
 * then goes to the chat service exactly as a Bluesky app's would: through AtChatProxy, with a service-auth token for
 * the account's DID, and only to the allowed chat services.
 *
 * Only accounts whose ATProto identity this host manages (local) can use it, since only theirs can be signed for.
 */

import type { FastifyInstance } from 'fastify';
import type { AtChatProxy } from './AtChatProxy.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import { bearerAuthorized } from '../../discovery/routes.js';

/**
 * The chat methods an ActivityPods app may use: conversations, messages, reactions and read state, Bluesky group
 * chats (members, name, join links and join requests), and the account's chat status (whether it may start groups).
 * Account-level methods (chat.bsky.actor.deleteAccount, exportAccountData) and moderation are left out on purpose;
 * the Pod provider keeps the same list.
 */
const ALLOWED_NSID: Record<'GET' | 'POST', ReadonlySet<string>> = {
  GET: new Set([
    'chat.bsky.convo.listConvos',
    'chat.bsky.convo.getConvo',
    'chat.bsky.convo.getConvoForMembers',
    'chat.bsky.convo.getConvoAvailability',
    'chat.bsky.convo.getMessages',
    'chat.bsky.convo.getLog',
    'chat.bsky.convo.getConvoMembers',
    'chat.bsky.convo.listConvoRequests',
    'chat.bsky.actor.getStatus',
    'chat.bsky.group.listJoinRequests',
    'chat.bsky.group.getJoinLinkPreviews',
  ]),
  POST: new Set([
    'chat.bsky.convo.sendMessage',
    'chat.bsky.convo.sendMessageBatch',
    'chat.bsky.convo.updateRead',
    'chat.bsky.convo.updateAllRead',
    'chat.bsky.convo.acceptConvo',
    'chat.bsky.convo.leaveConvo',
    'chat.bsky.convo.muteConvo',
    'chat.bsky.convo.unmuteConvo',
    'chat.bsky.convo.deleteMessageForSelf',
    'chat.bsky.convo.addReaction',
    'chat.bsky.convo.removeReaction',
    'chat.bsky.convo.lockConvo',
    'chat.bsky.convo.unlockConvo',
    'chat.bsky.group.createGroup',
    'chat.bsky.group.addMembers',
    'chat.bsky.group.removeMembers',
    'chat.bsky.group.editGroup',
    'chat.bsky.group.createJoinLink',
    'chat.bsky.group.editJoinLink',
    'chat.bsky.group.enableJoinLink',
    'chat.bsky.group.disableJoinLink',
    'chat.bsky.group.approveJoinRequest',
    'chat.bsky.group.rejectJoinRequest',
    'chat.bsky.group.updateJoinRequestsRead',
    'chat.bsky.group.requestJoin',
    'chat.bsky.group.withdrawJoinRequest',
  ]),
};
const MAX_QUERY_VALUES = 50;

export interface AtChatInternalRouteDeps {
  sidecarToken: string;
  /** The chat proxy, once the XRPC services are built (null when chat is off or not built yet). */
  getChatProxy: () => AtChatProxy | null;
  getIdentity: (webId: string) => Promise<IdentityBinding | null>;
}

type ChatRequest = {
  webId: string;
  method: 'GET' | 'POST';
  nsid: string;
  query: Array<[string, string]>;
  body?: unknown;
};

function parseRequest(raw: unknown): ChatRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { webId, method, nsid, query, body } = raw as Record<string, unknown>;
  if (typeof webId !== 'string' || webId.length > 2048) return null;
  try {
    if (new URL(webId).protocol !== 'https:' && new URL(webId).protocol !== 'http:') return null;
  } catch {
    return null;
  }
  if (method !== 'GET' && method !== 'POST') return null;
  if (typeof nsid !== 'string' || !ALLOWED_NSID[method].has(nsid)) return null;
  const pairs: Array<[string, string]> = [];
  if (query !== undefined) {
    if (!query || typeof query !== 'object' || Array.isArray(query)) return null;
    for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) {
        if (typeof item !== 'string' || item.length > 2048) return null;
        pairs.push([key, item]);
      }
    }
    if (pairs.length > MAX_QUERY_VALUES) return null;
  }
  if (method === 'GET' && body !== undefined) return null;
  return { webId, method, nsid, query: pairs, ...(method === 'POST' ? { body: body ?? {} } : {}) };
}

export function registerAtChatInternalRoute(app: FastifyInstance, deps: AtChatInternalRouteDeps): void {
  app.post('/internal/atproto/chat', async (req, reply) => {
    if (!bearerAuthorized(req, deps.sidecarToken)) return reply.code(401).send({ error: 'unauthorized' });
    reply.header('cache-control', 'no-store');
    const request = parseRequest(req.body);
    if (!request) return reply.code(400).send({ error: 'InvalidRequest', message: 'Not a chat request this route takes' });
    const proxy = deps.getChatProxy();
    if (!proxy) return reply.code(503).send({ error: 'ChatUnavailable', message: 'Bluesky chat is not available on this server' });
    const binding = await deps.getIdentity(request.webId);
    if (!binding?.atprotoDid || binding.atprotoSource === 'external') {
      return reply.code(404).send({ error: 'NoBlueskyAccount', message: 'This account has no Bluesky identity on this server' });
    }
    // The Pod provider vouched for the account (its Chat permission); the call goes out as the account itself.
    const session: AtSessionContext = {
      canonicalAccountId: binding.canonicalAccountId,
      did: binding.atprotoDid,
      handle: binding.atprotoHandle ?? binding.atprotoDid,
      scope: 'full',
    } as AtSessionContext;
    const result = await proxy.handle({
      method: request.method,
      nsid: request.nsid,
      rawQuery: new URLSearchParams(request.query).toString(),
      body: request.body,
      headers: {},
      session,
    });
    return reply.code(result.status).headers(result.headers).send(result.body);
  });
}
