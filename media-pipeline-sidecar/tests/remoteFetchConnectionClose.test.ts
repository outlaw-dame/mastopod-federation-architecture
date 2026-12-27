import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { fetch } from 'undici';
import { createRemoteFetchDispatcher } from '../src/security/ssrfGuard.ts';

/**
 * Remote media is fetched with "connection: close", so every server hangs up
 * right after its last byte. When the download was being read slowly at that
 * moment, undici 6.29.1 threw an AssertionError from the socket's own event,
 * which nothing can catch: the workers' process ended, and again each time the
 * same file was picked up. An uncaught error fails this test the same way.
 */
test('a server that hangs up while its file is still being read does not end the process', async () => {
  const env = { NODE_ENV: process.env.NODE_ENV, MEDIA_SSRF_TEST_LOOPBACK: process.env.MEDIA_SSRF_TEST_LOOPBACK };
  process.env.NODE_ENV = 'test';
  process.env.MEDIA_SSRF_TEST_LOOPBACK = 'true';
  let sent = 0;
  const server = net.createServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', () => {
      // Sizes around the read buffer's limit, where the last bytes arrive while reading is paused.
      const size = 64 * 1024 + (sent++ * 7919) % 400_000;
      socket.write(`HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: ${size}\r\n\r\n`);
      socket.end(Buffer.alloc(size, 1));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://remote.e2e.test:${(server.address() as AddressInfo).port}/a.jpg`;
  const dispatcher = createRemoteFetchDispatcher();
  let left = 400;
  try {
    await Promise.all(Array.from({ length: 12 }, async () => {
      while (left-- > 0) {
        const response = await fetch(url, { dispatcher, signal: AbortSignal.timeout(10_000) });
        let received = 0;
        for await (const chunk of response.body!) {
          received += chunk.length;
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        assert.equal(received, Number(response.headers.get('content-length')));
      }
    }));
  } finally {
    await dispatcher.close();
    server.close();
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
