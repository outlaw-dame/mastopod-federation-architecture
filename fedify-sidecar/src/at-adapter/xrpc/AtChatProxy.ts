/**
 * Passes chat.bsky.* XRPC calls on to Bluesky's chat service, the way the
 * reference PDS does (pipethrough):
 *
 *   - the client names the service in the `atproto-proxy` header
 *     ("did:web:api.bsky.chat#bsky_chat"); with no header, Bluesky's chat
 *     service is used;
 *   - the service's DID must be on the allowlist, and its endpoint is read
 *     from its DID document (did:web only, https only, cached);
 *   - the call goes out with a 60-second inter-service token for the caller's
 *     DID, the bare service DID as audience and the method as `lxm`. The Pod
 *     provider's signer builds and signs that token and refuses any other
 *     service or method;
 *   - chat needs full access, as on Bluesky: a password session, or an OAuth
 *     token with transition:chat.bsky or an `rpc:` grant for the method and
 *     service. App passwords are refused (this host
 *     has no "privileged" app passwords).
 *
 * Bluesky keeps chat messages on its own service; nothing is written to the
 * Pod or the repository here.
 *
 * The same pipethrough serves app.bsky.* reads (timeline, threads, profiles,
 * search, notifications) from Bluesky's AppView, "did:web:api.bsky.app#bsky_appview",
 * as a PDS does for the Bluesky app: createAppViewProxy. The account's private
 * app.bsky state (preferences, mutes, bookmarks) keeps its own routes here and
 * never goes out.
 *
 * One app.bsky method goes to a feed's own server instead: sendInteractions ("show less like this"), which apps
 * address to the feed's DID with the service id bsky_fg. Anyone may run a feed, so any DID is taken there, and that
 * server is reached only at a public address.
 *
 * Reports (com.atproto.moderation.createReport) go to the labeler the client names with the service id
 * atproto_labeler, Bluesky's own when it names none: createReportProxy. Anyone may run a labeler, so any DID is taken
 * there too, under the same address rule.
 */

import { ScopePermissions } from '@atproto/oauth-scopes';
import { fetch as undiciFetch } from 'undici';
import { parsePublicHttpUrl, publicDispatcher } from '../../utils/safeHttp.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';

export const DEFAULT_CHAT_SERVICE_DID = 'did:web:api.bsky.chat';
export const DEFAULT_CHAT_SERVICE_ID = 'bsky_chat';
export const DEFAULT_APPVIEW_SERVICE_DID = 'did:web:api.bsky.app';
export const DEFAULT_APPVIEW_SERVICE_ID = 'bsky_appview';
/** Bluesky's moderation service. */
export const DEFAULT_LABELER_SERVICE_DID = 'did:plc:ar7c4by46qjdydhdevvrndac';
export const LABELER_SERVICE_ID = 'atproto_labeler';
export const CREATE_REPORT = 'com.atproto.moderation.createReport';

const CHAT_LXM_RE = /^chat\.bsky\.[a-z][a-zA-Z0-9]{0,62}\.[a-z][a-zA-Z0-9]{0,62}$/;
const APPVIEW_LXM_RE = /^app\.bsky\.[a-z][a-zA-Z0-9]{0,62}\.[a-z][a-zA-Z0-9]{0,62}$/;
const SERVICE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const DID_WEB_RE = /^did:web:([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)$/;

/** Request headers passed on, as the reference PDS passes them. */
const FORWARDED_REQUEST_HEADERS = ['accept-language', 'atproto-accept-labelers', 'x-bsky-topics'] as const;
/** Response headers passed back. */
const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'atproto-content-labelers',
  'content-language',
  'atproto-repo-rev',
] as const;

/** One call to a service: the method, and the service as "did#id" (the audience of an `rpc:` grant). */
export interface AtServiceCall {
  lxm: string;
  aud: string;
}

/** What one pipethrough serves: its methods, its default service, and who may use it. */
export interface AtServiceProxyKind {
  /** The methods passed on, e.g. chat.bsky.<group>.<method>. */
  lxm: RegExp;
  defaultServiceDid: string;
  defaultServiceId: string;
  mayUse: (session: AtSessionContext, call: AtServiceCall) => boolean;
  /** Words for this service in error messages, e.g. "chat service". */
  label: string;
  /** Answer when mayUse refuses. */
  refusal: string;
}

export const CHAT_PROXY_KIND: AtServiceProxyKind = {
  lxm: CHAT_LXM_RE,
  defaultServiceDid: DEFAULT_CHAT_SERVICE_DID,
  defaultServiceId: DEFAULT_CHAT_SERVICE_ID,
  mayUse: (session, call) => sessionMayUseChat(session, call),
  label: 'chat service',
  refusal: 'Chat needs full access: sign in with your password or grant chat access',
};

export const APPVIEW_PROXY_KIND: AtServiceProxyKind = {
  lxm: APPVIEW_LXM_RE,
  defaultServiceDid: DEFAULT_APPVIEW_SERVICE_DID,
  defaultServiceId: DEFAULT_APPVIEW_SERVICE_ID,
  mayUse: (session, call) => sessionMayUseAppView(session, call),
  label: 'Bluesky app service',
  refusal: 'Reading through Bluesky needs the atproto access with transition:generic or an rpc: grant for this method',
};

export const REPORT_PROXY_KIND: AtServiceProxyKind = {
  lxm: /^com\.atproto\.moderation\.createReport$/,
  defaultServiceDid: DEFAULT_LABELER_SERVICE_DID,
  defaultServiceId: LABELER_SERVICE_ID,
  // As on Bluesky: any password or app-password session may report.
  mayUse: (session, call) => sessionMayUseAppView(session, call),
  label: 'moderation service',
  refusal: 'Reporting needs the atproto access with transition:generic or an rpc: grant for this method',
};

export interface ServiceAuthSigner {
  (req: { canonicalAccountId: string; did: string; aud: string; lxm: string }): Promise<{ token: string }>;
}

export interface AtChatProxyOptions {
  signServiceAuth: ServiceAuthSigner;
  /** What this pipethrough serves. Default: chat.bsky.* to Bluesky's chat service. */
  kind?: AtServiceProxyKind;
  /** Service DIDs calls may go to. Default: the kind's default service. */
  serviceDids?: readonly string[];
  fetchImpl?: typeof fetch;
  /** Reaches a feed's own server, or a labeler. Default: public addresses only. */
  feedFetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Largest response passed back (bytes). Default 4 MiB. */
  maxResponseBytes?: number;
  /** How long a resolved service endpoint is kept (ms). Default 1 hour. */
  endpointTtlMs?: number;
  now?: () => number;
}

/** A feed's own server is asked with a token for it alone, which the AppView hands on (reference PDS: getFeed). */
const GET_FEED = 'app.bsky.feed.getFeed';
const GET_FEED_SKELETON = 'app.bsky.feed.getFeedSkeleton';
/** The DID of a server anyone may run: a feed's, or a labeler's. */
const OPEN_SERVICE_DID_RE = /^(did:web:[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?|did:plc:[a-z2-7]{24})$/;
const MAX_FEED_SERVICES = 5000;
const SEND_INTERACTIONS = 'app.bsky.feed.sendInteractions';
const FEED_SERVICE_ID = 'bsky_fg';

/**
 * For servers anyone may name: only public addresses. Names are checked when the socket connects; an address written
 * out in the URL is never looked up, so it is checked before.
 */
const publicFetch = (async (url: string, init: object) => {
  if (!parsePublicHttpUrl(url)) throw new Error('Not a public address');
  return undiciFetch(url, { ...init, dispatcher: publicDispatcher() } as never);
}) as unknown as typeof fetch;

export interface AtChatProxyRequest {
  method: 'GET' | 'POST';
  /** The method NSID, e.g. chat.bsky.convo.sendMessage. */
  nsid: string;
  /** The raw query string, without '?'. */
  rawQuery: string;
  /** JSON body for POST. */
  body?: unknown;
  headers: Record<string, string | string[] | undefined>;
  session: AtSessionContext;
}

export interface AtChatProxyResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer | { error: string; message: string };
}

function xrpcError(status: number, error: string, message: string): AtChatProxyResponse {
  return { status, headers: { 'content-type': 'application/json' }, body: { error, message } };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

/**
 * Whether this session may use chat. Bluesky treats chat.bsky.* as privileged:
 * full access or a privileged app password, and for OAuth the
 * transition:chat.bsky scope, or an `rpc:` grant for the call.
 */
export function sessionMayUseChat(session: AtSessionContext, call?: AtServiceCall): boolean {
  if (session.oauthScopes) {
    return (
      (session.oauthScopes.includes('atproto') &&
        session.oauthScopes.includes('transition:generic') &&
        session.oauthScopes.includes('transition:chat.bsky')) ||
      (call !== undefined && oauthScopesAllowServiceCall(session.oauthScopes, call))
    );
  }
  if (session.scope !== 'full') return false;
  return !(typeof session.credential === 'string' && session.credential.startsWith('app:'));
}

/**
 * Whether this session may read through the AppView. Any password or app-password session may, as on Bluesky; an
 * OAuth token needs atproto with transition:generic, the scope the Bluesky app asks for, or an `rpc:` grant for the call.
 */
export function sessionMayUseAppView(session: AtSessionContext, call?: AtServiceCall): boolean {
  if (session.oauthScopes) {
    return (
      (session.oauthScopes.includes('atproto') && session.oauthScopes.includes('transition:generic')) ||
      (call !== undefined && oauthScopesAllowServiceCall(session.oauthScopes, call))
    );
  }
  return session.scope === 'full' || session.scope === 'app_password_restricted';
}

/** Whether an `rpc:` grant among these scopes covers the call: its method, and its service or any. */
export function oauthScopesAllowServiceCall(scopes: readonly string[], call: AtServiceCall): boolean {
  return (
    scopes.includes('atproto') &&
    new ScopePermissions(scopes).allowsRpc({ lxm: call.lxm, aud: call.aud } as Parameters<ScopePermissions['allowsRpc']>[0])
  );
}

/**
 * The service call an app.bsky.*, chat.bsky.* or report route stands for: the service the atproto-proxy header names, else
 * the one this server uses by default. Null for any other route, or a header that names no service.
 */
export function serviceCallOfRoute(path: string, atprotoProxy: string | undefined): AtServiceCall | null {
  const lxm = path.startsWith('/xrpc/') ? path.slice('/xrpc/'.length) : '';
  const kind = [APPVIEW_PROXY_KIND, CHAT_PROXY_KIND, REPORT_PROXY_KIND].find((k) => k.lxm.test(lxm));
  if (!kind) return null;
  const target = parseProxyHeader(atprotoProxy, { did: kind.defaultServiceDid, serviceId: kind.defaultServiceId });
  return target && { lxm, aud: `${target.did}#${target.serviceId}` };
}

export function parseProxyHeader(
  value: string | undefined,
  defaults: { did: string; serviceId: string } = { did: DEFAULT_CHAT_SERVICE_DID, serviceId: DEFAULT_CHAT_SERVICE_ID },
): { did: string; serviceId: string } | null {
  if (value === undefined || value === '') {
    return { did: defaults.did, serviceId: defaults.serviceId };
  }
  if (value.includes(' ')) return null;
  const hash = value.indexOf('#');
  if (hash <= 0 || hash === value.length - 1 || value.indexOf('#', hash + 1) !== -1) return null;
  const did = value.slice(0, hash);
  const serviceId = value.slice(hash + 1);
  if (!SERVICE_ID_RE.test(serviceId)) return null;
  return { did, serviceId };
}

/** The https origin a DID document names for one service, or null. */
export function serviceEndpointFromDidDoc(doc: unknown, did: string, serviceId: string): string | null {
  if (!doc || typeof doc !== 'object') return null;
  const record = doc as { id?: unknown; service?: unknown };
  if (record.id !== did || !Array.isArray(record.service)) return null;
  for (const entry of record.service) {
    if (!entry || typeof entry !== 'object') continue;
    const { id, serviceEndpoint } = entry as { id?: unknown; serviceEndpoint?: unknown };
    if (id !== `#${serviceId}` && id !== `${did}#${serviceId}`) continue;
    if (typeof serviceEndpoint !== 'string') return null;
    let url: URL;
    try {
      url = new URL(serviceEndpoint);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== '/' && url.pathname !== '') return null;
    return url.origin;
  }
  return null;
}

async function readBounded(res: Response, limit: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export class AtChatProxy {
  private readonly signServiceAuth: ServiceAuthSigner;
  private readonly kind: AtServiceProxyKind;
  private readonly serviceDids: ReadonlySet<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly feedFetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly endpointTtlMs: number;
  private readonly now: () => number;
  private readonly endpoints = new Map<string, { origin: string; expiresAt: number }>();
  private readonly pending = new Map<string, Promise<string | null>>();
  private readonly feedServices = new Map<string, { did: string; expiresAt: number }>();

  constructor(opts: AtChatProxyOptions) {
    this.signServiceAuth = opts.signServiceAuth;
    this.kind = opts.kind ?? CHAT_PROXY_KIND;
    this.serviceDids = new Set(opts.serviceDids?.length ? opts.serviceDids : [this.kind.defaultServiceDid]);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.feedFetchImpl = opts.feedFetchImpl ?? publicFetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.maxResponseBytes = opts.maxResponseBytes ?? 4 * 1024 * 1024;
    this.endpointTtlMs = opts.endpointTtlMs ?? 60 * 60 * 1000;
    this.now = opts.now ?? Date.now;
  }

  async handle(req: AtChatProxyRequest): Promise<AtChatProxyResponse> {
    const { kind } = this;
    if (!kind.lxm.test(req.nsid)) {
      return xrpcError(400, 'InvalidRequest', `Not a method of the ${kind.label}`);
    }
    const target = parseProxyHeader(headerValue(req.headers['atproto-proxy']), {
      did: kind.defaultServiceDid,
      serviceId: kind.defaultServiceId,
    });
    if (!target) return xrpcError(400, 'InvalidRequest', 'Invalid atproto-proxy header');
    if (!kind.mayUse(req.session, { lxm: req.nsid, aud: `${target.did}#${target.serviceId}` })) {
      return xrpcError(403, 'InvalidToken', kind.refusal);
    }
    const toFeed =
      kind === APPVIEW_PROXY_KIND &&
      req.method === 'POST' &&
      req.nsid === SEND_INTERACTIONS &&
      target.serviceId === FEED_SERVICE_ID &&
      OPEN_SERVICE_DID_RE.test(target.did);
    const toLabeler =
      kind === REPORT_PROXY_KIND &&
      req.method === 'POST' &&
      target.serviceId === LABELER_SERVICE_ID &&
      OPEN_SERVICE_DID_RE.test(target.did);
    if (kind === REPORT_PROXY_KIND && !toLabeler) {
      return xrpcError(400, 'InvalidRequest', 'A report goes to a labeler: name it as did#atproto_labeler');
    }
    if (!toFeed && !toLabeler && !this.serviceDids.has(target.did)) {
      return xrpcError(400, 'InvalidRequest', `This server passes these calls only to its allowed ${kind.label}`);
    }

    const send = toFeed || toLabeler ? this.feedFetchImpl : this.fetchImpl;
    const origin = await this.resolveEndpoint(target.did, target.serviceId, send);
    if (!origin) return xrpcError(502, 'UpstreamFailure', `Could not resolve the ${kind.label}`);

    const account = { canonicalAccountId: req.session.canonicalAccountId, did: req.session.did };
    let token: string | null = null;
    if (kind === APPVIEW_PROXY_KIND && req.nsid === GET_FEED) {
      const aud = await this.feedServiceOf(origin, new URLSearchParams(req.rawQuery).get('feed') ?? '');
      // A signer that doesn't know this method yet leaves the AppView's own token, which any feed that is the same for everyone takes.
      if (aud) token = await this.signServiceAuth({ ...account, aud, lxm: GET_FEED_SKELETON }).then((signed) => signed.token, () => null);
    }
    try {
      token ??= (await this.signServiceAuth({ ...account, aud: target.did, lxm: req.nsid })).token;
    } catch {
      return xrpcError(500, 'InternalServerError', `Could not sign the ${this.kind.label} token`);
    }

    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json' };
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = headerValue(req.headers[name]);
      if (value) headers[name] = value;
    }
    let body: string | undefined;
    if (req.method === 'POST') {
      body = JSON.stringify(req.body ?? {});
      headers['content-type'] = 'application/json';
    }

    const url = `${origin}/xrpc/${req.nsid}${req.rawQuery ? `?${req.rawQuery}` : ''}`;
    let res: Response;
    try {
      res = await send(url, {
        method: req.method,
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return xrpcError(502, 'UpstreamFailure', `The ${this.kind.label} did not answer`);
    }
    if (res.status >= 300 && res.status < 400) {
      return xrpcError(502, 'UpstreamFailure', `The ${this.kind.label} answered with a redirect`);
    }
    const payload = await readBounded(res, this.maxResponseBytes).catch(() => null);
    if (payload === null) return xrpcError(502, 'UpstreamFailure', `The ${this.kind.label} answer was too large or cut off`);

    const outHeaders: Record<string, string> = {};
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = res.headers.get(name);
      if (value) outHeaders[name] = value;
    }
    return { status: res.status, headers: outHeaders, body: payload };
  }

  /** The DID of the server that makes a feed, as the AppView knows it; null when it can't be told. */
  private async feedServiceOf(origin: string, feed: string): Promise<string | null> {
    if (!feed.startsWith('at://') || feed.length > 2048) return null;
    const known = this.feedServices.get(feed);
    if (known && known.expiresAt > this.now()) return known.did;
    try {
      const res = await this.fetchImpl(`${origin}/xrpc/app.bsky.feed.getFeedGenerator?${new URLSearchParams({ feed })}`, {
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status !== 200) return null;
      const raw = await readBounded(res, 256 * 1024);
      const did = raw ? (JSON.parse(raw.toString('utf8')) as { view?: { did?: unknown } })?.view?.did : null;
      if (typeof did !== 'string' || !OPEN_SERVICE_DID_RE.test(did)) return null;
      if (this.feedServices.size >= MAX_FEED_SERVICES) this.feedServices.delete(this.feedServices.keys().next().value!);
      this.feedServices.set(feed, { did, expiresAt: this.now() + this.endpointTtlMs });
      return did;
    } catch {
      return null;
    }
  }

  private async resolveEndpoint(did: string, serviceId: string, send: typeof fetch): Promise<string | null> {
    const key = `${did}#${serviceId}`;
    const cached = this.endpoints.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.origin;
    const inflight = this.pending.get(key);
    if (inflight) return inflight;
    const lookup = this.fetchEndpoint(did, serviceId, send).finally(() => this.pending.delete(key));
    this.pending.set(key, lookup);
    const origin = await lookup;
    if (origin) {
      if (this.endpoints.size >= MAX_FEED_SERVICES) this.endpoints.delete(this.endpoints.keys().next().value!);
      this.endpoints.set(key, { origin, expiresAt: this.now() + this.endpointTtlMs });
    }
    return origin;
  }

  private async fetchEndpoint(did: string, serviceId: string, send: typeof fetch): Promise<string | null> {
    const host = DID_WEB_RE.exec(did)?.[1];
    // did:plc only for a feed's server or a labeler; the allowed services are all did:web.
    if (!host && serviceId !== FEED_SERVICE_ID && serviceId !== LABELER_SERVICE_ID) return null;
    try {
      const res = await send(host ? `https://${host}/.well-known/did.json` : `https://plc.directory/${did}`, {
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status !== 200) return null;
      const raw = await readBounded(res, 64 * 1024);
      if (!raw) return null;
      return serviceEndpointFromDidDoc(JSON.parse(raw.toString('utf8')), did, serviceId);
    } catch {
      return null;
    }
  }
}

type AppViewAccount = { canonicalAccountId: string; atprotoDid?: string | null; atprotoHandle?: string | null; atprotoSource?: string | null };

const sessionOf = (account: AppViewAccount, did: string) =>
  ({ canonicalAccountId: account.canonicalAccountId, did, handle: account.atprotoHandle ?? did, scope: 'full' }) as AtSessionContext;

/**
 * One AppView read as an account hosted here, for what its owner asked an app for. Null when the account has no
 * ATProto identity on this server; throws "HTTP <status>" when the AppView refuses.
 */
export async function readAppViewAs(
  proxy: Pick<AtChatProxy, 'handle'>,
  binding: AppViewAccount,
  nsid: string,
  params: Record<string, string>,
): Promise<unknown | null> {
  if (!binding.atprotoDid || binding.atprotoSource === 'external') return null;
  const answer = await proxy.handle({
    method: 'GET',
    nsid,
    rawQuery: new URLSearchParams(params).toString(),
    headers: {},
    session: sessionOf(binding, binding.atprotoDid),
  });
  if (answer.status !== 200 || !Buffer.isBuffer(answer.body)) throw new Error(`HTTP ${answer.status} from the AppView`);
  return JSON.parse(answer.body.toString('utf8'));
}

/**
 * What an account hosted here tells a feed about its posts (app.bsky.feed.sendInteractions), sent to the feed's own
 * server. Null when the account has no ATProto identity on this server; throws "HTTP <status>" when it isn't taken.
 */
export async function sendFeedInteractionsAs(
  proxy: Pick<AtChatProxy, 'handle'>,
  binding: AppViewAccount,
  service: string,
  body: object,
): Promise<true | null> {
  if (!binding.atprotoDid || binding.atprotoSource === 'external') return null;
  const answer = await proxy.handle({
    method: 'POST',
    nsid: SEND_INTERACTIONS,
    rawQuery: '',
    body,
    headers: { 'atproto-proxy': `${service}#${FEED_SERVICE_ID}` },
    session: sessionOf(binding, binding.atprotoDid),
  });
  if (answer.status !== 200) throw new Error(`HTTP ${answer.status} from the feed's server`);
  return true;
}

/** app.bsky.* reads passed on to Bluesky's AppView (or the allowed AppViews), as a PDS does for the Bluesky app. */
export function createAppViewProxy(opts: Omit<AtChatProxyOptions, 'kind'>): AtChatProxy {
  return new AtChatProxy({ ...opts, kind: APPVIEW_PROXY_KIND });
}

/** com.atproto.moderation.createReport passed on to the labeler the client names, as a PDS does. */
export function createReportProxy(opts: Omit<AtChatProxyOptions, 'kind' | 'serviceDids'>): AtChatProxy {
  return new AtChatProxy({ ...opts, kind: REPORT_PROXY_KIND });
}
