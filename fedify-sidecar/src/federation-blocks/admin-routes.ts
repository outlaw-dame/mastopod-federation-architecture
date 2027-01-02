/**
 * Admin routes for server block lists (MRF admin token, bearer):
 *
 *   GET    /internal/admin/federation-blocks                     status: sources, counts, allow list, held
 *   GET    /internal/admin/federation-blocks/entries             every block in force
 *   GET    /internal/admin/federation-blocks/report              matches per domain and edge (blocked / would block)
 *   POST   /internal/admin/federation-blocks/refresh             read the lists again now
 *   POST   /internal/admin/federation-blocks/held/:domain/approve   apply a block that was held for review
 *   PUT    /internal/admin/federation-blocks/allow/:domain       never block this host (subdomains included)
 *   DELETE /internal/admin/federation-blocks/allow/:domain
 *   PUT    /internal/admin/federation-blocks/block/:domain       manual block, body {"severity":"suspend"|"silence","reason"?}
 *   DELETE /internal/admin/federation-blocks/block/:domain
 */
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { FederationBlockService } from "./FederationBlockService.js";

export function hasAdminToken(request: FastifyRequest, adminToken: string): boolean {
  const auth = request.headers["authorization"];
  if (typeof auth !== "string" || !adminToken) return false;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match) return false;
  const given = Buffer.from(match[1]!);
  const expected = Buffer.from(adminToken);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function body(request: FastifyRequest): Record<string, unknown> {
  const raw = request.body;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).header("cache-control", "no-store").send({ error: { code, message } });
}

export function registerFederationBlockAdminRoutes(
  app: FastifyInstance,
  deps: { service: FederationBlockService; adminToken: string },
): void {
  const guard = (request: FastifyRequest, reply: FastifyReply): boolean => {
    if (hasAdminToken(request, deps.adminToken)) return true;
    void fail(reply, 401, "UNAUTHORIZED", "Valid admin token required");
    return false;
  };
  const domainParam = (request: FastifyRequest) => String((request.params as { domain?: string }).domain ?? "");
  const run = async (reply: FastifyReply, work: () => Promise<unknown>) => {
    try {
      return reply.header("cache-control", "no-store").send(await work());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = /valid hostname|own host|severity/i.test(message) ? 400 : /try again/i.test(message) ? 409 : 500;
      return fail(reply, status, status === 500 ? "INTERNAL_ERROR" : "BAD_REQUEST", message);
    }
  };

  app.get("/internal/admin/federation-blocks", async (request, reply) => {
    if (!guard(request, reply)) return;
    return run(reply, () => deps.service.status());
  });

  app.get("/internal/admin/federation-blocks/entries", async (request, reply) => {
    if (!guard(request, reply)) return;
    return run(reply, async () => ({ entries: await deps.service.entries() }));
  });

  app.get("/internal/admin/federation-blocks/report", async (request, reply) => {
    if (!guard(request, reply)) return;
    return run(reply, () => deps.service.report());
  });

  app.post("/internal/admin/federation-blocks/refresh", async (request, reply) => {
    if (!guard(request, reply)) return;
    return run(reply, () => deps.service.refresh({ force: body(request)["force"] === true }));
  });

  app.post("/internal/admin/federation-blocks/held/:domain/approve", async (request, reply) => {
    if (!guard(request, reply)) return;
    return run(reply, async () => {
      const approved = await deps.service.approveHeld(domainParam(request));
      if (!approved) throw new Error("No held block for that valid hostname");
      return { approved: true };
    });
  });

  app.put("/internal/admin/federation-blocks/allow/:domain", async (request, reply) => {
    if (!guard(request, reply)) return;
    return run(reply, async () => {
      await deps.service.allow(domainParam(request));
      return { allowed: true };
    });
  });

  app.delete("/internal/admin/federation-blocks/allow/:domain", async (request, reply) => {
    if (!guard(request, reply)) return;
    return run(reply, async () => ({ removed: await deps.service.disallow(domainParam(request)) }));
  });

  app.put("/internal/admin/federation-blocks/block/:domain", async (request, reply) => {
    if (!guard(request, reply)) return;
    return run(reply, async () => {
      const input = body(request);
      const severity = input["severity"] ?? "suspend";
      if (severity !== "suspend" && severity !== "silence") throw new Error("severity must be suspend or silence");
      await deps.service.blockManually(
        domainParam(request),
        severity,
        typeof input["reason"] === "string" ? input["reason"] : undefined,
      );
      return { blocked: true, severity };
    });
  });

  app.delete("/internal/admin/federation-blocks/block/:domain", async (request, reply) => {
    if (!guard(request, reply)) return;
    return run(reply, async () => ({ removed: await deps.service.unblockManually(domainParam(request)) }));
  });
}

/**
 * Admin routes answer only on this service's private address unless ADMIN_API_PUBLIC=true: a request that
 * arrives through the public host (Host header equal to the public domain) gets 404.
 */
export function registerAdminPrivateOnlyGuard(app: FastifyInstance, publicHosts: string[], allowPublic: boolean): void {
  if (allowPublic) return;
  const hosts = new Set(publicHosts.map((host) => host.toLowerCase()).filter(Boolean));
  if (hosts.size === 0) return;
  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0] ?? "";
    if (!path.startsWith("/internal/admin/")) return;
    // Either header naming the public host is enough: a client can add X-Forwarded-Host, never remove Host.
    const seen = [request.headers.host, request.headers["x-forwarded-host"]]
      .flatMap((value) => (Array.isArray(value) ? value : [value]))
      .flatMap((value) => String(value ?? "").split(","))
      .map((value) => value.trim().toLowerCase().replace(/:\d+$/, ""))
      .filter(Boolean);
    if (seen.some((host) => hosts.has(host))) {
      return reply.code(404).send({ error: "Not found" });
    }
  });
}
