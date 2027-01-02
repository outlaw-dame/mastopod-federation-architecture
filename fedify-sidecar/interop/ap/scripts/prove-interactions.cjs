'use strict';

// Posts and interactions between a Pod and a real server, in both directions, after the Pod
// follows the server's interop account (assert-real-follow-accepted.sh). Run from
// activitypods/pod-provider/backend so moleculer resolves from its node_modules:
//
//   node prove-interactions.cjs <family> <remote-base-url> <remote-actor-uri> <pod-webId> <pod-dataset>
//
//   family      mastodon-api (Mastodon, GoToSocial, Akkoma, Pleroma, Pixelfed, Friendica, Iceshrimp.NET)
//               or misskey-api (Misskey, Sharkey, Catodon)
//   env         AP_INTEROP_REMOTE_TOKEN   the server's API token for its interop account
//               AP_INTEROP_CA             the fixture's root CA (runtime/certs/rootCA.crt)
//               AP_INTEROP_ROUTER_HOST    where the proof router listens (default 127.0.0.1:443)
//               AP_INTEROP_SKIP           comma-separated steps the server can't do (each is reported as unsupported)
//               AP_INTEROP_OLD_POSTS      1 to also bring the server's posts into the Pod (prove-old-posts.cjs)
//               AP_INTEROP_OLD_POSTS_MANY how many more posts to write and bring, timed
//               AP_INTEROP_OWN_DOMAIN     a domain to use as the Pod account's own (prove-own-domain.cjs)
//               AP_INTEROP_NAME_ACCOUNT   a script that adds an account to those the server's user has (Mastodon)
//               AP_INTEROP_STEP_SECONDS   how long one step may wait (default 90)
//
// Each step prints one JSON line ({step, ok, ms, ...}); the last line is the summary. A step the
// server has no way to do is reported with ok:null and why, never as a pass. Exits 1 if any
// step that ran failed.

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const { execFileSync } = require('child_process');
const { AS_PUBLIC, idOf, asArray, httpsUrl, fetchActor, TRANSPORTER_URL, TIMEOUT_MS, localRequire } = require('./pod-exchange.cjs');
const { runOldPosts, runMoveOut } = require('./prove-old-posts.cjs');
const { runOwnDomain } = require('./prove-own-domain.cjs');

const { ServiceBroker } = localRequire('moleculer');

const STEP_MS = Math.min(Number(process.env.AP_INTEROP_STEP_SECONDS || 90), 600) * 1000;
const SKIP = new Set((process.env.AP_INTEROP_SKIP || '').split(',').map(s => s.trim()).filter(Boolean));
// Friendica: a deleted post counts as gone once the Pod account's timeline there no longer lists it.
const DELETE_SEEN_IN_ACCOUNT_LIST = process.env.AP_INTEROP_DELETE_SEEN === 'account-list';
const FEP044F = 'https://w3id.org/fep/044f#';

const marker = label => `apinterop${label}${crypto.randomBytes(6).toString('hex')}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(label, fn) {
  const deadline = Date.now() + STEP_MS;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = { error: error.message };
    }
    await sleep(1000);
  }
  throw Object.assign(new Error(`${label}: not seen within ${STEP_MS / 1000}s`), { last });
}

// ---------------------------------------------------------------------------------------------
// HTTPS to the server through the proof router, verified against the fixture's own CA.

function remoteHttp(baseUrl) {
  const base = new URL(baseUrl);
  const [routerHost, routerPort] = (process.env.AP_INTEROP_ROUTER_HOST || '127.0.0.1:443').split(':');
  const ca = process.env.AP_INTEROP_CA ? fs.readFileSync(process.env.AP_INTEROP_CA) : undefined;
  let token = process.env.AP_INTEROP_REMOTE_TOKEN || '';
  const call = function call(method, path, body, { form = false, authInBody = false, accept = 'application/json', cookie = '', noAuth = false, contentType = '' } = {}) {
    return new Promise((resolve, reject) => {
      let payload;
      const headers = { host: base.host, accept, 'user-agent': 'ap-interop-proof/1.0' };
      if (body !== undefined) {
        const value = authInBody ? { ...body, i: token } : body;
        payload = Buffer.isBuffer(value) ? value : Buffer.from(form ? new URLSearchParams(value).toString() : JSON.stringify(value));
        headers['content-type'] = contentType || (form ? 'application/x-www-form-urlencoded' : 'application/json');
        headers['content-length'] = payload.length;
      }
      // A token of the form basic:<user>:<password> is sent as HTTP Basic (Friendica's API takes it).
      if (token && !authInBody && !noAuth) {
        headers.authorization = token.startsWith('basic:') ? `Basic ${Buffer.from(token.slice(6)).toString('base64')}` : `Bearer ${token}`;
      }
      if (cookie) headers.cookie = cookie;
      const req = https.request(
        { host: routerHost, port: Number(routerPort || 443), servername: base.hostname, ca, method, path, headers, timeout: 30_000 },
        res => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { text += chunk; });
          res.on('end', () => {
            let json = null;
            try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
            resolve({ status: res.statusCode, json, text: text.slice(0, 600), body: text, headers: res.headers });
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error(`${method} ${path} timed out`)));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  };
  call.setToken = value => { token = value; };
  // A PNG with other fields, as a web form sends it. Misskey takes its token as one of the fields.
  call.upload = async (path, png, fields, { tokenField = '' } = {}) => {
    const form = new FormData();
    for (const [name, value] of Object.entries({ ...fields, ...(tokenField ? { [tokenField]: token } : {}) })) form.append(name, value);
    form.append('file', new Blob([png], { type: 'image/png' }), 'picture.png');
    const request = new Response(form);
    return call('POST', path, Buffer.from(await request.arrayBuffer()), { contentType: request.headers.get('content-type'), noAuth: Boolean(tokenField) });
  };
  return call;
}

// An OAuth token through the sign-in page (GoToSocial allows no password grant): register an app, sign in with
// the account's email and password, approve the app on the authorize page, and trade the out-of-band code.
async function signInGrant(call) {
  const email = process.env.AP_INTEROP_REMOTE_LOGIN;
  const password = process.env.AP_INTEROP_REMOTE_PASSWORD;
  if (!email || !password) return;
  const redirect = 'urn:ietf:wg:oauth:2.0:oob';
  const app = ok2xx(await call('POST', '/api/v1/apps', { client_name: 'ap-interop', redirect_uris: redirect, scopes: 'read write' }, { noAuth: true }), 'app registration');
  const jar = new Map();
  const keep = res => {
    for (const line of [].concat(res.headers?.['set-cookie'] || [])) {
      const [pair] = line.split(';');
      const at = pair.indexOf('=');
      if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
    return res;
  };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const authorize = `/oauth/authorize?${new URLSearchParams({ client_id: app.client_id, redirect_uri: redirect, response_type: 'code', scope: 'read write' })}`;
  keep(await call('GET', authorize, undefined, { accept: 'text/html', cookie: cookie(), noAuth: true }));
  const signIn = keep(await call('POST', '/auth/sign_in', { username: email, password }, { form: true, accept: 'text/html', cookie: cookie(), noAuth: true }));
  if (signIn.status >= 400) throw new Error(`sign-in: HTTP ${signIn.status}`);
  keep(await call('GET', authorize, undefined, { accept: 'text/html', cookie: cookie(), noAuth: true }));
  const approved = keep(await call('POST', '/oauth/authorize', {}, { form: true, accept: 'text/html', cookie: cookie(), noAuth: true }));
  // The code is in the address the approval redirects to (/oauth/oob?code=...), and shown on that page.
  let code = null;
  let page = approved;
  for (let hops = 0; hops < 4 && !code; hops += 1) {
    const location = page.headers?.location;
    if (location) code = new URL(location, 'https://remote.invalid').searchParams.get('code');
    if (code || !(page.status >= 300 && page.status < 400 && location)) break;
    const next = new URL(location, 'https://remote.invalid');
    page = keep(await call('GET', `${next.pathname}${next.search}`, undefined, { accept: 'text/html', cookie: cookie(), noAuth: true }));
  }
  if (!code) code = (page.body || '').match(/<code[^>]*>\s*([A-Za-z0-9_-]{16,})\s*<\/code>/)?.[1] || null;
  if (!code) throw new Error(`the authorize page gave no code (HTTP ${approved.status}, then ${page.status})`);
  const grant = ok2xx(
    await call('POST', '/oauth/token', { grant_type: 'authorization_code', code: code.trim(), client_id: app.client_id, client_secret: app.client_secret, redirect_uri: redirect }, { noAuth: true }),
    'code grant'
  );
  if (!grant?.access_token) throw new Error('the server gave no access token');
  call.setToken(grant.access_token);
}

// An OAuth token through Iceshrimp.NET's authorize page, which takes the user name and password on the page itself
// (it allows no password grant): register an app, post the page's form with its anti-forgery token, and trade the
// out-of-band code the page then shows.
async function authorizeFormGrant(call) {
  const username = process.env.AP_INTEROP_REMOTE_LOGIN;
  const password = process.env.AP_INTEROP_REMOTE_PASSWORD;
  if (!username || !password) return;
  const redirect = 'urn:ietf:wg:oauth:2.0:oob';
  const app = ok2xx(await call('POST', '/api/v1/apps', { client_name: 'ap-interop', redirect_uris: redirect, scopes: 'read write follow' }, { noAuth: true }), 'app registration');
  const jar = new Map();
  const keep = res => {
    for (const line of [].concat(res.headers?.['set-cookie'] || [])) {
      const [pair] = line.split(';');
      const at = pair.indexOf('=');
      if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
    return res;
  };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const authorize = `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: app.client_id, redirect_uri: redirect, scope: 'read write follow' })}`;
  const page = keep(await call('GET', authorize, undefined, { accept: 'text/html', noAuth: true }));
  const antiForgery = (page.body || '').match(/name="__RequestVerificationToken" value="([^"]+)"/)?.[1];
  if (!antiForgery) throw new Error(`the authorize page has no form (HTTP ${page.status})`);
  const approved = keep(await call('POST', authorize, {
    _handler: 'oauth-authorize', __RequestVerificationToken: antiForgery, 'Model.Username': username, 'Model.Password': password
  }, { form: true, accept: 'text/html', cookie: cookie(), noAuth: true }));
  const location = approved.headers?.location;
  let code = location ? new URL(location, 'https://remote.invalid').searchParams.get('code') : null;
  if (!code) code = (approved.body || '').match(/<(?:code|pre|input)[^>]*>\s*([A-Za-z0-9_-]{16,})\s*</)?.[1] || null;
  if (!code) throw new Error(`the authorize page gave no code (HTTP ${approved.status})`);
  const grant = ok2xx(
    await call('POST', '/oauth/token', { grant_type: 'authorization_code', code, client_id: app.client_id, client_secret: app.client_secret, redirect_uri: redirect }, { form: true, noAuth: true }),
    'code grant'
  );
  if (!grant?.access_token) throw new Error('the server gave no access token');
  call.setToken(grant.access_token);
}

// An OAuth token by the password grant (Akkoma, Pleroma and others that allow it), when no token was given.
async function passwordGrant(call) {
  const username = process.env.AP_INTEROP_REMOTE_LOGIN;
  const password = process.env.AP_INTEROP_REMOTE_PASSWORD;
  if (!username || !password) return;
  const app = ok2xx(
    await call('POST', '/api/v1/apps', { client_name: 'ap-interop', redirect_uris: 'urn:ietf:wg:oauth:2.0:oob', scopes: 'read write follow' }),
    'app registration'
  );
  const grant = ok2xx(
    await call('POST', '/oauth/token', {
      grant_type: 'password',
      client_id: app.client_id,
      client_secret: app.client_secret,
      username,
      password,
      scope: 'read write follow'
    }),
    'password grant'
  );
  if (!grant?.access_token) throw new Error('the server gave no access token');
  call.setToken(grant.access_token);
}

function ok2xx(res, what) {
  if (res.status < 200 || res.status >= 300) throw new Error(`${what}: HTTP ${res.status} ${res.text}`);
  return res.json;
}

const textOf = html => String(html || '').replace(/<[^>]*>/g, ' ');

// ---------------------------------------------------------------------------------------------
// Server families. Each speaks for the server's interop account through its own client API.

function mastodonApi(call) {
  const quoteOf = status => {
    const q = status?.quote;
    return idOf(q?.quoted_status) || q?.quoted_status_id || status?.pleroma?.quote_id || status?.quote_id || (q && typeof q === 'object' && !('state' in q) ? idOf(q) : null) || null;
  };
  return {
    async resolveAccount(uri) {
      const res = ok2xx(await call('GET', `/api/v2/search?type=accounts&resolve=true&limit=5&q=${encodeURIComponent(uri)}`), 'account search');
      const account = asArray(res?.accounts).find(a => a.uri === uri || a.url === uri) || asArray(res?.accounts)[0];
      if (!account) throw new Error(`the server could not find ${uri}`);
      return account.id;
    },
    async findByHandle(handle) {
      const res = ok2xx(await call('GET', `/api/v2/search?type=accounts&resolve=true&limit=5&q=${encodeURIComponent(handle)}`), 'account search');
      return asArray(res?.accounts).map(a => ({ id: a.id, uri: a.uri || a.url, shown: a.acct }));
    },
    async shownAs(accountId) {
      return ok2xx(await call('GET', `/api/v1/accounts/${accountId}`), 'account').acct;
    },
    // Where the server says the account moved to; null when it says nothing.
    async movedTo(accountId) {
      return ok2xx(await call('GET', `/api/v1/accounts/${accountId}`), 'account').moved?.id ?? null;
    },
    async follow(accountId) {
      ok2xx(await call('POST', `/api/v1/accounts/${accountId}/follow`, {}), 'follow');
    },
    async following(accountId) {
      const rel = ok2xx(await call('GET', `/api/v1/accounts/relationships?id[]=${accountId}`), 'relationships');
      return asArray(rel)[0]?.following === true;
    },
    async findPost(accountId, text) {
      const list = ok2xx(await call('GET', `/api/v1/accounts/${accountId}/statuses?limit=40`), 'account statuses');
      const status = asArray(list).find(s => textOf(s.content).includes(text));
      return status ? { id: status.id, uri: status.uri, quote: quoteOf(status) } : null;
    },
    // Friendica's statuses/:id serves a deleted post until a later job removes it; its account
    // timeline leaves deleted posts out at once. Used only where the lane asks for it.
    async goneFromAccount(accountId, id) {
      const list = ok2xx(await call('GET', `/api/v1/accounts/${accountId}/statuses?limit=40`), 'account statuses');
      return !asArray(list).some(s => String(s.id) === String(id));
    },
    async getPost(id) {
      const res = await call('GET', `/api/v1/statuses/${id}`);
      if (res.status === 404) return { gone: true };
      const status = ok2xx(res, 'status');
      return { id: status.id, uri: status.uri, text: textOf(status.content), quote: quoteOf(status), quoteState: status.quote?.state };
    },
    async post(text, { quoteId, replyTo, mediaId, followersOnly } = {}) {
      const body = {
        status: text,
        visibility: followersOnly ? 'private' : 'public',
        ...(replyTo ? { in_reply_to_id: replyTo } : {}),
        ...(mediaId ? { media_ids: [mediaId] } : {}),
        ...(quoteId ? { quoted_status_id: quoteId, quote_id: quoteId } : {})
      };
      const status = ok2xx(await call('POST', '/api/v1/statuses', body), 'post');
      return { id: status.id, uri: status.uri, quote: quoteOf(status), quoteState: status.quote?.state };
    },
    apId: post => post.uri,
    async upload(png, description) {
      return ok2xx(await call.upload('/api/v2/media', png, { description }), 'upload').id;
    },
    // "I also have that other account", as its owner says it. Mastodon has this only on its settings page.
    async nameAccount(handle, uri) {
      if (process.env.AP_INTEROP_NAME_ACCOUNT) {
        execFileSync('sh', [process.env.AP_INTEROP_NAME_ACCOUNT, handle], { stdio: ['ignore', 'ignore', 'inherit'] });
        return;
      }
      ok2xx(await call('POST', '/api/v1/accounts/alias', { also_known_as_uris: [uri] }), 'alias');
    },
    async edit(id, text) {
      ok2xx(await call('PUT', `/api/v1/statuses/${id}`, { status: text }), 'edit');
    },
    async like(id) { ok2xx(await call('POST', `/api/v1/statuses/${id}/favourite`, {}), 'like'); },
    async repost(id) { ok2xx(await call('POST', `/api/v1/statuses/${id}/reblog`, {}), 'repost'); },
    async remove(id) { ok2xx(await call('DELETE', `/api/v1/statuses/${id}`), 'delete'); },
    async likedBy(id, accountId) {
      return asArray(ok2xx(await call('GET', `/api/v1/statuses/${id}/favourited_by`), 'liked by')).some(a => a.id === accountId);
    },
    async repostedBy(id, accountId) {
      return asArray(ok2xx(await call('GET', `/api/v1/statuses/${id}/reblogged_by`), 'reposted by')).some(a => a.id === accountId);
    }
  };
}

function misskeyApi(call, origin) {
  const api = async (endpoint, body = {}) => ok2xx(await call('POST', `/api/${endpoint}`, body, { authInBody: true }), endpoint);
  const quoteOf = note => (note?.renoteId && note?.text ? note.renoteId : null);
  const uriOf = note => note.uri || null;
  return {
    async resolveAccount(uri) {
      const res = await api('ap/show', { uri });
      if (res?.type !== 'User') throw new Error(`the server could not find ${uri}`);
      return res.object.id;
    },
    async findByHandle(handle) {
      const [username, host] = handle.replace(/^@/, '').split('@');
      const user = await api('users/show', { username, host });
      return [{ id: user.id, uri: user.uri, shown: `${user.username}@${user.host}` }];
    },
    async shownAs(userId) {
      const user = await api('users/show', { userId });
      return `${user.username}@${user.host}`;
    },
    async follow(userId) { await api('following/create', { userId }); },
    async following(userId) {
      const users = await api('users/relation', { userId });
      return asArray(users)[0]?.isFollowing === true || users?.isFollowing === true;
    },
    async findPost(userId, text) {
      const notes = await api('users/notes', { userId, limit: 40 });
      const note = asArray(notes).find(n => String(n.text || n.cw || '').includes(text) || textOf(n.text).includes(text));
      return note ? { id: note.id, uri: uriOf(note), quote: quoteOf(note) } : null;
    },
    async getPost(noteId) {
      const res = await call('POST', '/api/notes/show', { noteId }, { authInBody: true });
      if (res.status === 400 || res.status === 404) return { gone: true };
      const note = ok2xx(res, 'notes/show');
      return { id: note.id, uri: uriOf(note), text: String(note.text || ''), quote: quoteOf(note) };
    },
    apId: post => `${origin}/notes/${post.id}`,
    async upload(png, comment) {
      return ok2xx(await call.upload('/api/drive/files/create', png, { comment }, { tokenField: 'i' }), 'upload').id;
    },
    async nameAccount(handle) { await api('i/update', { alsoKnownAs: [handle] }); },
    async post(text, { quoteId, replyTo, mediaId, followersOnly } = {}) {
      const res = await api('notes/create', {
        text,
        visibility: followersOnly ? 'followers' : 'public',
        ...(quoteId ? { renoteId: quoteId } : {}),
        ...(replyTo ? { replyId: replyTo } : {}),
        ...(mediaId ? { fileIds: [mediaId] } : {})
      });
      return { id: res.createdNote.id, uri: null, quote: quoteOf(res.createdNote) };
    },
    // Sharkey and Catodon name it notes/edit; a Misskey build that has edits, notes/update.
    async edit(noteId, text) {
      const res = await call('POST', '/api/notes/edit', { i: undefined, editId: noteId, noteId, text, visibility: 'public' }, { authInBody: true });
      if (res.status >= 200 && res.status < 300) return;
      await api('notes/update', { noteId, text });
    },
    async like(noteId) { await api('notes/reactions/create', { noteId, reaction: '👍' }); },
    async repost(noteId) { await api('notes/create', { renoteId: noteId, visibility: 'public' }); },
    async remove(noteId) { await api('notes/delete', { noteId }); },
    async likedBy(noteId, userId) {
      return asArray(await api('notes/reactions', { noteId, limit: 100 })).some(r => r.user?.id === userId);
    },
    async repostedBy(noteId, userId) {
      return asArray(await api('notes/renotes', { noteId, limit: 100 })).some(n => n.userId === userId || n.user?.id === userId);
    }
  };
}

// The threadiverse (Lemmy's API, v3, or PieFed's, which follows it with a few names changed): the interop account
// is a community the Pod follows; the server's posts come from the admin, and reach the Pod as the community's Announce.
function lemmyApi(call, flavor = 'lemmy') {
  const piefed = flavor === 'piefed';
  const prefix = piefed ? '/api/alpha' : '/api/v3';
  const v3 = async (method, path, body) => ok2xx(await call(method, `${prefix}/${path}`, body), path);
  const postText = post => `${post.name ?? post.title ?? ''} ${post.body || ''}`;
  const commentText = comment => String(comment.content ?? comment.body ?? '');
  return {
    async login(username, password) {
      const res = await v3('POST', 'user/login', piefed ? { username, password } : { username_or_email: username, password });
      if (!res?.jwt) throw new Error(`${piefed ? 'PieFed' : 'Lemmy'} gave no token`);
      call.setToken(res.jwt);
    },
    async community(name) {
      return (await v3('GET', `community?name=${encodeURIComponent(name)}`)).community_view.community;
    },
    async findPost(communityName, text) {
      const list = await v3('GET', `post/list?community_name=${encodeURIComponent(communityName)}&sort=New&limit=30`);
      const view = asArray(list.posts).find(p => postText(p.post).includes(text));
      return view ? { id: view.post.id, uri: view.post.ap_id } : null;
    },
    async getPost(id) {
      const res = await call('GET', `${prefix}/post?id=${id}`);
      if (res.status === 404 || res.status === 400) return { gone: true };
      const view = ok2xx(res, 'post').post_view;
      return { id, uri: view.post.ap_id, text: postText(view.post), gone: view.post.deleted || view.post.removed, upvotes: view.counts?.upvotes ?? view.counts?.score ?? 0 };
    },
    async findComment(postId, text) {
      const list = await v3('GET', `comment/list?post_id=${postId}&sort=New&limit=50`);
      const view = asArray(list.comments).find(c => commentText(c.comment).includes(text));
      return view ? { id: view.comment.id, uri: view.comment.ap_id } : null;
    },
    async post(communityId, name, body) {
      const view = (await v3('POST', 'post', { [piefed ? 'title' : 'name']: name, community_id: communityId, body })).post_view;
      return { id: view.post.id, uri: view.post.ap_id };
    },
    async comment(postId, content) {
      const view = (await v3('POST', 'comment', { post_id: postId, [piefed ? 'body' : 'content']: content })).comment_view;
      return { id: view.comment.id, uri: view.comment.ap_id };
    },
    async edit(postId, body) { await v3('PUT', 'post', { post_id: postId, body }); },
    async remove(postId) { await v3('POST', 'post/delete', { post_id: postId, deleted: true }); },
    async vote(postId) { await v3('POST', 'post/like', { post_id: postId, score: 1 }); },
    async resolve(uri) {
      const res = await v3('GET', `resolve_object?q=${encodeURIComponent(uri)}`);
      return res.post?.post?.id ?? null;
    }
  };
}

// An activity, or what a community Announce carries (Lemmy shares its members' activities that way).
const unwrapped = activity =>
  activity?.type === 'Announce' && activity.object && typeof activity.object === 'object' ? activity.object : activity;

async function runThreadiverse({ step, needs, state, pod, remote, community, remoteActor }) {
  await remote.login(process.env.AP_INTEROP_REMOTE_LOGIN, process.env.AP_INTEROP_REMOTE_PASSWORD);
  const group = await remote.community(community);
  state.communityId = group.id;

  // Pod -> server: a post in the community, then a server vote and a server comment on it.
  const m1 = marker('podpost');
  await step('pod-post-reaches-server', async () => {
    state.podNote = await pod.postToGroup(remoteActor, { name: `Pod post ${m1}`, content: `<p>Pod post ${m1}</p>` });
    const seen = await until('post', () => remote.findPost(community, m1));
    state.podNoteRemoteId = seen.id;
    return { podNote: state.podNote, remoteId: seen.id };
  });
  if (needs('podNote', 'podNoteRemoteId')) {
    await step('server-like-reaches-pod', async () => {
      await remote.vote(state.podNoteRemoteId);
      const a = await pod.awaitInbox('vote', x => ['Like', 'EmojiReact'].includes(unwrapped(x).type) && idOf(unwrapped(x).object) === state.podNote);
      return { type: unwrapped(a).type, viaGroup: a.type === 'Announce' };
    });
    const mr = marker('serverreply');
    await step('server-reply-reaches-pod', async () => {
      await remote.comment(state.podNoteRemoteId, `Server reply ${mr}`);
      await pod.awaitInbox('reply', x => unwrapped(x).type === 'Create' && JSON.stringify(x).includes(mr));
    });
    const m2 = marker('podedit');
    await step('pod-edit-reaches-server', async () => {
      await pod.editInGroup(state.podNote, remoteActor, { content: `<p>Pod post edited ${m2}</p>` });
      await until('edit', async () => (await remote.getPost(state.podNoteRemoteId)).text?.includes(m2));
    });
  }

  // Server -> Pod: a post in the community, which the Pod gets because it follows the community.
  const m3 = marker('serverpost');
  await step('server-post-reaches-pod', async () => {
    const post = await remote.post(state.communityId, `Server post ${m3}`, `Server post ${m3}`);
    state.serverPost = post.id;
    state.serverPostUri = post.uri;
    try {
      await pod.awaitInbox('post', x => unwrapped(x).type === 'Create' && JSON.stringify(x).includes(m3));
    } catch (error) {
      // Say whether the Pod knows it follows the community: the shared inbox delivers by that index.
      error.last = await pod.followDiagnostics(remoteActor).catch(e => ({ error: e.message }));
      throw error;
    }
    return { serverPostUri: post.uri };
  });
  if (needs('serverPost', 'serverPostUri')) {
    await step('pod-like-reaches-server', async () => {
      // Lemmy upvotes a post for its author when it is made, so the Pod's vote is the count going up.
      const before = Number((await remote.getPost(state.serverPost)).upvotes) || 0;
      await pod.likeInGroup(state.serverPostUri, remoteActor);
      await until('vote', async () => Number((await remote.getPost(state.serverPost)).upvotes) > before);
      return { upvotesBefore: before };
    });
    const m4 = marker('podreply');
    await step('pod-reply-reaches-server', async () => {
      await pod.postToGroup(remoteActor, { content: `<p>Pod reply ${m4}</p>`, inReplyTo: state.serverPostUri });
      await until('reply', () => remote.findComment(state.serverPost, m4));
    });
    const m5 = marker('serveredit');
    await step('server-edit-reaches-pod', async () => {
      await remote.edit(state.serverPost, `Server post edited ${m5}`);
      await pod.awaitInbox('edit', x => unwrapped(x).type === 'Update' && JSON.stringify(x).includes(m5));
    });
    await step('server-delete-reaches-pod', async () => {
      await remote.remove(state.serverPost);
      await pod.awaitInbox('delete', x => unwrapped(x).type === 'Delete' && idOf(unwrapped(x).object) === state.serverPostUri);
    });
  }
  if (needs('podNote', 'podNoteRemoteId')) {
    await step('pod-delete-reaches-server', async () => {
      await pod.removeInGroup(state.podNote, remoteActor);
      await until('delete', async () => (await remote.getPost(state.podNoteRemoteId)).gone === true);
    });
  }
  // The threadiverse has no reposts or quote posts, and its people follow communities, not people.
  for (const name of ['server-follow-accepted-by-pod', 'server-repost-reaches-pod', 'server-quote-reaches-pod', 'pod-repost-reaches-server', 'pod-quote-reaches-server']) {
    SKIP.add(name);
    await step(name, async () => {});
  }
}

// Misskey-family servers name local notes by id; the AP id is <base>/notes/<id>.
function apIdOf(family, baseUrl, post) {
  if (post.uri) return post.uri;
  if (family === 'misskey-api') return `${new URL(baseUrl).origin}/notes/${post.id}`;
  throw new Error('the server gave no ActivityPub id for its post');
}

// ---------------------------------------------------------------------------------------------
// The Pod side: one broker for the whole run, and one inbox listener that keeps what arrives.

// The server's own id for its actor: Mastodon 4.5 names actors /ap/users/<id> and keeps
// /users/<name> as an alias, so activities carry an id other than the one the lane follows.
async function canonicalActorIds(call, remoteActor) {
  const ids = new Set([remoteActor]);
  try {
    const res = await new Promise((resolve, reject) => {
      const url = new URL(remoteActor);
      call('GET', `${url.pathname}${url.search}`, undefined, { accept: 'application/activity+json' }).then(resolve, reject);
    });
    if (res.status === 200 && typeof res.json?.id === 'string') ids.add(res.json.id);
  } catch {
    /* the alias alone */
  }
  return ids;
}

async function startPod(webId, dataset, remoteActors) {
  const broker = new ServiceBroker({
    nodeID: `ap-interactions-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    logger: false,
    transporter: TRANSPORTER_URL,
    requestTimeout: TIMEOUT_MS,
    retryPolicy: { enabled: false }
  });
  const received = [];
  broker.createService({
    name: `ap-interactions-inbox-${crypto.randomBytes(6).toString('hex')}`,
    events: {
      'activitypub.inbox.received'(ctx) {
        const activity = ctx.params?.activity;
        if (!remoteActors.has(idOf(activity?.actor))) return;
        if (!asArray(ctx.params?.recipients).map(idOf).includes(webId)) return;
        received.push(activity);
      }
    }
  });
  await broker.start();
  await broker.waitForServices(['activitypub.inbox', 'activitypub.outbox', 'ldp.resource'], TIMEOUT_MS);
  await sleep(3000); // let the backend's registry learn the listener before anything is sent
  const actor = await fetchActor(webId);
  const meta = { webId, dataset };
  const send = activity =>
    broker.call('activitypub.outbox.post', { collectionUri: actor.outbox, actor: webId, ...activity }, {
      meta,
      requestID: `ap-interactions-${crypto.randomBytes(12).toString('hex')}`
    });
  const audience = extra => ({ to: [AS_PUBLIC, ...extra], cc: [actor.followers] });

  return {
    actor,
    received,
    // What the owner's browser holds after they sign in.
    async ownerToken() {
      return broker.call('auth.jwt.generateServerSignedToken', { payload: { webId } });
    },
    // A document of another server, as the Pod reads it for its owner.
    async read(url) {
      return broker.call('fediverse-move.fetchDocument', { url, signAs: webId });
    },
    async query(query) {
      return broker.call('triplestore.query', { query, accept: 'application/json', dataset, webId: 'system' });
    },
    stop: () => broker.stop(),
    awaitInbox(label, match) {
      return until(label, async () => received.find(match) || null);
    },
    async post(content, { quote, extraTo = [] } = {}) {
      const note = {
        type: 'Note',
        attributedTo: webId,
        content,
        ...audience(extraTo),
        ...(quote
          ? {
              '@context': ['https://www.w3.org/ns/activitystreams', { quote: { '@id': `${FEP044F}quote`, '@type': '@id' }, quoteUrl: 'as:quoteUrl', _misskey_quote: 'https://misskey-hub.net/ns/#_misskey_quote' }],
              quote,
              quoteUrl: quote,
              _misskey_quote: quote,
              tag: [{ type: 'Link', mediaType: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"', href: quote }]
            }
          : {})
      };
      const result = await send({ type: 'Create', object: note, ...audience(extraTo) });
      const objectId = idOf(result?.object);
      if (!objectId) throw new Error('the Pod outbox did not keep the Create and its Note');
      return objectId;
    },
    async edit(objectId, content) {
      const current = await broker.call('ldp.resource.get', { resourceUri: objectId, webId, accept: 'application/ld+json' }, { meta });
      const { '@context': _ctx, ...note } = current;
      await send({ type: 'Update', object: { ...note, id: objectId, content, updated: new Date().toISOString() }, ...audience([]) });
    },
    async remove(objectId) {
      await send({ type: 'Delete', object: objectId, ...audience([]) });
    },
    // A post or a reply in a community (a Group: Lemmy, PieFed): addressed to the group, which shares it with its
    // members. A top-level post is a Note with a title, as Mastodon users post to a community; the
    // threadiverse takes it as a post. (A Pod has no container for Page yet.)
    async followDiagnostics(remote) {
      const indexed = await broker.call('local-follow-index.followersOf', { remoteActorUri: remote }).catch(e => `error: ${e.message}`);
      const following = await broker
        .call('activitypub.collection.get', { resourceUri: actor.following, webId: 'system' }, { meta: { dataset, webId: 'system' } })
        .then(c => asArray(c?.orderedItems ?? c?.items).map(idOf))
        .catch(e => `error: ${e.message}`);
      return { indexedFollowers: indexed, podFollowing: following };
    },
    async postToGroup(group, { name, content, inReplyTo }) {
      const object = {
        type: 'Note',
        attributedTo: webId,
        ...(name ? { name } : {}),
        content,
        to: [group, AS_PUBLIC],
        cc: [actor.followers],
        audience: group,
        ...(inReplyTo ? { inReplyTo } : {})
      };
      const result = await send({ type: 'Create', object, to: object.to, cc: object.cc, audience: group });
      const objectId = idOf(result?.object);
      if (!objectId) throw new Error('the Pod outbox did not keep the Create and its post');
      return objectId;
    },
    async editInGroup(objectId, group, changes) {
      const current = await broker.call('ldp.resource.get', { resourceUri: objectId, webId, accept: 'application/ld+json' }, { meta });
      const { '@context': _ctx, ...post } = current;
      await send({ type: 'Update', object: { ...post, ...changes, id: objectId, updated: new Date().toISOString() }, to: [group, AS_PUBLIC], cc: [actor.followers], audience: group });
    },
    async removeInGroup(objectId, group) {
      await send({ type: 'Delete', object: objectId, to: [group, AS_PUBLIC], cc: [actor.followers], audience: group });
    },
    async likeInGroup(objectUri, group) {
      await send({ type: 'Like', object: objectUri, to: [group], audience: group });
    },
    async like(objectUri, owner) {
      await send({ type: 'Like', object: objectUri, to: [owner], cc: [actor.followers] });
    },
    async repost(objectUri, owner) {
      await send({ type: 'Announce', object: objectUri, to: [AS_PUBLIC], cc: [actor.followers, owner] });
    }
  };
}

// ---------------------------------------------------------------------------------------------

async function main(argv) {
  const [family, remoteBase, remoteActorArg, webIdArg, dataset] = argv;
  if (!['mastodon-api', 'misskey-api', 'lemmy-api', 'piefed-api'].includes(family)) throw new Error('family must be mastodon-api, misskey-api, lemmy-api or piefed-api');
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(dataset || '')) throw new Error('dataset has unsupported characters');
  const remoteActor = httpsUrl(remoteActorArg, 'remote actor');
  const webId = httpsUrl(webIdArg, 'webId');
  const call = remoteHttp(httpsUrl(remoteBase, 'remote base'));
  if (!process.env.AP_INTEROP_REMOTE_TOKEN && family === 'mastodon-api') {
    if (process.env.AP_INTEROP_REMOTE_SIGN_IN === 'page') await signInGrant(call);
    else if (process.env.AP_INTEROP_REMOTE_SIGN_IN === 'authorize-form') await authorizeFormGrant(call);
    else await passwordGrant(call);
  }
  const remote =
    family === 'misskey-api' ? misskeyApi(call, new URL(remoteBase).origin)
      : family === 'lemmy-api' ? lemmyApi(call)
        : family === 'piefed-api' ? lemmyApi(call, 'piefed')
          : mastodonApi(call);

  const results = [];
  const state = {};
  async function step(name, fn) {
    if (SKIP.has(name)) {
      const line = { step: name, ok: null, unsupported: true, reason: 'this server does not support it' };
      results.push(line);
      console.log(JSON.stringify(line));
      return null;
    }
    const started = Date.now();
    try {
      const detail = (await fn()) || {};
      const line = { step: name, ok: true, ms: Date.now() - started, ...detail };
      results.push(line);
      console.log(JSON.stringify(line));
      return detail;
    } catch (error) {
      const line = { step: name, ok: false, ms: Date.now() - started, error: error.message, ...(error.last ? { last: error.last } : {}) };
      results.push(line);
      console.log(JSON.stringify(line));
      return null;
    }
  }
  const needs = (...keys) => keys.every(k => state[k] !== undefined && state[k] !== null);

  const remoteActorIds = await canonicalActorIds(call, remoteActor);
  const owner = [...remoteActorIds].pop();
  const pod = await startPod(webId, dataset, remoteActorIds);
  try {
    if (family === 'lemmy-api' || family === 'piefed-api') {
      await runThreadiverse({ step, needs, state, pod, remote, community: new URL(remoteActor).pathname.split('/').pop(), remoteActor: owner });
    } else {
      await step('server-finds-pod-account', async () => {
        state.podAccount = await remote.resolveAccount(webId);
        return { podAccount: state.podAccount };
      });

      // The server's user follows the Pod, so the Pod's posts reach it as they reach any follower.
      if (needs('podAccount')) {
        await step('server-follow-accepted-by-pod', async () => {
          await remote.follow(state.podAccount);
          await until('follow accepted', () => remote.following(state.podAccount));
        });
      }

      // Pod -> server: a post.
      const m1 = marker('podpost');
      await step('pod-post-reaches-server', async () => {
        state.podNote = await pod.post(`<p>Pod post ${m1}</p>`);
        const seen = needs('podAccount') ? await until('post', () => remote.findPost(state.podAccount, m1)) : null;
        if (!seen) throw new Error('the server never had the Pod account');
        state.podNoteRemoteId = seen.id;
        return { podNote: state.podNote, remoteId: seen.id };
      });

      // Server -> Pod: interactions with the Pod's post.
      if (needs('podNoteRemoteId', 'podNote')) {
        await step('server-like-reaches-pod', async () => {
          await remote.like(state.podNoteRemoteId);
          const a = await pod.awaitInbox('like', x => ['Like', 'EmojiReact'].includes(x.type) && idOf(x.object) === state.podNote);
          return { type: a.type };
        });
        await step('server-repost-reaches-pod', async () => {
          await remote.repost(state.podNoteRemoteId);
          await pod.awaitInbox('repost', x => x.type === 'Announce' && idOf(x.object) === state.podNote);
        });
        const mq = marker('serverquote');
        await step('server-quote-reaches-pod', async () => {
          const quote = await remote.post(`Server quote ${mq}`, { quoteId: state.podNoteRemoteId });
          state.serverQuote = quote.id;
          const a = await pod.awaitInbox('quote', x => x.type === 'Create' && JSON.stringify(x).includes(mq));
          const quoted = [a.object?.quote, a.object?.quoteUrl, a.object?.quoteUri, a.object?._misskey_quote].map(idOf).find(Boolean);
          if (quoted !== state.podNote) throw new Error(`the quote reached the Pod but names ${quoted || 'no post'} as the quoted post`);
          return { serverQuoteState: quote.quoteState };
        });
        if (needs('serverQuote')) {
          await step('pod-approves-server-quote', async () => {
            const seen = await until('quote approval', async () => {
              const post = await remote.getPost(state.serverQuote);
              return post.quoteState === undefined || post.quoteState === 'accepted' ? post : null;
            });
            return { quoteState: seen.quoteState ?? 'the server keeps no approval state' };
          });
        }
      }

      // Pod -> server: an edit.
      if (needs('podNote', 'podNoteRemoteId')) {
        const m2 = marker('podedit');
        await step('pod-edit-reaches-server', async () => {
          await pod.edit(state.podNote, `<p>Pod post edited ${m2}</p>`);
          await until('edit', async () => (await remote.getPost(state.podNoteRemoteId)).text?.includes(m2));
        });
      }

      // Server -> Pod: a post, which the Pod gets because it follows the server's user.
      const m3 = marker('serverpost');
      await step('server-post-reaches-pod', async () => {
        const post = await remote.post(`Server post ${m3}`);
        state.serverPost = post.id;
        const a = await pod.awaitInbox('post', x => x.type === 'Create' && JSON.stringify(x).includes(m3));
        state.serverPostUri = idOf(a.object) || apIdOf(family, remoteBase, post);
        return { serverPostUri: state.serverPostUri };
      });

      // Pod -> server: interactions with the server's post.
      if (needs('serverPost', 'serverPostUri')) {
        await step('pod-like-reaches-server', async () => {
          await pod.like(state.serverPostUri, owner);
          if (!needs('podAccount')) throw new Error('the server never had the Pod account');
          await until('like', () => remote.likedBy(state.serverPost, state.podAccount));
        });
        await step('pod-repost-reaches-server', async () => {
          await pod.repost(state.serverPostUri, owner);
          if (!needs('podAccount')) throw new Error('the server never had the Pod account');
          await until('repost', () => remote.repostedBy(state.serverPost, state.podAccount));
        });
        const m4 = marker('podquote');
        await step('pod-quote-reaches-server', async () => {
          await pod.post(`<p>Pod quote ${m4}</p><p>RE: <a href="${state.serverPostUri}">${state.serverPostUri}</a></p>`, {
            quote: state.serverPostUri,
            extraTo: [owner]
          });
          if (!needs('podAccount')) throw new Error('the server never had the Pod account');
          const seen = await until('quote', () => remote.findPost(state.podAccount, m4));
          // Approval can follow the post by a moment (the Pod asks for it once the post is out).
          let post = await remote.getPost(seen.id);
          if (post.quoteState && post.quoteState !== 'accepted') {
            post = await until('quote approval', async () => {
              const current = await remote.getPost(seen.id);
              return current.quoteState === 'accepted' ? current : null;
            }).catch(() => post);
          }
          if (post.quoteState && post.quoteState !== 'accepted') throw new Error(`the server keeps the Pod's quote as ${post.quoteState}`);
          if (post.quote !== state.serverPost) {
            throw new Error(`the quote reached the server but it doesn't show it as a quote of the server's post (quote: ${post.quote || 'none'}, state: ${post.quoteState || 'none'})`);
          }
          return { quoteState: post.quoteState ?? 'the server keeps no approval state' };
        });

        // Server -> Pod: an edit and a delete of the server's post.
        const m5 = marker('serveredit');
        await step('server-edit-reaches-pod', async () => {
          await remote.edit(state.serverPost, `Server post edited ${m5}`);
          await pod.awaitInbox('edit', x => x.type === 'Update' && JSON.stringify(x).includes(m5));
        });
        await step('server-delete-reaches-pod', async () => {
          await remote.remove(state.serverPost);
          await pod.awaitInbox('delete', x => x.type === 'Delete' && idOf(x.object) === state.serverPostUri);
        });
      }

      // Pod -> server: a delete.
      if (needs('podNote', 'podNoteRemoteId')) {
        await step('pod-delete-reaches-server', async () => {
          await pod.remove(state.podNote);
          await until('delete', async () =>
            (await remote.getPost(state.podNoteRemoteId)).gone === true ||
            (DELETE_SEEN_IN_ACCOUNT_LIST && state.podAccount && await remote.goneFromAccount(state.podAccount, state.podNoteRemoteId)));
        });
      }

      if (process.env.AP_INTEROP_OLD_POSTS === '1') {
        const handleOf = (uri, name) => `@${name}@${new URL(uri).host}`;
        await runOldPosts({
          step, needs, state, pod, remote, marker, until, webId, dataset,
          podHandle: handleOf(webId, dataset),
          serverHandle: handleOf(remoteActor, process.env.AP_INTEROP_REMOTE_USERNAME)
        });
      }

      // Last, because it changes the address the server knows the Pod account by.
      if (process.env.AP_INTEROP_OWN_DOMAIN && !SKIP.has('server-follow-accepted-by-pod')) {
        await runOwnDomain({ step, needs, state, pod, remote, marker, until, webId, username: dataset, domain: process.env.AP_INTEROP_OWN_DOMAIN });
      }

      if (process.env.AP_INTEROP_OLD_POSTS === '1') {
        await runMoveOut({
          step, needs, state, remote, until, webId,
          serverHandle: `@${process.env.AP_INTEROP_REMOTE_USERNAME}@${new URL(remoteActor).host}`
        });
      }
    }
  } finally {
    await pod.stop();
  }

  const failed = results.filter(r => r.ok === false).map(r => r.step);
  const unsupported = results.filter(r => r.ok === null).map(r => r.step);
  const summary = {
    schema: 'ap.interop.interactions.v1',
    ok: failed.length === 0,
    family,
    remoteActor,
    remoteActorIds: [...remoteActorIds],
    podActor: webId,
    passed: results.filter(r => r.ok === true).map(r => r.step),
    failed,
    unsupported
  };
  console.log(JSON.stringify(summary));
  if (!summary.ok) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(error => {
  console.error(`[prove-interactions] ${error.stack || error.message || String(error)}`);
  process.exit(1);
});
