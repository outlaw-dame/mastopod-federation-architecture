'use strict';

// A Pod account that uses a domain of its owner's (Settings > Your own domain), as a real server sees it: the new
// address leads to the same account, its followers stay, its posts go on arriving, and the way back works too. Run by
// prove-interactions.cjs, after the server's user follows the Pod account, where AP_INTEROP_OWN_DOMAIN names a domain.

const { podRequest } = require('./prove-old-posts.cjs');

const PATH = '/api/fediverse-address';
const saying = res => `HTTP ${res.status} ${res.bytes.toString('utf8').slice(0, 300)}`;

async function runOwnDomain({ step, needs, state, pod, remote, marker, until, webId, username, domain }) {
  const own = `${username}@${domain}`;
  const home = `${username}@${new URL(webId).host}`;

  await step('own-domain-accepted', async () => {
    state.owner = await pod.ownerToken();
    const checked = await podRequest('POST', `${PATH}/check`, { token: state.owner, body: { domain } });
    if (checked.status !== 200 || checked.json?.problem !== null) throw new Error(`the check: ${saying(checked)}`);
    const changed = await podRequest('POST', PATH, { token: state.owner, body: { domain } });
    if (changed.status !== 200 || changed.json?.address !== own) throw new Error(saying(changed));
    const actor = await podRequest('GET', webId, { accept: 'application/activity+json' });
    if (actor.json?.id !== webId || actor.json?.webfinger !== own) throw new Error(`the actor states ${actor.json?.webfinger}`);
    state.ownAddress = own;
    return { address: own };
  });
  if (!needs('ownAddress', 'podAccount')) return;

  // One account under either address, with the follow it had.
  const sameAccount = async address => until(`${address} is the account`, async () => {
    const found = await remote.findByHandle(`@${address}`);
    const account = found.find(one => one.uri === webId);
    if (!account) throw new Error(`found ${JSON.stringify(found)}`);
    if (!(await remote.following(account.id))) throw new Error(`found as ${JSON.stringify(account)}, without the follow`);
    return account;
  });
  const postArrives = async (label, account) => {
    const m = marker(label);
    await pod.post(`<p>Post ${m}</p>`);
    await until('post', () => remote.findPost(account.id, m));
  };

  await step('own-address-leads-to-the-same-account', async () => {
    const account = await sameAccount(own);
    await postArrives('owndomain', account);
    return { shown: await remote.shownAs(account.id), sameRecord: account.id === state.podAccount };
  });
  await step('server-address-still-works', async () => {
    const account = await sameAccount(home);
    return { shown: await remote.shownAs(account.id) };
  });
  await step('own-domain-given-back', async () => {
    const reset = await podRequest('DELETE', PATH, { token: state.owner });
    if (reset.status !== 200 || reset.json?.address !== home) throw new Error(saying(reset));
    const account = await sameAccount(home);
    await postArrives('givenback', account);
    return { shown: await remote.shownAs(account.id) };
  });
}

module.exports = { runOwnDomain };
