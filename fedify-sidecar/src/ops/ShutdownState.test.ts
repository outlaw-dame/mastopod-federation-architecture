import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { ShutdownState, installShutdownAdmission } from "./ShutdownState.js";

describe("shutdown outcome and admission", () => {
  it.each(["SIGINT","SIGTERM"] as const)("normal %s drains once and exits zero", reason => {
    const state = new ShutdownState();
    expect(state.begin(reason)).toBe(true);
    expect(state.begin(reason)).toBe(false);
    expect(state.exitCode).toBe(0);
  });

  it.each(["uncaughtException","unhandledRejection","external-ingestion-mode-lost","external-ingestion-startup-failed","critical-worker-exited"] as const)("fatal %s retains failed exit status even after signals", reason => {
    const state = new ShutdownState();
    expect(state.begin(reason)).toBe(true);
    expect(state.begin("SIGTERM")).toBe(false);
    expect(state.exitCode).toBe(1);
  });

  it("escalates a normal drain when a fatal error occurs during cleanup", () => {
    const state = new ShutdownState();
    expect(state.begin("SIGTERM")).toBe(true);
    expect(state.begin("uncaughtException")).toBe(false);
    expect(state.begin("SIGINT")).toBe(false);
    expect(state.exitCode).toBe(1);
  });

  it("refuses new HTTP work and readiness before parsing, but retains liveness", async () => {
    const app = Fastify();
    const state = new ShutdownState();
    installShutdownAdmission(app,state);
    let accepted = 0;
    app.get("/health", async () => ({status:"ok"}));
    app.get("/ready", async () => ({status:"ready"}));
    app.post("/inbox", async () => { accepted++; return {accepted:true}; });
    try {
      expect((await app.inject({method:"POST",url:"/inbox",payload:{ok:true}})).statusCode).toBe(200);
      expect((await app.inject("/ready")).statusCode).toBe(200);
      state.begin("SIGTERM");
      const responses = await Promise.all([
        app.inject({method:"POST",url:"/inbox",headers:{"content-type":"application/json"},payload:"invalid json"}),
        app.inject("/ready"),
        app.inject("/health?probe=1")
      ]);
      expect(responses.map(r=>r.statusCode)).toEqual([503,503,200]);
      expect(responses[0].headers["retry-after"]).toBe("5");
      expect(responses[0].json().code).toBe("SHUTTING_DOWN");
      expect(accepted).toBe(1);
    } finally { await app.close(); }
  });
});
