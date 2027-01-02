import type { FastifyInstance } from "fastify";

export type ShutdownReason = "SIGINT" | "SIGTERM" | "uncaughtException" | "unhandledRejection" | "external-ingestion-mode-lost" | "external-ingestion-startup-failed" | "critical-worker-exited";

/** Single cleanup owner; a fatal cause can escalate but never downgrade exit status. */
export class ShutdownState {
  private started = false;
  private failed = false;
  get active(): boolean { return this.started; }
  get exitCode(): 0 | 1 { return this.failed ? 1 : 0; }
  begin(reason: ShutdownReason): boolean {
    if (reason !== "SIGINT" && reason !== "SIGTERM") this.failed = true;
    if (this.started) return false;
    this.started = true;
    return true;
  }
}

/** Refuse new HTTP work before body parsing once cleanup begins. Liveness
 * remains distinct from readiness; already-admitted work drains as before. */
export function installShutdownAdmission(app: FastifyInstance, state: ShutdownState): void {
  app.addHook("onRequest", async (request, reply) => {
    if (!state.active) return;
    const path = request.url.split("?", 1)[0];
    if ((request.method === "GET" || request.method === "HEAD") && path === "/health") return;
    return reply.header("Retry-After", "5").header("Cache-Control", "no-store").code(503).send({ error: "Service unavailable", code: "SHUTTING_DOWN" });
  });
}
