import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { RailwayClient, assertTokenEnvironment, validatePlan } from './railway.mjs';

const apiCommand = 'node --import tsx src/server/queueIngress.ts';
const workerCommands = new Set(['allWorkers','ingestWorker','fetchWorker','processImageWorker','processVideoWorker','videoRenditionWorker','finalizeWorker'].map(name => 'node --import tsx src/workers/' + name + '.ts'));

export async function verifyMediaRuntimeCommands(client, plan) {
  validatePlan(plan);
  await assertTokenEnvironment(client, plan.environmentId);
  const media = plan.services.filter(s => s.label === 'media-pipeline' || /^media-worker-[1-9][0-9]*$/.test(s.label));
  if (media.filter(s => s.label === 'media-pipeline').length !== 1) throw new Error('Exactly one media API service is required');
  for (const service of media) {
    const data = await client.request('query($serviceId: String!, $environmentId: String!) { serviceInstance(serviceId: $serviceId, environmentId: $environmentId) { startCommand } }', { serviceId: service.serviceId, environmentId: plan.environmentId });
    const instance = data?.serviceInstance;
    if (!instance || !Object.hasOwn(instance, 'startCommand')) throw new Error(service.label + ': cannot verify runtime start command; no deployment attempted');
    const raw = instance.startCommand;
    if (raw !== null && typeof raw !== 'string') throw new Error(service.label + ': invalid start command');
    const command = raw === null ? '' : raw.trim();
    const valid = service.label === 'media-pipeline' ? command === '' || command === apiCommand : workerCommands.has(command);
    if (!valid) throw new Error(service.label + ': incompatible runtime start command; migrate to documented direct Node entrypoint before deployment');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    const plan = JSON.parse(await readFile(process.argv[2], 'utf8'));
    await verifyMediaRuntimeCommands(new RailwayClient({ token: process.env.RAILWAY_TOKEN }), plan);
    console.log('Media runtime start commands verified');
  } catch (error) {
    console.error('Media runtime preflight failed: ' + error.message);
    process.exitCode = 1;
  }
}
