/**
 * SSRF guard: addresses are checked up front and again at connect time, so a
 * name that rebinds to an internal address between the two is refused.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch } from 'undici';
import {
  isTestLoopbackHost,
  assertSafeRemoteUrl,
  createRemoteFetchDispatcher,
  createSafeLookup,
  isPublicAddress
} from '../src/security/ssrfGuard.ts';

test('only public unicast addresses pass, in every IPv4 and IPv6 spelling', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e']) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
  for (const ip of [
    '127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '192.0.0.170', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::1', '::', '::127.0.0.1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:8.8.8.8',
    'fe80::1', 'fe9a::1', 'febf::1', 'fec0::1', 'fc00::1', 'fd12:3456::1', 'ff02::1',
    '64:ff9b::7f00:1', '2002:7f00:1::', '2001:0:4136:e378::1', '2001:db8::1', 'not-an-ip'
  ]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});

test('internal names, bare names and non-public literals are refused before any request', async () => {
  for (const url of [
    'http://localhost/a.jpg',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://redis/a.jpg',
    'http://printer.local./a.jpg',
    'http://[::1]/a.jpg',
    'http://[::ffff:127.0.0.1]/a.jpg',
    'http://0x7f.1/a.jpg',
    'http://2130706433/a.jpg',
    'http://169.254.169.254/latest/meta-data/',
    'file:///etc/passwd',
    'gopher://example.com/',
    'https://user:pass@example.com/a.jpg'
  ]) {
    await assert.rejects(assertSafeRemoteUrl(url), undefined, url);
  }
});

test('the connect-time lookup refuses a name whose answers include an internal address', async () => {
  const lookup = createSafeLookup(async (host) =>
    host === 'mixed.example'
      ? [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }]
      : [{ address: '93.184.216.34', family: 4 }]
  );
  const run = (host: string) =>
    new Promise<unknown>((resolve, reject) =>
      lookup(host, { all: true }, (error, address) => (error ? reject(error) : resolve(address)))
    );
  await assert.rejects(run('mixed.example'), /10\.0\.0\.5/);
  assert.deepEqual(await run('media.example'), [{ address: '93.184.216.34', family: 4 }]);
});

test('DNS rebinding: a name that resolves internally at connect time never reaches the server', async () => {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.end('secret');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  // The up-front check saw a public address; the connection resolves to loopback.
  const dispatcher = createRemoteFetchDispatcher({ resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
  try {
    await assert.rejects(fetch(`http://rebind.example:${port}/a.jpg`, { dispatcher }));
    assert.equal(hits, 0);
  } finally {
    await dispatcher.close();
    server.close();
  }
});

test('the end-to-end loopback switch needs NODE_ENV=test, the explicit flag and a reserved .test name', () => {
  const on = { NODE_ENV: 'test', MEDIA_SSRF_TEST_LOOPBACK: 'true' };
  assert.equal(isTestLoopbackHost('remote.e2e.test', on), true);
  assert.equal(isTestLoopbackHost('remote.e2e.test', { ...on, NODE_ENV: 'production' }), false);
  assert.equal(isTestLoopbackHost('remote.e2e.test', { NODE_ENV: 'test' }), false);
  assert.equal(isTestLoopbackHost('remote.e2e.test', { ...on, MEDIA_SSRF_TEST_LOOPBACK: '1' }), false);
  for (const host of ['example.com', 'test', 'evil.test.example.com', 'localhost', '127.0.0.1']) {
    assert.equal(isTestLoopbackHost(host, on), false, host);
  }
});
