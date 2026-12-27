import { inOwnProcess, Jobs } from './jobs.ts';
import { makeServer } from './server.ts';

const number = (name: string, usual: number): number => {
  const value = Number(process.env[name] ?? usual);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a number above 0`);
  return value;
};

const jobs = new Jobs(inOwnProcess(process.env.CAPTIONS_MODELS ?? '/models', number('CAPTIONS_THREADS', 2)), {
  maxWaiting: number('CAPTIONS_MAX_WAITING', 50),
  keepMs: number('CAPTIONS_KEEP_MINUTES', 30) * 60_000,
});
const server = await makeServer(jobs, { token: process.env.CAPTIONS_TOKEN ?? '', maxSeconds: number('CAPTIONS_MAX_MINUTES', 120) * 60 });
// "::" also takes IPv4; Railway's private network is IPv6.
server.listen(number('PORT', 8790), '::', () => console.log(JSON.stringify({ msg: 'captions service ready' })));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    jobs.close();
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
