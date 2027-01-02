'use strict';

// Pod side of the reverse-direction federation proof. Run from
// activitypods/pod-provider/backend so moleculer resolves from its node_modules:
//
//   node pod-exchange.cjs followers <webId>
//   node pod-exchange.cjs await-inbox <webId> <remoteActorUri[,...]> <marker> <timeoutSeconds> <readyFile> [matchFile]
//   node pod-exchange.cjs post <webId> <dataset> <content> [inReplyTo] [extraRecipient...]
//   node pod-exchange.cjs following <webId>
//   node pod-exchange.cjs outbox <webId> <dataset> <activityJson>
//   node pod-exchange.cjs collection <collectionUri>
//   node pod-exchange.cjs object <uri>
//   node pod-exchange.cjs keycheck <webId> <remoteActorUri>
//
// `collection` and `object` read over HTTPS without credentials, through the
// same proof router that the other server uses, so they see what it sees.
//
// Each command prints one JSON line and exits non-zero when its proof fails.

const crypto = require('crypto');
const { createRequire } = require('module');

const localRequire = createRequire(`${process.cwd()}/package.json`);
const { ServiceBroker } = localRequire('moleculer');

const AS_PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const BASE_URL = process.env.AP_FEDERATION_BACKEND_BASE_URL || 'http://127.0.0.1:3000';
const TRANSPORTER_URL = process.env.SEMAPPS_REDIS_TRANSPORTER_URL || 'redis://127.0.0.1:6379/12';
const TIMEOUT_MS = 120_000;

function idOf(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return value.id || value['@id'] || null;
  return null;
}

function asArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function httpsUrl(value, label) {
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error(`${label} must be an https URL`);
  return parsed.toString();
}

async function withBroker(fn) {
  const broker = new ServiceBroker({
    nodeID: `ap-pod-exchange-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    logger: false,
    transporter: TRANSPORTER_URL,
    requestTimeout: TIMEOUT_MS,
    retryPolicy: { enabled: false }
  });
  await broker.start();
  try {
    await broker.waitForServices(['activitypub.collection', 'activitypub.outbox', 'ldp.resource'], TIMEOUT_MS);
    return await fn(broker);
  } finally {
    await broker.stop();
  }
}

// The actor as the Pod serves it publicly, so the collections are the ones remote servers see.
async function fetchActor(webId) {
  const path = new URL(webId).pathname;
  const res = await fetch(`${BASE_URL}${path}`, { headers: { accept: 'application/activity+json' } });
  if (!res.ok) throw new Error(`actor ${webId}: HTTP ${res.status}`);
  return res.json();
}

// SemApps paginates with cursors: the collection itself only links to `first`
// (<collection>?afterEq=<item>), and each page links to `next`.
function cursorOf(pageUri) {
  if (typeof pageUri !== 'string') return null;
  const url = new URL(pageUri);
  const afterEq = url.searchParams.get('afterEq');
  return afterEq ? { afterEq } : null;
}

async function collectionItems(broker, collectionUri, maxPages = 20, dereference = true) {
  const head = await broker.call('activitypub.collection.get', { resourceUri: collectionUri, webId: 'system' });
  let items = asArray(head?.orderedItems || head?.items);
  let cursor = items.length === 0 ? cursorOf(idOf(head?.first)) : null;
  for (let page = 0; cursor && page < maxPages; page += 1) {
    const body = await broker.call('activitypub.collection.get', { resourceUri: collectionUri, ...cursor, webId: 'system' });
    items = items.concat(asArray(body?.orderedItems || body?.items));
    cursor = cursorOf(idOf(body?.next));
  }
  const resolved = [];
  for (const item of items) {
    if (typeof item !== 'string' || !dereference) {
      resolved.push(item);
      continue;
    }
    try {
      resolved.push(await broker.call('ldp.resource.get', { resourceUri: item, webId: 'system', accept: 'application/ld+json' }));
    } catch {
      resolved.push(item);
    }
  }
  return resolved;
}

async function followers(webId) {
  const actor = await fetchActor(webId);
  if (typeof actor.followers !== 'string') throw new Error('actor has no followers collection');
  try {
    const list = await withBroker(broker => collectionItems(broker, actor.followers, 20, false));
    return { ok: true, readable: true, followersUri: actor.followers, followers: list.map(idOf).filter(Boolean) };
  } catch (error) {
    return { ok: true, readable: false, followersUri: actor.followers, error: error.message };
  }
}

async function following(webId) {
  const actor = await fetchActor(webId);
  if (typeof actor.following !== 'string') throw new Error('actor has no following collection');
  try {
    const list = await withBroker(broker => collectionItems(broker, actor.following, 20, false));
    return { ok: true, readable: true, followingUri: actor.following, following: list.map(idOf).filter(Boolean) };
  } catch (error) {
    return { ok: true, readable: false, followingUri: actor.following, error: error.message };
  }
}

// Posts any activity to the Pod's outbox as its owner. The activity is JSON
// built by the caller; actor and outbox are always the Pod's own.
async function outbox(webId, dataset, activityJson) {
  const activity = JSON.parse(activityJson);
  if (!activity || typeof activity !== 'object' || Array.isArray(activity) || typeof activity.type !== 'string') {
    throw new Error('activity must be a JSON object with a type');
  }
  const actor = await fetchActor(webId);
  if (typeof actor.outbox !== 'string') throw new Error('actor has no outbox');
  const result = await withBroker(broker =>
    broker.call(
      'activitypub.outbox.post',
      { ...activity, collectionUri: actor.outbox, actor: webId },
      { meta: { webId, dataset }, requestID: `ap-pod-exchange-${crypto.randomBytes(12).toString('hex')}` }
    )
  );
  if (!result || typeof result.id !== 'string') throw new Error('the Pod outbox did not persist the activity');
  return { ok: true, activityId: result.id, type: result.type, objectId: idOf(result.object), followersUri: actor.followers };
}

const ACTIVITY_JSON = 'application/activity+json';

async function getJson(uri) {
  const res = await fetch(uri, { headers: { accept: ACTIVITY_JSON }, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

async function object(uri) {
  const { status, body } = await getJson(httpsUrl(uri, 'object'));
  return { ok: status === 200 && body !== null, status, body };
}

// Reads a collection the way another server would: the collection, then its
// `first` page and each `next`, without credentials.
async function collection(uri) {
  const target = httpsUrl(uri, 'collection');
  const head = await getJson(target);
  if (head.status !== 200 || !head.body) return { ok: false, uri: target, status: head.status };
  const types = asArray(head.body.type);
  let items = asArray(head.body.orderedItems || head.body.items);
  let next = items.length === 0 ? head.body.first : null;
  for (let page = 0; next && page < 20; page += 1) {
    if (typeof next === 'object') {
      items = items.concat(asArray(next.orderedItems || next.items));
      next = next.next;
      continue;
    }
    const res = await getJson(httpsUrl(next, 'collection page'));
    if (res.status !== 200 || !res.body) return { ok: false, uri: target, status: res.status, page: next };
    items = items.concat(asArray(res.body.orderedItems || res.body.items));
    next = res.body.next;
  }
  return {
    ok: true,
    uri: target,
    status: head.status,
    type: types,
    totalItems: head.body.totalItems,
    attributedTo: idOf(head.body.attributedTo),
    items: items.map(idOf).filter(Boolean)
  };
}

// Waits for the Pod to take an activity from <remote actor> containing <marker>
// into the inbox of <webId>: SemApps emits activitypub.inbox.received once the
// inbox has stored and processed it. The listener is up before <readyFile> is
// written, so the caller triggers the remote post only after that.
async function awaitInbox(webId, remoteActorUri, marker, timeoutSeconds, readyFile, matchFile) {
  // One actor, or several separated by commas (PeerTube sends a channel's videos as its account or its channel).
  const remoteActors = remoteActorUri.split(',').map(value => httpsUrl(value, 'remote actor'));
  if (!marker || marker.length < 8) throw new Error('marker must be at least 8 characters');
  const broker = new ServiceBroker({
    nodeID: `ap-pod-exchange-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    logger: false,
    transporter: TRANSPORTER_URL,
    requestTimeout: TIMEOUT_MS,
    retryPolicy: { enabled: false }
  });
  const seen = [];
  const seenActivities = [];
  let resolveMatch;
  const matched = new Promise(resolve => { resolveMatch = resolve; });
  broker.createService({
    name: `ap-pod-exchange-inbox-${crypto.randomBytes(6).toString('hex')}`,
    events: {
      'activitypub.inbox.received'(ctx) {
        const activity = ctx.params?.activity;
        const recipients = asArray(ctx.params?.recipients).map(idOf);
        const actor = idOf(activity?.actor);
        if (!remoteActors.includes(actor)) return;
        seen.push({ id: idOf(activity), type: activity?.type, object: idOf(activity?.object), recipients });
        seenActivities.push({ activity, recipients });
        tryMatch();
      }
    }
  });
  // An activity matches when it carries the marker, or when it is about the object the remote action
  // created (PeerTube shares a new video with channel followers as an Announce of its URL).
  function expectedObjectUrl() {
    if (!matchFile) return null;
    try {
      const url = JSON.parse(require('fs').readFileSync(matchFile, 'utf8')).url;
      return typeof url === 'string' ? url : null;
    } catch {
      return null;
    }
  }
  function tryMatch() {
    const objectUrl = expectedObjectUrl();
    for (const { activity, recipients } of seenActivities) {
      if (!recipients.includes(webId)) continue;
      const aboutObject = objectUrl !== null && idOf(activity.object) === objectUrl;
      if (!aboutObject && !JSON.stringify(activity).includes(marker)) continue;
      const object = activity.object;
      resolveMatch({
        ok: true,
          recipient: webId,
          activityId: idOf(activity),
          activityType: activity.type,
          actor: idOf(activity.actor),
          objectId: idOf(object),
          objectType: object && typeof object === 'object' ? object.type : undefined,
          objectUrl: object && typeof object === 'object' ? object.url : undefined,
          // What the Pod's threading reads: the reply's parent and conversation.
          objectInReplyTo: object && typeof object === 'object' ? object.inReplyTo : undefined,
          objectContext: object && typeof object === 'object' ? object.context : undefined,
          objectConversation: object && typeof object === 'object' ? object.conversation : undefined,
          objectAttributedTo: object && typeof object === 'object' ? object.attributedTo : undefined,
          activityTo: activity.to,
          activityCc: activity.cc
        });
      return;
    }
  }
  await broker.start();
  try {
    await broker.waitForServices(['activitypub.inbox'], TIMEOUT_MS);
    // Let the backend's registry learn this listener before anything is sent.
    await new Promise(resolve => setTimeout(resolve, 3000));
    require('fs').writeFileSync(readyFile, 'ready\n');
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(
        () => resolve({ ok: false, error: `the Pod took no activity from ${remoteActors.join(', ')} containing the marker into its inbox`, seenFromRemote: seen.slice(0, 5) }),
        timeoutSeconds * 1000
      );
    });
    const poll = setInterval(tryMatch, 1000);
    const result = await Promise.race([matched, timeout]);
    clearInterval(poll);
    clearTimeout(timer);
    return result;
  } finally {
    await broker.stop();
  }
}

async function post(webId, dataset, content, inReplyTo, extraRecipients) {
  const actor = await fetchActor(webId);
  if (typeof actor.outbox !== 'string' || typeof actor.followers !== 'string') {
    throw new Error('actor has no outbox or followers collection');
  }
  const extra = extraRecipients.map(value => httpsUrl(value, 'recipient'));
  const note = {
    type: 'Note',
    attributedTo: webId,
    content,
    to: [AS_PUBLIC, ...extra],
    cc: [actor.followers],
    ...(inReplyTo ? { inReplyTo: httpsUrl(inReplyTo, 'inReplyTo') } : {})
  };
  const result = await withBroker(broker =>
    broker.call(
      'activitypub.outbox.post',
      {
        collectionUri: actor.outbox,
        type: 'Create',
        actor: webId,
        object: note,
        to: note.to,
        cc: note.cc
      },
      { meta: { webId, dataset }, requestID: `ap-pod-exchange-${crypto.randomBytes(12).toString('hex')}` }
    )
  );
  const objectId = idOf(result?.object);
  if (!result || typeof result.id !== 'string' || typeof objectId !== 'string') {
    throw new Error('the Pod outbox did not persist the Create and its Note');
  }
  return { ok: true, activityId: result.id, objectId, followersUri: actor.followers };
}

// Evidence for a failed inbound signature: what the Pod's own key lookup and
// signed actor fetch return for the remote actor, the two inputs its
// signature check uses (keys.getRemotePublicKeys on the keyId's document,
// then activitypub.actor.get of the key's controller). Read-only.
function keySummary(key) {
  if (!key || typeof key !== 'object') return key === undefined ? null : key;
  const pem = typeof key.publicKeyPem === 'string' ? key.publicKeyPem : null;
  return {
    id: idOf(key),
    type: key.type || key['@type'] || null,
    owner: key.owner || null,
    controller: key.controller || null,
    pemSha256: pem ? crypto.createHash('sha256').update(pem).digest('hex').slice(0, 16) : null
  };
}

async function keycheck(webId, remoteActor) {
  return withBroker(async broker => {
    const out = { ok: true, remoteActor };
    let actor = null;
    try {
      actor = await broker.call('activitypub.actor.get', { actorUri: remoteActor, webId }, { meta: { dataset: undefined, webId } });
      out.actorGet = {
        id: idOf(actor),
        keys: Object.keys(actor || {}).sort(),
        publicKey: asArray(actor?.publicKey).map(k => (typeof k === 'string' ? k : keySummary(k)))
      };
    } catch (e) {
      out.actorGet = { error: String(e && e.message ? e.message : e) };
    }
    const keyIds = asArray(actor?.publicKey).map(k => idOf(k)).filter(Boolean);
    out.remoteKeys = [];
    for (const keyId of keyIds.length ? keyIds : [`${remoteActor}#main-key`]) {
      const keyDocumentUri = keyId.split('#')[0];
      try {
        const keys = await broker.call('keys.getRemotePublicKeys', { webId: keyDocumentUri, keyType: 'https://www.w3.org/ns/auth/rsa#RSAKey' });
        out.remoteKeys.push({ keyId, keyDocumentUri, result: Array.isArray(keys) ? keys.map(keySummary) : keys });
      } catch (e) {
        out.remoteKeys.push({ keyId, keyDocumentUri, error: String(e && e.message ? e.message : e) });
      }
    }
    return out;
  });
}

async function main(argv) {
  const [command, ...args] = argv;
  let result;
  if (command === 'followers' && args.length === 1) {
    result = await followers(httpsUrl(args[0], 'webId'));
  } else if (command === 'await-inbox' && (args.length === 5 || args.length === 6)) {
    const timeout = Number(args[3]);
    if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 900) throw new Error('timeout must be 1 to 900 seconds');
    result = await awaitInbox(httpsUrl(args[0], 'webId'), args[1], args[2], timeout, args[4], args[5]);
  } else if (command === 'post' && args.length >= 3) {
    const [webId, dataset, content, inReplyTo, ...extra] = args;
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(dataset)) throw new Error('dataset has unsupported characters');
    result = await post(httpsUrl(webId, 'webId'), dataset, content, inReplyTo || undefined, extra);
  } else if (command === 'following' && args.length === 1) {
    result = await following(httpsUrl(args[0], 'webId'));
  } else if (command === 'outbox' && args.length === 3) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(args[1])) throw new Error('dataset has unsupported characters');
    result = await outbox(httpsUrl(args[0], 'webId'), args[1], args[2]);
  } else if (command === 'collection' && args.length === 1) {
    result = await collection(args[0]);
  } else if (command === 'object' && args.length === 1) {
    result = await object(args[0]);
  } else if (command === 'keycheck' && args.length === 2) {
    result = await keycheck(httpsUrl(args[0], 'webId'), httpsUrl(args[1], 'remoteActor'));
  } else {
    throw new Error('usage: pod-exchange.cjs followers|following|await-inbox|post|outbox|collection|object ...');
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.ok !== true) process.exitCode = 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`[pod-exchange] ${error.stack || error.message || String(error)}`);
    process.exit(1);
  });
}

module.exports = { AS_PUBLIC, idOf, asArray, httpsUrl, fetchActor, collectionItems, TRANSPORTER_URL, TIMEOUT_MS, localRequire };
