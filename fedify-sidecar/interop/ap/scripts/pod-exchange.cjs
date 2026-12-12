'use strict';

// Pod side of the reverse-direction federation proof. Run from
// activitypods/pod-provider/backend so moleculer resolves from its node_modules:
//
//   node pod-exchange.cjs followers <webId>
//   node pod-exchange.cjs await-inbox <webId> <remoteActorUri[,...]> <marker> [timeoutSeconds]
//   node pod-exchange.cjs post <webId> <dataset> <content> [inReplyTo] [extraRecipient...]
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

async function collectionItems(broker, collectionUri, maxPages = 20) {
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
    if (typeof item !== 'string') {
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
  const list = await withBroker(broker => collectionItems(broker, actor.followers));
  return { ok: true, followersUri: actor.followers, followers: list.map(idOf).filter(Boolean) };
}

async function awaitInbox(webId, remoteActorUri, marker, timeoutSeconds) {
  // One actor, or several separated by commas (PeerTube sends a channel's videos as its account or its channel).
  const remoteActors = remoteActorUri.split(',').map(value => httpsUrl(value, 'remote actor'));
  const remoteActor = remoteActors.join(',');
  if (!marker || marker.length < 8) throw new Error('marker must be at least 8 characters');
  const actor = await fetchActor(webId);
  if (typeof actor.inbox !== 'string') throw new Error('actor has no inbox');
  const deadline = Date.now() + timeoutSeconds * 1000;
  return withBroker(async broker => {
    let fromRemote = [];
    let items = [];
    while (Date.now() < deadline) {
      items = await collectionItems(broker, actor.inbox);
      fromRemote = items.filter(item => typeof item === 'object' && remoteActors.includes(idOf(item.actor)));
      const match = fromRemote.find(item => JSON.stringify(item).includes(marker));
      if (match) {
        const object = match.object;
        return {
          ok: true,
          inbox: actor.inbox,
          activityId: idOf(match),
          activityType: match.type,
          objectId: idOf(object),
          objectType: object && typeof object === 'object' ? object.type : undefined,
          objectUrl: object && typeof object === 'object' ? object.url : undefined,
          objectAttributedTo: object && typeof object === 'object' ? object.attributedTo : undefined
        };
      }
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
    return {
      ok: false,
      inbox: actor.inbox,
      error: `no activity from ${remoteActor} containing the marker reached the Pod inbox`,
      inboxItemCount: items.length,
      inboxSample: items.slice(0, 5).map(item =>
        typeof item === 'string' ? item : { id: idOf(item), type: item.type, actor: idOf(item.actor), object: idOf(item.object) }
      ),
      fromRemote: fromRemote.slice(0, 5).map(item => ({ id: idOf(item), type: item.type, object: idOf(item.object) }))
    };
  });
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

async function main(argv) {
  const [command, ...args] = argv;
  let result;
  if (command === 'followers' && args.length === 1) {
    result = await followers(httpsUrl(args[0], 'webId'));
  } else if (command === 'await-inbox' && (args.length === 3 || args.length === 4)) {
    const timeout = args[3] === undefined ? 180 : Number(args[3]);
    if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 900) throw new Error('timeout must be 1 to 900 seconds');
    result = await awaitInbox(httpsUrl(args[0], 'webId'), args[1], args[2], timeout);
  } else if (command === 'post' && args.length >= 3) {
    const [webId, dataset, content, inReplyTo, ...extra] = args;
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(dataset)) throw new Error('dataset has unsupported characters');
    result = await post(httpsUrl(webId, 'webId'), dataset, content, inReplyTo || undefined, extra);
  } else {
    throw new Error('usage: pod-exchange.cjs followers|await-inbox|post ...');
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.ok !== true) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(error => {
  console.error(`[pod-exchange] ${error.stack || error.message || String(error)}`);
  process.exit(1);
});
