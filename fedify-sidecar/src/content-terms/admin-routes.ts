/**
 * GET /internal/admin/content-terms   mode, term count, and what each term caught or would catch
 * (MRF admin token, bearer; private network only, like the other /internal/admin routes).
 */
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ContentTermScreen } from "./ContentTermScreen.js";

function tokenMatches(request: FastifyRequest, adminToken: string): boolean {
  const auth = request.headers["authorization"];
  if (typeof auth !== "string" || !adminToken) return false;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match) return false;
  const given = Buffer.from(match[1]!);
  const expected = Buffer.from(adminToken);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function registerContentTermAdminRoutes(app: FastifyInstance, options: { screen: ContentTermScreen; adminToken: string }): void {
  app.get("/internal/admin/content-terms", async (request, reply) => {
    if (!tokenMatches(request, options.adminToken)) return reply.code(401).send({ error: "unauthorized" });
    const report = await options.screen.report();
    return reply.send({
      ...report,
      childSafetyTerms: options.screen.filter.terms.filter((term) => term.tier === "child-safety").map((term) => term.label),
    });
  });
}
