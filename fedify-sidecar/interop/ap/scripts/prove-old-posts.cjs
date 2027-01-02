'use strict';

// Someone's posts on another server brought into a Pod (Settings > Move an account), the way its owner does it:
// each account names the other, the owner starts it, and the posts arrive under their own dates, with their pictures,
// without anyone being told. Run by prove-interactions.cjs after the interactions, where AP_INTEROP_OLD_POSTS is 1.

const { execFile } = require('child_process');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const { AS_PUBLIC, idOf, asArray } = require('./pod-exchange.cjs');

const POD_BASE = process.env.AP_FEDERATION_BACKEND_BASE_URL || 'http://127.0.0.1:3000';
const AP_ACCEPT = 'application/activity+json';
const PREVIOUSLY = 'http://activitypods.org/ns/core#previously';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const plain = html => String(html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

/** A small PNG no other post has. */
function picture() {
  const side = 32;
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: side }, () => Buffer.concat([Buffer.alloc(1), crypto.randomBytes(side * 3)])));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/** The Pod's own web address for `uri` goes through the backend's port. */
function podRequest(method, uri, { token, body, accept = 'application/json' } = {}) {
  const url = new URL(uri, POD_BASE);
  const base = new URL(POD_BASE);
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: base.hostname,
        port: base.port,
        method,
        path: `${url.pathname}${url.search}`,
        timeout: 60_000,
        headers: {
          accept,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {})
        }
      },
      res => {
        const parts = [];
        res.on('data', part => parts.push(part));
        res.on('end', () => {
          const bytes = Buffer.concat(parts);
          let json = null;
          try { json = JSON.parse(bytes.toString('utf8')); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, json, bytes, type: String(res.headers['content-type'] || '') });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`${method} ${url.pathname} timed out`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runOldPosts({ step, needs, state, pod, remote, marker, until, podHandle, serverHandle, webId, dataset }) {
  const tag = marker('old');
  const texts = { first: `${tag}first with <angles> & #OldPosts`, reply: `${tag}reply`, picture: `${tag}picture`, hidden: `${tag}hidden` };
  const alt = `${tag} a picture`;
  // The original as the Pod reads it, signed: GoToSocial shows nothing to an unsigned request.
  const originalOf = async name => pod.read(state.old[name]);
  const start = () => podRequest('POST', '/api/old-posts', { token: state.owner, body: { account: state.oldAccount } });
  const importNow = async () => {
    const { json } = await podRequest('GET', '/api/old-posts', { token: state.owner });
    return asArray(json?.imports).find(one => one.account === state.oldAccount);
  };
  const finished = async () => {
    const now = await until('the import ends', async () => {
      const one = await importNow();
      if (!one || ['reading', 'adding'].includes(one.state)) throw new Error(`still ${JSON.stringify(one)}`);
      return one;
    });
    if (now.state !== 'done') throw new Error(`the import ended as ${JSON.stringify(now)}`);
    return now;
  };
  const copiesOf = async original => {
    const rows = await pod.query(`SELECT DISTINCT ?post WHERE { ?post <${PREVIOUSLY}> <${original}> . FILTER(isIRI(?post)) }`);
    return asArray(rows).map(row => row.post?.value ?? row.post);
  };

  await step('old-posts-written', async () => {
    const first = await remote.post(texts.first);
    await remote.like(first.id);
    const reply = await remote.post(texts.reply, { replyTo: first.id });
    const media = await remote.upload(picture(), alt);
    const withPicture = await remote.post(texts.picture, { mediaId: media });
    const hidden = await remote.post(texts.hidden, { followersOnly: true });
    state.old = {};
    for (const [name, post] of Object.entries({ first, reply, picture: withPicture, hidden })) {
      state.old[name] = remote.apId(post);
    }
    return state.old;
  });
  if (!needs('old')) return;

  await step('old-posts-need-both-accounts', async () => {
    state.owner = await pod.ownerToken();
    const named = await podRequest('POST', '/api/fediverse-move/aliases', { token: state.owner, body: { alias: serverHandle } });
    if (named.status !== 200) throw new Error(`the Pod did not take the old account: HTTP ${named.status} ${named.bytes.toString('utf8').slice(0, 300)}`);
    state.oldAccount = asArray(named.json.aliases).at(-1);
    const refused = await start();
    if (refused.status !== 409) throw new Error(`before the old account names the Pod: HTTP ${refused.status} ${refused.bytes.toString('utf8').slice(0, 300)}`);
    await remote.nameAccount(podHandle, webId);
    return { oldAccount: state.oldAccount };
  });
  if (!needs('oldAccount')) return;

  await step('old-posts-arrive', async () => {
    // Mastodon goes on showing the account as it was for a few minutes, so its owner may have to try again.
    const deadline = Date.now() + 5 * 60_000;
    let started = await start();
    while (started.status === 409 && Date.now() < deadline) {
      await sleep(15_000);
      started = await start();
    }
    if (started.status !== 200) throw new Error(`HTTP ${started.status} ${started.bytes.toString('utf8').slice(0, 300)}`);
    state.imported = await finished();
    return state.imported;
  });
  if (!needs('imported')) return;

  const copies = {};
  await step('old-posts-are-the-same', async () => {
    const wrong = [];
    for (const name of ['first', 'reply', 'picture']) {
      const original = await originalOf(name);
      const found = await copiesOf(state.old[name]);
      if (found.length !== 1) { wrong.push(`${name}: ${found.length} copies ${found.join(' ')}`); continue; }
      [copies[name]] = found;
      const res = await podRequest('GET', copies[name], { accept: AP_ACCEPT });
      const copy = res.json;
      if (res.status !== 200 || !copy) { wrong.push(`${name}: HTTP ${res.status}`); continue; }
      if (plain(copy.content) !== plain(original.content)) wrong.push(`${name}: text ${copy.content} instead of ${original.content}`);
      if (Date.parse(copy.published) !== Date.parse(original.published)) wrong.push(`${name}: date ${copy.published} instead of ${original.published}`);
      if (idOf(copy.attributedTo) !== webId) wrong.push(`${name}: by ${idOf(copy.attributedTo)}`);
      if (idOf(copy.previously) !== state.old[name]) wrong.push(`${name}: previously ${JSON.stringify(copy.previously)}`);
      if (![copy.to, copy.cc].flat().map(idOf).some(to => [AS_PUBLIC, 'as:Public', 'Public'].includes(to))) wrong.push(`${name}: not public`);
      if (name === 'first' && !asArray(copy.tag).some(one => one.type === 'Hashtag' && /oldposts/i.test(one.name))) wrong.push(`first: tags ${JSON.stringify(copy.tag)}`);
      if (name === 'reply' && idOf(copy.inReplyTo) !== copies.first) wrong.push(`reply: answers ${idOf(copy.inReplyTo)} instead of ${copies.first}`);
      if (name === 'picture') {
        const file = asArray(copy.attachment)[0];
        const address = idOf(file?.url);
        if (!address?.startsWith(new URL(webId).origin)) wrong.push(`picture: shown from ${address}`);
        else {
          const got = await podRequest('GET', address, { accept: '*/*' });
          if (got.status !== 200 || !got.type.startsWith('image/') || got.bytes.length === 0) wrong.push(`picture: HTTP ${got.status} ${got.type}`);
        }
        if (file?.name !== alt) wrong.push(`picture: described as ${file?.name}`);
      }
    }
    if ((await copiesOf(state.old.hidden)).length > 0) wrong.push('the followers-only post came along');
    if (wrong.length > 0) throw Object.assign(new Error('the copies differ'), { last: wrong });
    return { copies };
  });

  await step('old-posts-keep-their-numbers', async () => {
    const original = await originalOf('first');
    const { status, json } = await podRequest('GET', `/api/old-posts/original?post=${encodeURIComponent(copies.first)}`);
    if (status !== 200 || json?.original !== state.old.first) throw new Error(`HTTP ${status} ${JSON.stringify(json)}`);
    const said = original.likes && typeof original.likes === 'object' ? original.likes.totalItems ?? null : null;
    if (json.likes !== said) throw new Error(`${json.likes} likes instead of ${said}`);
    return { likes: json.likes, shares: json.shares };
  });

  await step('old-posts-open-with-their-thread', async () => {
    const sidecar = path.resolve(__dirname, '../../..');
    const said = await new Promise((resolve, reject) => {
      execFile(process.execPath, ['--import', 'tsx', path.join(__dirname, 'open-brought-post.ts'), copies.reply], { cwd: sidecar, timeout: 120_000 },
        (error, stdout, stderr) => (error ? reject(new Error(`${error.message} ${stderr}`.slice(0, 1000))) : resolve(JSON.parse(stdout.trim().split('\n').at(-1)))));
    });
    // The opened post first, then the one it answers; what others answered is read from the old post.
    if (!said.complete || said.original !== state.old.reply || said.brought.join(' ') !== `${copies.reply} ${copies.first}`) {
      throw Object.assign(new Error('the thread was not read'), { last: { said, copies } });
    }
    return said;
  });

  await step('old-posts-come-once', async () => {
    const again = await start();
    if (again.status !== 200) throw new Error(`HTTP ${again.status}`);
    const now = await finished();
    if (now.added !== state.imported.added) throw new Error(`${now.added} posts after ${state.imported.added}`);
    for (const name of ['first', 'reply', 'picture']) {
      const found = await copiesOf(state.old[name]);
      if (found.length !== 1) throw new Error(`${name}: ${found.length} copies ${found.join(' ')}`);
    }
  });

  await step('old-posts-tell-no-one', async () => {
    if (!needs('podAccount')) throw new Error('the server never had the Pod account');
    // The old server's own user follows the Pod. Deliveries wait in a queue, so a new post goes after the copies: once it
    // has arrived, any copy that was queued before it has had its turn, and a while more for one that was put off.
    const m = marker('afterimport');
    await pod.post(`<p>Pod post ${m}</p>`);
    await until('a new post', () => remote.findPost(state.podAccount, m));
    await sleep(10_000);
    const sent = await remote.findPost(state.podAccount, tag);
    if (sent) throw new Error(`the server received a copy: ${sent.uri || sent.id}`);
  });

  const many = Number(process.env.AP_INTEROP_OLD_POSTS_MANY || 0);
  if (many > 0) {
    // A well-used account: how fast its posts come in, and what that costs the others on the same server meanwhile.
    await step('old-posts-many', async () => {
      const bulk = marker('many');
      let previous = null;
      for (let n = 0; n < many; n += 1) {
        // Every fifth goes on with the one before, as people do.
        previous = await remote.post(`${bulk} ${n}`, n % 5 === 4 ? { replyTo: previous.id } : {});
      }
      const sample = async (times, more) => {
        const reads = [];
        const writes = [];
        for (let n = 0; n < times || (more && (await more())); n += 1) {
          let at = Date.now();
          await podRequest('GET', copies.first, { accept: AP_ACCEPT });
          reads.push(Date.now() - at);
          if (n % 5 === 0) {
            at = Date.now();
            await pod.post(`<p>Pod post ${marker('meanwhile')}</p>`);
            writes.push(Date.now() - at);
          }
          await sleep(500);
        }
        const middle = list => [...list].sort((x, y) => x - y)[Math.floor(list.length / 2)];
        return { read: middle(reads), slowestRead: Math.max(...reads), write: middle(writes), slowestWrite: Math.max(...writes) };
      };
      const before = await sample(20);
      const at = Date.now();
      const again = await start();
      if (again.status !== 200) throw new Error(`HTTP ${again.status}`);
      let now;
      const meanwhile = await sample(1, async () => {
        now = await importNow();
        if (Date.now() - at > 10 * 60_000) throw new Error(`still ${JSON.stringify(now)}`);
        return ['reading', 'adding'].includes(now?.state);
      });
      const seconds = Math.round((Date.now() - at) / 1000);
      const added = now.added - state.imported.added;
      if (now.state !== 'done' || added !== many) throw new Error(`${added} of ${many} posts, ${JSON.stringify(now)}`);
      return { many, seconds, aMinute: Math.round((many * 60) / seconds), msBefore: before, msMeanwhile: meanwhile };
    });
  }
}

/**
 * The other way (Settings > Move an account > Move to another server), once the two accounts name each other. Run last:
 * the server's follower goes with the move, and the one follower here is the very account it moves to.
 */
async function runMoveOut({ step, needs, state, remote, until, webId, serverHandle }) {
  if (!remote.movedTo || !needs('owner', 'oldAccount')) return;
  await step('pod-account-moves-out', async () => {
    const move = (way, body) => podRequest('POST', `/api/fediverse-move/${way}`, { token: state.owner, body });
    // Mastodon keeps a new record of an account whose address changed (prove-own-domain.cjs): ask which one it is now.
    const account = await remote.resolveAccount(webId);
    const followed = await remote.following(account);
    const moved = await move('move', { target: serverHandle });
    if (moved.status !== 200) throw new Error(`HTTP ${moved.status} ${moved.bytes.toString('utf8').slice(0, 300)}`);
    // Mastodon shows where the account went; GoToSocial takes its followers along and says nothing.
    const seen = await until('the server acts on the move', async () => {
      const shown = await remote.movedTo(account);
      if (shown) return { shown };
      return followed && !(await remote.following(account)) ? { followerMoved: true } : null;
    });
    const actor = (await podRequest('GET', webId, { accept: AP_ACCEPT })).json;
    if (idOf(actor?.movedTo) !== state.oldAccount) throw new Error(`the Pod says it moved to ${JSON.stringify(actor?.movedTo)}`);
    const back = await move('move/cancel', {});
    if (back.status !== 200) throw new Error(`calling it off: HTTP ${back.status} ${back.bytes.toString('utf8').slice(0, 300)}`);
    await until('the server takes the move back', async () => (await remote.movedTo(account)) === null);
    return seen;
  });
}

module.exports = { runOldPosts, runMoveOut, podRequest };
