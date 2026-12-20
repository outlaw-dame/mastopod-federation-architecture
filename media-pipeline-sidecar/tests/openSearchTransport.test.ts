import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { config } from '../src/config/config.ts';
import { openSearchRequestOptions } from '../src/indexing/openSearchTransport.ts';
import { indexMediaAssets } from '../src/indexing/openSearchMediaIndexer.ts';

type Settings = Pick<typeof config, 'opensearchUrl' | 'opensearchUsername' | 'opensearchPassword' | 'opensearchCaPem'>;

function withSettings<T>(settings: Partial<Settings>, run: () => T): T {
  const previous: Settings = {
    opensearchUrl: config.opensearchUrl,
    opensearchUsername: config.opensearchUsername,
    opensearchPassword: config.opensearchPassword,
    opensearchCaPem: config.opensearchCaPem
  };
  Object.assign(config, { opensearchUsername: '', opensearchPassword: '', opensearchCaPem: '' }, settings);
  const restore = () => Object.assign(config, previous);
  try {
    const result = run();
    if (result instanceof Promise) return result.finally(restore) as T;
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

test('plain HTTP OpenSearch sends no credentials', () => {
  withSettings({ opensearchUrl: 'http://opensearch.internal:9200' }, () => {
    const options = openSearchRequestOptions();
    assert.deepEqual(options.headers, {});
    assert.equal(options.dispatcher, undefined);
  });
});

test('credentials and a CA are refused over plain HTTP', () => {
  withSettings({ opensearchUrl: 'http://opensearch.internal:9200', opensearchUsername: 'media', opensearchPassword: 'secret' }, () => {
    assert.throws(() => openSearchRequestOptions(), /require HTTPS/);
  });
});

test('half a credential pair is refused', () => {
  withSettings({ opensearchUrl: 'https://opensearch.internal:9200', opensearchUsername: 'media' }, () => {
    assert.throws(() => openSearchRequestOptions(), /Incomplete OpenSearch credentials/);
  });
});

test('an endpoint carrying credentials or a query is refused', () => {
  for (const opensearchUrl of ['https://user:pass@opensearch.internal:9200', 'https://opensearch.internal:9200/?x=1', 'ftp://opensearch.internal']) {
    withSettings({ opensearchUrl }, () => {
      assert.throws(() => openSearchRequestOptions(), /Invalid OpenSearch endpoint/);
    });
  }
});

test('a CA bundle with anything but CA certificates is refused', () => {
  withSettings({ opensearchUrl: 'https://opensearch.internal:9200', opensearchCaPem: 'not a certificate' }, () => {
    assert.throws(() => openSearchRequestOptions(), /Invalid OpenSearch CA bundle/);
  });
});

test('the indexer sends basic credentials over HTTPS verified by the private CA', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'opensearch-ca-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  try {
    const run = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
    run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Test CA',
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign']);
    run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'node.key', '-out', 'node.csr', '-subj', '/CN=localhost']);
    execFileSync('sh', ['-c', 'printf "subjectAltName=DNS:localhost,IP:127.0.0.1\\nbasicConstraints=CA:FALSE\\n" > ext.cnf'], { cwd: dir });
    run(['x509', '-req', '-in', 'node.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'node.pem', '-days', '1', '-extfile', 'ext.cnf']);
  } catch {
    t.skip('openssl is not available');
    return;
  }

  const authorizations: Array<string | undefined> = [];
  const server = createServer({ key: readFileSync(join(dir, 'node.key')), cert: readFileSync(join(dir, 'node.pem')) }, (request, response) => {
    authorizations.push(request.headers.authorization);
    request.resume();
    request.on('end', () => {
      const body = request.url === '/_bulk' ? '{"errors":false,"items":[]}' : '{"acknowledged":true}';
      response.writeHead(200, { 'content-type': 'application/json' }).end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  const asset = {
    assetId: 'tls-asset', mimeType: 'image/webp', width: 1, height: 1, createdAt: new Date().toISOString(), variants: {}
  } as unknown as Parameters<typeof indexMediaAssets>[0][number]['asset'];

  await withSettings({
    opensearchUrl: `https://localhost:${port}`,
    opensearchUsername: 'media-writer',
    opensearchPassword: 'p@ss:word',
    opensearchCaPem: readFileSync(join(dir, 'ca.pem'), 'utf8')
  }, () => indexMediaAssets([{ asset, signals: [] }]));
  const expected = `Basic ${Buffer.from('media-writer:p@ss:word').toString('base64')}`;
  assert.ok(authorizations.length >= 1);
  assert.ok(authorizations.every((value) => value === expected));

  // Without the private CA the server's certificate is not trusted, so nothing is sent.
  authorizations.length = 0;
  await withSettings({
    opensearchUrl: `https://localhost:${port}`,
    opensearchUsername: 'media-writer',
    opensearchPassword: 'p@ss:word'
  }, () => assert.rejects(indexMediaAssets([{ asset, signals: [] }])));
  assert.equal(authorizations.length, 0);
});
