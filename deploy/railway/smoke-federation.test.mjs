// node --test deploy/railway/smoke-federation.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { smoke } from './smoke-federation.mjs';

const TOKEN = 't'.repeat(40);

function sidecar({ emptyTokenOpens = false, ready = 200, tokenSet = true } = {}) {
  const server = createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    req.resume();
    req.on('end', () => {
      if (req.url === '/ready') return send(ready, { status: ready === 200 ? 'ready' : 'starting' });
      if (req.url === '/health') return send(200, { status: 'ok' });
      if (req.method === 'POST' && req.url === '/webhook/outbox') {
        const [scheme, token] = String(req.headers.authorization ?? '').split(' ');
        const expected = emptyTokenOpens ? '' : TOKEN;
        return scheme === 'Bearer' && token === expected ? send(202, {}) : send(401, { error: 'Unauthorized' });
      }
      // Like the sidecar: the remote-fetch route exists only when SIDECAR_TOKEN is set.
      if (req.method === 'POST' && req.url === '/internal/ap/fetch' && tokenSet) return send(401, { error: 'Unauthorized' });
      return send(404, {});
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const run = async (server, extra = {}) => {
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await smoke({ sidecar: base, mediaPipeline: base, allowHttp: true, readyTimeoutMs: 1, log: () => {}, ...extra });
  } finally {
    server.close();
  }
};

test('passes against a correctly configured sidecar', async () => {
  assert.equal((await run(await sidecar())).length, 6);
});

test('fails when an empty bearer token opens an internal endpoint', async () => {
  await assert.rejects(run(await sidecar({ emptyTokenOpens: true })), /accepted "Bearer  x" with HTTP 202/);
});

test('fails when the sidecar never becomes ready', async () => {
  await assert.rejects(run(await sidecar({ ready: 503 })), /not ready/);
});

test('fails when the sidecar has no SIDECAR_TOKEN (remote-fetch route missing)', async () => {
  await assert.rejects(run(await sidecar({ tokenSet: false })), /internal\/ap\/fetch/);
});
