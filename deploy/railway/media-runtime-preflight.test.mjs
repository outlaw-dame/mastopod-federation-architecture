import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyMediaRuntimeCommands } from './media-runtime-preflight.mjs';
const env = '11111111-1111-4111-8111-111111111111';
const api = '22222222-2222-4222-8222-222222222222';
const worker = '33333333-3333-4333-8333-333333333333';
const image = 'ghcr.io/outlaw-dame/media-pipeline-sidecar@sha256:' + 'a'.repeat(64);
const plan = { environmentId: env, services: [{label:'media-pipeline',serviceId:api,image},{label:'media-worker-1',serviceId:worker,image}] };
function client(commands, actual = env) {
  return { async request(query, variables) {
    assert.match(query, /^query/);
    if (query.includes('projectToken')) return { projectToken: { environmentId: actual } };
    assert.equal(variables.environmentId, env);
    return { serviceInstance: commands[variables.serviceId] };
  } };
}
test('permits default API and direct combined or split workers', async () => {
  for (const name of ['allWorkers','processVideoWorker']) await verifyMediaRuntimeCommands(client({[api]:{startCommand:null},[worker]:{startCommand:'node --import tsx src/workers/'+name+'.ts'}}),plan);
});
test('rejects old npm worker, missing override, and noncanonical commands', async () => {
  for (const startCommand of ['npm run worker:all',null,'node --import tsx src/workers/allWorkers.ts; echo x']) await assert.rejects(verifyMediaRuntimeCommands(client({[api]:{startCommand:null},[worker]:{startCommand}}),plan),/incompatible runtime/);
});
test('rejects wrong environment and missing schema field', async () => {
  await assert.rejects(verifyMediaRuntimeCommands(client({},worker),plan),/different Railway environment/);
  await assert.rejects(verifyMediaRuntimeCommands(client({[api]:{} }),plan),/cannot verify/);
});
test('rejects legacy API command before workers', async () => {
  await assert.rejects(verifyMediaRuntimeCommands(client({[api]:{startCommand:'npm start'}}),plan),/incompatible runtime/);
});
