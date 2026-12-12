'use strict';

// Prints how an ActivityPods actor's RSA key is linked, for a failed sidecar
// proof: the publicKey ids the actor document carries, and each key pair the
// key service returns (id, owner, controller, rdfs:seeAlso, whether it has a
// private PEM). No key material is printed. Run from pod-provider/backend.
const path = require('path');
const { createRequire } = require('module');

const backendRequire = createRequire(path.join(process.cwd(), 'package.json'));
const { ServiceBroker } = backendRequire('moleculer');

const describe = value => {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  return { kind: Array.isArray(value) ? 'array' : typeof value, json: JSON.stringify(value).slice(0, 400) };
};

async function main() {
  const [actorUri, dataset] = process.argv.slice(2);
  if (!actorUri || !dataset) throw new Error('usage: activitypods-signing-key-diagnostics.cjs <actorUri> <dataset>');
  const broker = new ServiceBroker({
    nodeID: `ap-signing-key-diagnostics-${process.pid}`,
    logger: false,
    transporter: process.env.SEMAPPS_REDIS_TRANSPORTER_URL || 'redis://127.0.0.1:6379/12',
    requestTimeout: 30_000
  });
  await broker.start();
  try {
    await broker.waitForServices(['activitypub.actor', 'keys'], 30_000);
    const meta = { dataset, webId: actorUri };
    const actor = await broker.call('activitypub.actor.get', { actorUri, webId: 'system' });
    const keys = [].concat(actor?.publicKey ?? []);
    console.log(JSON.stringify({
      actorPublicKey: keys.map(key => (typeof key === 'string' ? key : { id: key?.id, '@id': key?.['@id'], keys: Object.keys(key || {}) }))
    }));
    const pairs = await broker.call('keys.getOrCreateWebIdKeys', { webId: actorUri, keyType: 'https://www.w3.org/ns/auth/rsa#RSAKey' }, { meta });
    console.log(JSON.stringify({
      keyPairs: [].concat(pairs ?? []).map(pair => ({
        id: describe(pair?.id ?? pair?.['@id']),
        type: describe(pair?.type ?? pair?.['@type']),
        owner: describe(pair?.owner),
        controller: describe(pair?.controller),
        seeAlso: describe(pair?.['rdfs:seeAlso']),
        fields: Object.keys(pair || {}),
        hasPrivateKeyPem: typeof pair?.privateKeyPem === 'string' && pair.privateKeyPem.length > 0
      }))
    }));
  } finally {
    await broker.stop();
  }
}

main().catch(error => {
  console.error(`[signing-key-diagnostics] ${error.stack || error.message}`);
  process.exit(1);
});
