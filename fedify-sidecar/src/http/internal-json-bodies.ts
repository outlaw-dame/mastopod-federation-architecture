/**
 * JSON bodies are kept as text, because inbox signatures and webhook checks
 * need the bytes that were sent. Internal routes want the parsed value: those
 * that didn't parse it themselves took every body for an empty or invalid one.
 *
 * For routes under /internal/ and /streaming/control the text is parsed before
 * the handler runs; text that isn't JSON answers 400. Inboxes are left alone.
 * Register before the routes: Fastify applies a hook only to later ones.
 */
import type { FastifyInstance } from "fastify";

const JSON_TYPE = /^application\/json\s*(?:;|$)/iu;

export function takesParsedJson(url: string): boolean {
  const path = url.split("?", 1)[0] ?? "";
  if (path.endsWith("/inbox")) return false;
  return path.startsWith("/internal/") || path === "/streaming/control" || path.startsWith("/streaming/control/");
}

export function parseInternalJsonBodies(app: FastifyInstance): void {
  app.addHook("preValidation", async (request, reply) => {
    if (typeof request.body !== "string" || !JSON_TYPE.test(request.headers["content-type"] ?? "")) return;
    if (!takesParsedJson(request.url)) return;
    try {
      request.body = JSON.parse(request.body);
    } catch {
      return reply.code(400).send({ error: "invalid_request", message: "The body is not valid JSON" });
    }
  });
}
