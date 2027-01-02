/**
 * The process that runs EmbeddingGemma 2 (topic-model/worker.mjs), shared by what asks it things: the topics of
 * posts on Explore (TopicModel.ts), what posts mean (PostMeanings.ts), which headlines tell the same story (SameStory.ts), the sense of filtered words
 * (content-terms/TermSense.ts) and which posts look harmful (content-terms/HarmCheck.ts).
 *
 * The model runs in a process of its own: it would hold this one up for about a tenth of a second per post, and it
 * takes several hundred megabytes. It is started when there is something to ask and ended after IDLE_MS without.
 * It gets no secrets, and nothing leaves this server.
 */
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const IDLE_MS = 5 * 60 * 1000;

export interface ModelRequest { texts: string[]; picture?: string; about?: "sense" | "event" | "harm" | "meaning" }

export interface TopicProcess {
  send(message: ModelRequest & { id: number }): void;
  onMessage(listener: (message: unknown) => void): void;
  onEnd(listener: (reason: string) => void): void;
  stop(): void;
}

interface Running {
  process: TopicProcess;
  waiting: Map<number, { resolve: (message: Record<string, unknown>) => void; reject: (error: Error) => void }>;
}

function startProcess(pictures: boolean): TopicProcess {
  // From src and from dist alike, the folder is two levels up.
  const child = fork(fileURLToPath(new URL("../../topic-model/worker.mjs", import.meta.url)), [], {
    execArgv: [],
    env: { PATH: process.env["PATH"], NODE_ENV: process.env["NODE_ENV"], HF_CACHE_DIR: process.env["HF_CACHE_DIR"] || "models", TOPIC_PICTURES: String(pictures) },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  return {
    send: (message) => { child.send(message, () => undefined); },
    onMessage: (listener) => { child.on("message", listener); },
    onEnd: (listener) => {
      child.on("error", (error) => listener(error.message));
      child.on("exit", (code, signal) => listener(`ended with ${signal ?? code}`));
    },
    stop: () => { child.kill(); },
  };
}

export class ModelProcess {
  private running: Running | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private nextId = 0;

  constructor(private readonly deps: { start?: () => TopicProcess; pictures?: boolean; idleMs?: number } = {}) {}

  /** The process's answer; throws when it doesn't come within `answerMs`, the start of the model included. */
  ask(request: ModelRequest, answerMs: number): Promise<Record<string, unknown>> {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const { process: child, waiting } = this.running ??= this.start();
    const id = ++this.nextId;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        settle(reject)(new Error("no answer in time"));
        // One that hangs would never answer again; the next question starts another.
        if (this.running?.process === child) this.stop();
      }, answerMs);
      timer.unref?.();
      const settle = <T>(done: (value: T) => void) => (value: T) => { clearTimeout(timer); waiting.delete(id); done(value); this.rest(); };
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      child.send({ id, ...request });
    });
  }

  /** Ends the process; what still waits for an answer gets an error. */
  stop(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const running = this.running;
    this.running = null;
    running?.process.stop();
    for (const { reject } of [...running?.waiting.values() ?? []]) reject(new Error("the model was stopped"));
  }

  /** Lets the process go when nothing follows. */
  private rest(): void {
    if (!this.running || this.running.waiting.size > 0) return;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), this.deps.idleMs ?? IDLE_MS);
    this.idle.unref?.();
  }

  private start(): Running {
    const running: Running = { process: (this.deps.start ?? (() => startProcess(this.deps.pictures ?? false)))(), waiting: new Map() };
    const fail = (reason: string) => {
      if (this.running === running) this.running = null;
      for (const { reject } of [...running.waiting.values()]) reject(new Error(reason));
    };
    running.process.onEnd(fail);
    running.process.onMessage((raw) => {
      const message = (raw ?? {}) as Record<string, unknown>;
      if (typeof message["id"] !== "number") return fail(String(message["failed"] ?? "the topic model sent something else"));
      const asked = running.waiting.get(message["id"]);
      if (typeof message["failed"] === "string") asked?.reject(new Error(message["failed"]));
      else asked?.resolve(message);
    });
    return running;
  }
}

let shared: ModelProcess | null = null;
/** One process for everything in this server; it can read pictures when Explore's topics ask for them. */
export function sharedModelProcess(env: NodeJS.ProcessEnv = process.env): ModelProcess {
  const pictures = env["DISCOVERY_TOPIC_MODEL"] === "true" && ["true", "measure"].includes(env["DISCOVERY_TOPIC_PICTURES"] ?? "");
  return shared ??= new ModelProcess({ pictures });
}
