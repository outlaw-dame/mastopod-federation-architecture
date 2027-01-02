/**
 * GET /internal/admin/content-terms   mode, term count, what each term caught or would catch, and the harm check's counts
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

export function registerContentTermAdminRoutes(
  app: FastifyInstance,
  options: { screen: () => ContentTermScreen | null; adminToken: string },
): void {
  app.get("/internal/admin/content-terms", async (request, reply) => {
    if (!tokenMatches(request, options.adminToken)) return reply.code(401).send({ error: "unauthorized" });
    const screen = options.screen();
    if (!screen) return reply.send({ mode: "off", reason: "nothing screens posts in this process", terms: 0, hits: [] });
    const report = await screen.report();
    return reply.send({
      ...report,
      harm: await screen.harmReport(),
      alwaysRejectTerms: screen.filter.terms.filter((term) => term.tier === "always").length,
    });
  });
}
