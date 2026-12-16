import { describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { superviseCriticalWorker } from "./CriticalWorkerSupervisor.js";
import { ShutdownState, installShutdownAdmission } from "./ShutdownState.js";

describe("critical federation worker supervision", () => {
  it.each(["returned", "rejected"] as const)("fails admission and exit status when a live worker %s", async kind => {
    const state = new ShutdownState();
    const app = Fastify();
    installShutdownAdmission(app, state);
    app.get("/health", async () => ({ status: "ok" }));
    app.get("/ready", async () => ({ status: "ready" }));
    const failure = vi.fn(async () => { state.begin("critical-worker-exited"); });
    let settle!: () => void;
    const running = new Promise<void>((resolve, reject) => {
      settle = () => kind === "returned" ? resolve() : reject(new Error("fixture failure"));
    });
    const watched = superviseCriticalWorker({
      run: () => running,
      shuttingDown: () => state.active,
      onUnexpectedExit: failure,
    });
    try {
      expect((await app.inject("/ready")).statusCode).toBe(200);
      expect(failure).not.toHaveBeenCalled();
      settle();
      await watched;
      expect(failure).toHaveBeenCalledExactlyOnceWith(kind);
      expect(state.exitCode).toBe(1);
      expect((await app.inject("/ready")).statusCode).toBe(503);
      expect((await app.inject("/health")).statusCode).toBe(200);
    } finally {
      settle();
      await watched;
      await app.close();
    }
  });

  it.each(["returned", "rejected"] as const)("does not escalate expected worker %s during signal shutdown", async kind => {
    const state = new ShutdownState();
    let settle!: () => void;
    const running = new Promise<void>((resolve, reject) => {
      settle = () => kind === "returned" ? resolve() : reject(new Error("fixture cancellation"));
    });
    const failure = vi.fn(async () => { state.begin("critical-worker-exited"); });
    const watched = superviseCriticalWorker({
      run: () => running, shuttingDown: () => state.active, onUnexpectedExit: failure,
    });
    state.begin("SIGTERM");
    settle();
    await watched;
    expect(failure).not.toHaveBeenCalled();
    expect(state.exitCode).toBe(0);
  });

  it("does not launch a worker after shutdown has begun", async () => {
    const run = vi.fn(async () => {});
    const failure = vi.fn(async () => {});
    await superviseCriticalWorker({ run, shuttingDown: () => true, onUnexpectedExit: failure });
    expect(run).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();
  });

  it("reports a synchronous startup failure as a rejected worker", async () => {
    const failure = vi.fn(async () => {});
    await superviseCriticalWorker({
      run: () => { throw new Error("fixture failure"); },
      shuttingDown: () => false,
      onUnexpectedExit: failure,
    });
    expect(failure).toHaveBeenCalledExactlyOnceWith("rejected");
  });

  it("does not claim successful supervision if the shutdown callback fails", async () => {
    await expect(superviseCriticalWorker({
      run: async () => {},
      shuttingDown: () => false,
      onUnexpectedExit: async () => { throw new Error("fixture shutdown failed"); },
    })).rejects.toThrow("fixture shutdown failed");
  });
});
