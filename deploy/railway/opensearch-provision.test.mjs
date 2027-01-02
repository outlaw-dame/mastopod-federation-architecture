import { test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { ensureOpenSearchTls, generateTls, RECORD, TLS_VARS } from './opensearch/provision.mjs';

const ENV = '11111111-2222-3333-4444-555555555555';

function fakeClient(variables) {
  const writes = [];
  return {
    writes,
    async request(query, vars) {
      if (query.includes('projectToken')) return { projectToken: { projectId: 'p', environmentId: ENV } };
      if (query.includes('variables(')) return { variables };
      if (query.includes('variableUpsert')) { writes.push(vars.input); variables[vars.input.name] = vars.input.value; return { variableUpsert: true }; }
      throw new Error('unexpected query');
    }
  };
}

test('issues a node certificate for the private name and an admin certificate from one CA', () => {
  const m = generateTls('opensearch.railway.internal');
  const ca = new X509Certificate(m[TLS_VARS.ca]);
  const node = new X509Certificate(m[TLS_VARS.nodeCert]);
  const admin = new X509Certificate(m[TLS_VARS.adminCert]);
  assert.equal(ca.ca, true);
  assert.equal(node.verify(ca.publicKey), true);
  assert.equal(admin.verify(ca.publicKey), true);
  assert.match(node.subjectAltName, /DNS:opensearch\.railway\.internal/);
  assert.equal(node.checkHost('opensearch.railway.internal'), 'opensearch.railway.internal');
  assert.equal(node.subject, 'O=Papel\nCN=papel-staging-node');
  assert.equal(admin.subject, 'O=Papel\nCN=papel-staging-admin');
  for (const key of [TLS_VARS.nodeKey, TLS_VARS.adminKey]) {
    assert.match(m[key], /^-----BEGIN PRIVATE KEY-----/, 'PKCS#8, the only key form OpenSearch reads');
    createPrivateKey(m[key]);
  }
  assert.equal(Object.keys(m).length, 5, 'the CA private key is never returned');
  assert.throws(() => generateTls('bad host;rm'), /bad OpenSearch host/);
});

test('creates all five variables when none exist and records them', async () => {
  const client = fakeClient({});
  const result = await ensureOpenSearchTls(client, ENV);
  assert.equal(result.action, 'created');
  const names = client.writes.map((w) => w.name).filter((n) => n !== RECORD);
  assert.deepEqual(names.sort(), Object.values(TLS_VARS).sort());
  assert.ok(client.writes.every((w) => w.skipDeploys === true));
});

test('keeps existing variables and never regenerates them', async () => {
  const existing = Object.fromEntries(Object.values(TLS_VARS).map((n) => [n, '']));
  const client = fakeClient(existing);
  let generated = false;
  const result = await ensureOpenSearchTls(client, ENV, { generate: () => { generated = true; return {}; } });
  assert.equal(result.action, 'kept');
  assert.equal(generated, false);
  assert.equal(client.writes.length, 0);
});

test('stops on a partial set rather than mixing certificates from two CAs', async () => {
  const client = fakeClient({ [TLS_VARS.ca]: 'x' });
  await assert.rejects(ensureOpenSearchTls(client, ENV, { generate: () => { throw new Error('must not run'); } }), /Only some/);
  assert.equal(client.writes.length, 0);
});

test('renewal needs the record cleared too, and the partial-set message says so', async () => {
  const kept = fakeClient({ [RECORD]: Object.values(TLS_VARS).join(',') });
  assert.equal((await ensureOpenSearchTls(kept, ENV, { generate: () => { throw new Error('must not run'); } })).action, 'kept');
  const partial = fakeClient({ [TLS_VARS.ca]: 'x' });
  await assert.rejects(ensureOpenSearchTls(partial, ENV), new RegExp(RECORD));
  const cleared = fakeClient({});
  assert.equal((await ensureOpenSearchTls(cleared, ENV)).action, 'created');
});
