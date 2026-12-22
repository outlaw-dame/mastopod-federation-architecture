#!/usr/bin/env node
/**
 * TLS material for the hosted staging OpenSearch node, made on the CI runner
 * and sent straight to Railway as environment-wide (shared) variables, so it
 * appears in no log, chat or file that outlives the run.
 *
 *   node deploy/railway/opensearch/provision.mjs ensure-tls --environment <id>
 *
 * Makes a private CA, a node certificate for the private service name (and
 * localhost, for the node's own security tool) and an admin client
 * certificate, then stores the CA certificate, both certificates and both keys.
 * The CA's private key is never stored: renewing means deleting the five
 * variables and the DEPLOY_SECRETS_CREATED_OPENSEARCH_TLS record, then running
 * this again, which issues a new CA. (The record keeps a sealed variable, which
 * the API hides, from being replaced; left in place it keeps the old set.)
 *
 * Like ensure-secrets in ../railway.mjs, nothing is ever replaced: if all five
 * exist they are kept; if only some exist the run stops for review, because a
 * certificate from one CA with a key or CA from another would not start.
 *
 * Environment: RAILWAY_TOKEN, a project token for exactly that environment.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RailwayClient, RailwayError, assertTokenEnvironment } from '../railway.mjs';

export const TLS_VARS = Object.freeze({
  ca: 'OPENSEARCH_CA_PEM',
  nodeCert: 'OPENSEARCH_NODE_CERT_PEM',
  nodeKey: 'OPENSEARCH_NODE_KEY_PEM',
  adminCert: 'OPENSEARCH_ADMIN_CERT_PEM',
  adminKey: 'OPENSEARCH_ADMIN_KEY_PEM'
});
// The node's security settings name exactly these subjects (papel-security.sh).
export const NODE_SUBJECT = '/O=Papel/CN=papel-staging-node';
export const ADMIN_SUBJECT = '/O=Papel/CN=papel-staging-admin';
export const DEFAULT_HOST = 'opensearch.railway.internal';
export const RECORD = 'DEPLOY_SECRETS_CREATED_OPENSEARCH_TLS';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Issues the CA, node and admin certificates with openssl in a private temp dir. */
export function generateTls(host = DEFAULT_HOST, run = (args) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] })) {
  if (!HOST.test(host)) throw new Error('bad OpenSearch host name');
  const dir = mkdtempSync(join(tmpdir(), 'papel-os-tls-'));
  try {
    const f = (name) => join(dir, name);
    run(['req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '1825', '-subj', '/O=Papel/CN=papel-staging-search-ca',
      '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
      '-keyout', f('ca.key'), '-out', f('ca.pem')]);
    const issue = (type, subject, ext) => {
      writeFileSync(f(`${type}.ext`), ext, { mode: 0o600 });
      run(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', subject, '-keyout', f(`${type}.key`), '-out', f(`${type}.csr`)]);
      run(['x509', '-req', '-in', f(`${type}.csr`), '-CA', f('ca.pem'), '-CAkey', f('ca.key'), '-CAcreateserial',
        '-days', '825', '-sha256', '-extfile', f(`${type}.ext`), '-out', f(`${type}.pem`)]);
      // OpenSearch reads PKCS#8 keys only.
      run(['pkcs8', '-topk8', '-nocrypt', '-in', f(`${type}.key`), '-out', f(`${type}.pk8`)]);
    };
    issue('node', NODE_SUBJECT,
      `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth,clientAuth\nsubjectAltName=DNS:${host},DNS:localhost,IP:127.0.0.1\n`);
    issue('admin', ADMIN_SUBJECT,
      'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n');
    const read = (name) => readFileSync(f(name), 'utf8').trim();
    return {
      [TLS_VARS.ca]: read('ca.pem'),
      [TLS_VARS.nodeCert]: read('node.pem'),
      [TLS_VARS.nodeKey]: read('node.pk8'),
      [TLS_VARS.adminCert]: read('admin.pem'),
      [TLS_VARS.adminKey]: read('admin.pk8')
    };
  } finally {
    // The CA key goes with the directory.
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Creates the five TLS variables if none exist; returns what it did, never a value. */
export async function ensureOpenSearchTls(client, environmentId, { host = DEFAULT_HOST, generate = generateTls } = {}) {
  if (!UUID.test(environmentId)) throw new Error('environment must be a Railway environment id (uuid)');
  const { projectId } = await assertTokenEnvironment(client, environmentId);
  const current = await client.request(
    'query($projectId: String!, $environmentId: String!) { variables(projectId: $projectId, environmentId: $environmentId) }',
    { projectId, environmentId }
  );
  const existing = current?.variables;
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    throw new RailwayError('Railway did not return the environment variables as a map. Nothing was changed.');
  }
  const recorded = new Set(String(existing[RECORD] ?? '').split(',').map((n) => n.trim()).filter(Boolean));
  const names = Object.values(TLS_VARS);
  const present = names.filter((name) => Object.hasOwn(existing, name) || recorded.has(name));
  if (present.length === names.length) return { action: 'kept', names };
  if (present.length > 0) {
    throw new RailwayError(`Only some OpenSearch TLS variables exist (${present.join(', ')}). Delete all five and ${RECORD} to issue a new set. Nothing was changed.`);
  }
  const material = generate(host);
  for (const name of names) {
    if (typeof material[name] !== 'string' || !material[name]) throw new Error(`no ${name} was generated`);
  }
  for (const name of names) {
    await client.request('mutation($input: VariableUpsertInput!) { variableUpsert(input: $input) }', {
      input: { projectId, environmentId, name, value: material[name], skipDeploys: true }
    });
    recorded.add(name);
    await client.request('mutation($input: VariableUpsertInput!) { variableUpsert(input: $input) }', {
      input: { projectId, environmentId, name: RECORD, value: [...recorded].sort().join(','), skipDeploys: true }
    });
  }
  return { action: 'created', names };
}

async function main(argv) {
  const [command, flag, environmentId, hostFlag, host] = argv;
  if (command !== 'ensure-tls' || flag !== '--environment' || !environmentId) {
    throw new Error('usage: provision.mjs ensure-tls --environment <id> [--host <name>]');
  }
  if (hostFlag !== undefined && (hostFlag !== '--host' || !host)) throw new Error('bad --host');
  const client = new RailwayClient({ token: process.env.RAILWAY_TOKEN, apiUrl: process.env.RAILWAY_API_URL || undefined });
  const result = await ensureOpenSearchTls(client, environmentId, { host: host || DEFAULT_HOST });
  console.log(`OpenSearch TLS variables ${result.action}: ${result.names.join(', ')}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
