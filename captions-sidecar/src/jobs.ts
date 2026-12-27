/**
 * The line of clips waiting for captions. One is read at a time, in a process that loads a model, answers and ends, so
 * between clips the service holds no model in memory. Answers wait a while to be fetched, then go.
 */
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { WorkerMessage } from './worker.ts';

export interface JobView {
  id: string;
  status: 'waiting' | 'working' | 'done' | 'failed';
  progress: number;
  language: string | null;
  model: string | null;
  vtt: string | null;
}
interface Job extends JobView {
  file: string;
  seconds: number;
  given: string | null;
}
export type Run = (job: { file: string; language: string | null; seconds: number }, progress: (share: number) => void, signal: AbortSignal) => Promise<Extract<WorkerMessage, { type: 'done' }>>;

export class Jobs {
  private readonly jobs = new Map<string, Job>();
  private readonly line: Job[] = [];
  private readonly stop = new AbortController();
  private busy = false;
  private readonly run: Run;
  private readonly options: { maxWaiting: number; keepMs: number };

  constructor(run: Run, options: { maxWaiting: number; keepMs: number }) {
    this.run = run;
    this.options = options;
  }

  get full(): boolean {
    return this.line.length >= this.options.maxWaiting;
  }

  add(file: string, seconds: number, given: string | null): JobView {
    const job: Job = { id: randomUUID(), status: 'waiting', progress: 0, language: given, model: null, vtt: null, file, seconds, given };
    this.jobs.set(job.id, job);
    this.line.push(job);
    void this.next();
    return view(job);
  }

  get(id: string): JobView | null {
    const job = this.jobs.get(id);
    return job ? view(job) : null;
  }

  close(): void {
    this.stop.abort();
    for (const job of this.line.splice(0)) void rm(job.file, { force: true });
  }

  private async next(): Promise<void> {
    if (this.busy || this.stop.signal.aborted) return;
    const job = this.line.shift();
    if (!job) return;
    this.busy = true;
    job.status = 'working';
    const began = Date.now();
    try {
      const answer = await this.run({ file: job.file, language: job.given, seconds: job.seconds }, (share) => { job.progress = share; }, this.stop.signal);
      Object.assign(job, { status: 'done', progress: 1, language: answer.language, model: answer.model, vtt: answer.vtt });
      // Never the words themselves.
      console.log(JSON.stringify({ msg: 'captions made', seconds: Math.round(job.seconds), tookMs: Date.now() - began, language: answer.language, model: answer.model, cues: answer.cues }));
    } catch (error) {
      job.status = 'failed';
      console.error(JSON.stringify({ msg: 'captions failed', seconds: Math.round(job.seconds), tookMs: Date.now() - began, error: String(error) }));
    } finally {
      await rm(job.file, { force: true }).catch(() => {});
      setTimeout(() => this.jobs.delete(job.id), this.options.keepMs).unref();
      this.busy = false;
      void this.next();
    }
  }
}

const view = ({ id, status, progress, language, model, vtt }: Job): JobView => ({ id, status, progress, language, model, vtt });

export function inOwnProcess(models: string, threads: number): Run {
  return ({ file, language, seconds }, progress, signal) => new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(new URL('./worker.ts', import.meta.url)), [file, language ?? '', models, String(threads)], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { PATH: process.env.PATH },
    });
    let answer: Extract<WorkerMessage, { type: 'done' }> | null = null;
    // Reading takes well under the clip's own length; far over it, something is stuck.
    const limit = setTimeout(() => child.kill('SIGKILL'), (120 + seconds * 3) * 1000);
    const stop = () => child.kill('SIGKILL');
    signal.addEventListener('abort', stop, { once: true });
    child.on('message', (message: WorkerMessage) => {
      if (message.type === 'done') answer = message;
      else progress(message.share);
    });
    child.on('error', reject);
    child.on('exit', (code, killed) => {
      clearTimeout(limit);
      signal.removeEventListener('abort', stop);
      if (answer) resolve(answer);
      else reject(new Error(`the reader ended early (${killed ?? code})`));
    });
  });
}
