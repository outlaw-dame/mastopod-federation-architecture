import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { FeedMediaLinker } from "./FeedMediaLinker.js";

/** As many as the media pipeline signs in one call. */
const MAX_ITEMS = 100;
const MAX_URL = 2_048;

/**
 * POST /internal/media/links   (Authorization: Bearer <sidecar token>)
 *   {"items": [{"url": "https://remote.example/a.jpg", "account"?: "https://remote.example/users/bob"}]}
 *   200 {"items": [{"url", "account"?, "link"}]}
 *
 * For apps that keep posts themselves (Memory): the links the sidecar's own feeds give for the same media. Another
 * server's file comes through the media pipeline's proxy, so its readers never contact that server; media hosted
 * here is linked as it is. `account` is the post's author, signed into the link so suspending them stops it.
 * An item with no link in the answer is left out by the app, never linked to the other server directly.
 */
export function registerMediaLinkRoute(
  app: FastifyInstance,
  options: { linker: Pick<FeedMediaLinker, "linkSlots">; token: string },
): void {
  app.post("/internal/media/links", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!bearerMatches(request.headers["authorization"], options.token)) {
      return reply.status(401).send({ error: "unauthorized" });
    }
    const items = parseItems(request.body);
    if (!items) return reply.status(400).send({ error: "invalid-request" });
    const slots = await options.linker.linkSlots(items.map(({ url, account }) => ({
      items: [{ url }],
      ...(account ? { account } : {}),
    })));
    return reply.status(200).send({
      items: items.flatMap((item, index) => {
        const link = slots[index]?.[0]?.url;
        return link ? [{ ...item, link }] : [];
      }),
    });
  });
}

function parseItems(raw: unknown): Array<{ url: string; account?: string }> | null {
  let body = raw;
  if (typeof raw === "string") {
    try {
      body = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  const list = body && typeof body === "object" ? (body as { items?: unknown }).items : undefined;
  if (!Array.isArray(list) || list.length > MAX_ITEMS) return null;
  return list.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const { url, account } = entry as { url?: unknown; account?: unknown };
    if (typeof url !== "string" || url.length > MAX_URL) return [];
    if (account === undefined) return [{ url }];
    // Without its author a link couldn't be stopped by suspending them: no link then.
    return typeof account === "string" && account.length > 0 && account.length <= MAX_URL ? [{ url, account }] : [];
  });
}

function bearerMatches(header: string | string[] | undefined, token: string): boolean {
  if (!token || typeof header !== "string") return false;
  const [scheme, value] = header.split(" ");
  if (scheme !== "Bearer" || !value) return false;
  const expected = Buffer.from(token);
  const provided = Buffer.from(value);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}
