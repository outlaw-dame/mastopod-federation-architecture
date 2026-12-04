#!/usr/bin/env node
/**
 * Read-only smoke test for a deployed fedify sidecar (and the media pipeline
 * when it has a public address). Sends no credentials and changes nothing:
 * every POST below is refused at the auth check before its body is read.
 *
 *   SIDECAR_BASE_URL=https://ap.example.org MEDIA_PIPELINE_BASE_URL=https://media.example.org \
 *     node deploy/railway/smoke-federation.mjs
 *
 * Checks, after waiting up to READY_TIMEOUT_MS (default 5 min) for /ready:
 *   1. /health answers ok and /ready reports the startup finished
 *   2. Internal endpoints refuse requests with no token, and with `Bearer  x`
 *      (two spaces), which split(" ") read as an empty token and so let in
 *      whenever the expected token was unset; they never answer 2xx to them
 *   3. Media pipeline /health answers ok (when MEDIA_PIPELINE_BASE_URL is set)
 */

import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const MAX_BYTES = 256 * 1024;

function originOf(value, name, allowHttp) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  assert.ok(url.protocol === 'https:' || (allowHttp && url.protocol === 'http:'), `${name} must use https`);
  return url.origin;
}

async function request(url, { method = 'GET', headers = {}, body, timeoutMs = 10_000 } = {}) {
  const response = await fetch(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  const chunks = [];
  let bytes = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) throw new Error(`${url}: response larger than ${MAX_BYTES} bytes`);
      chunks.push(chunk);
    }
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, json };
}

// Internal endpoints that take the sidecar or ActivityPods bearer token.
// /internal/ap/fetch is only registered when SIDECAR_TOKEN is set, so a 404
// there means the sidecar has no token and ActivityPods can't reach it: fail.
// The other two depend on optional features (ATProto, provider actor), so a
// 404 is accepted for them.
const GUARDED = [
  { path: '/webhook/outbox', allowMissing: false },
  { path: '/internal/ap/fetch', allowMissing: false },
  { path: '/webhook/outbox-observation', allowMissing: true },
  { path: '/api/internal/atproto/session', allowMissing: true }
];

export async function smoke({ sidecar, mediaPipeline, readyTimeoutMs = 300_000, log = console.log, allowHttp = false }) {
  const origin = originOf(sidecar, 'SIDECAR_BASE_URL', allowHttp);
  const passed = [];
  const check = async (name, fn) => {
    await fn();
    passed.push(name);
    log(`ok - ${name}`);
  };

  const deadline = Date.now() + readyTimeoutMs;
  let last = '';
  for (;;) {
    try {
      const ready = await request(`${origin}/ready`);
      if (ready.status === 200) break;
      last = `HTTP ${ready.status} ${ready.json?.status ?? ''}`.trim();
      if (ready.json?.status === 'startup_failed') throw new Error(`sidecar startup failed: ${JSON.stringify(ready.json?.startup ?? {}).slice(0, 300)}`);
    } catch (error) {
      if (/startup failed/.test(error.message)) throw error;
      last = error.message;
    }
    if (Date.now() > deadline) throw new Error(`sidecar not ready after ${readyTimeoutMs / 1000} s (${last})`);
    await sleep(5000);
  }

  await check('health and readiness', async () => {
    const health = await request(`${origin}/health`);
    assert.equal(health.status, 200, `/health: HTTP ${health.status}`);
    assert.equal(health.json?.status, 'ok', '/health status is not ok');
  });

  for (const { path, allowMissing } of GUARDED) {
    await check(`${path} refuses missing and empty tokens`, async () => {
      for (const authorization of [undefined, 'Bearer', 'Bearer  x', 'Bearer not-the-token']) {
        const headers = { 'content-type': 'application/json' };
        if (authorization !== undefined) headers.authorization = authorization;
        const res = await request(`${origin}${path}`, { method: 'POST', headers, body: '{}' });
        const label = authorization === undefined ? 'no token' : JSON.stringify(authorization);
        assert.ok(res.status < 200 || res.status >= 300, `${path} accepted ${label} with HTTP ${res.status}`);
        assert.ok(
          res.status === 401 || res.status === 403 || (allowMissing && res.status === 404),
          `${path} with ${label}: HTTP ${res.status} (expected 401)`
        );
      }
    });
  }

  if (mediaPipeline) {
    const media = originOf(mediaPipeline, 'MEDIA_PIPELINE_BASE_URL', allowHttp);
    await check('media pipeline health', async () => {
      const res = await request(`${media}/health`);
      assert.equal(res.status, 200, `media pipeline /health: HTTP ${res.status}`);
    });
  }
  return passed;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  smoke({
    sidecar: process.env.SIDECAR_BASE_URL,
    mediaPipeline: process.env.MEDIA_PIPELINE_BASE_URL || '',
    readyTimeoutMs: Number(process.env.READY_TIMEOUT_MS) || 300_000
  })
    .then(async passed => {
      if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `Smoke: ${passed.length} checks passed\n`);
    })
    .catch(error => {
      console.error(`::error::smoke test failed: ${error.message}`);
      process.exit(1);
    });
}
