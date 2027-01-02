import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { FeedMediaLinker } from "./FeedMediaLinker.js";

/** As many as the media pipeline signs in one call. */
const MAX_ITEMS = 100;
const MAX_URL = 2_048;

/**
 * POST /internal/media/links   (Authorization: Bearer <sidecar token>)
 *   {"items": [{"url": "https://remote.example/a.jpg", "account"?: "https://remote.example/users/bob", "kind"?: "video"}],
 *    "fetch"?: true}
 *   200 {"items": [{"url", "account"?, "link", "presentation"?, "state"?, "sensitive"?}]}
 *
 * For apps that keep posts themselves (Memory): the links the sidecar's own feeds give for the same media. Another
 * server's file comes through the media pipeline's proxy, so its readers never contact that server; media hosted
 * here is linked as it is. `account` is the post's author, signed into the link so suspending them stops it.
 * `presentation` comes with a remote video the pipeline has already fetched: "gif" is a short one without sound, which
 * is how other servers send GIFs; "video" is any other. Without it, ask again later.
 * `state` is "ready" for a file hosted here and once the pipeline has another server's, and then `sensitive` ("nudity" or "graphic") comes
 * with one that its visual review finds may show that: show it as sensitive. "failed" is one that can't be had for now.
 * Without a state the file isn't here yet; `fetch` has such files fetched now, so asking again shortly tells.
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
    const slots = await options.linker.linkSlots(items.map(({ url, account, kind }) => ({
      items: [{ url, ...(kind ? { mimeType: "video/mp4" } : {}) }],
      ...(account ? { account } : {}),
    })), { fetch: wantsFetch(request.body) });
    return reply.status(200).send({
      items: items.flatMap(({ url, account }, index) => {
        const slot = slots[index]?.[0];
        if (!slot) return [];
        return [{ url, ...(account ? { account } : {}), link: slot.url,
          ...(slot.presentation ? { presentation: slot.presentation } : {}),
          ...(slot.state ? { state: slot.state } : {}),
          ...(slot.sensitive ? { sensitive: slot.sensitive } : {}) }];
      }),
    });
  });
}

type AskedItem = { url: string; account?: string; kind?: "video" };

function parseBody(raw: unknown): { items?: unknown; fetch?: unknown } | null {
  let body = raw;
  if (typeof raw === "string") {
    try {
      body = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  return body && typeof body === "object" ? body : null;
}

const wantsFetch = (raw: unknown): boolean => parseBody(raw)?.fetch === true;

function parseItems(raw: unknown): AskedItem[] | null {
  const list = parseBody(raw)?.items;
  if (!Array.isArray(list) || list.length > MAX_ITEMS) return null;
  return list.flatMap((entry: unknown): AskedItem[] => {
    if (!entry || typeof entry !== "object") return [];
    const { url, account, kind } = entry as { url?: unknown; account?: unknown; kind?: unknown };
    if (typeof url !== "string" || url.length > MAX_URL) return [];
    const video = kind === "video" ? { kind: "video" as const } : {};
    if (account === undefined) return [{ url, ...video }];
    // Without its author a link couldn't be stopped by suspending them: no link then.
    return typeof account === "string" && account.length > 0 && account.length <= MAX_URL ? [{ url, account, ...video }] : [];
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
