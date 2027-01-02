/**
 * HTTP surface for public streams.
 *
 * Public (any host):
 *   GET  /streams/v1                     the streams, profiles and replay window (no token needed)
 *   GET  /streams/v1/subscribe           server-sent events; Authorization: Bearer pst_…;
 *                                        ?streams=a,b or ?profile=activitypub|atproto|both;
 *                                        resume with Last-Event-ID (or ?cursor=), or start at ?since=<ISO time>
 *
 * Admin (MRF admin token, private network only):
 *   POST   /internal/admin/public-streams/grants        a server grant; the token is in the answer, once
 *   GET    /internal/admin/public-streams/grants
 *   DELETE /internal/admin/public-streams/grants/:id
 *
 * Pod (sidecar token): grants for apps a Pod user approved
 *   POST   /internal/public-streams/app-grants
 *   DELETE /internal/public-streams/app-grants/:id      body or query: approvedBy, appId
 */
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createEffectiveClientIpResolver } from "../security/EffectiveClientIp.js";
import { PUBLIC_STREAMS, PUBLIC_STREAM_PROFILES, parseStreamSelection, type PublicStreamName } from "./catalog.js";
import { decodeCursor } from "./cursor.js";
import type { PublicStreamGrantStore } from "./PublicStreamGrantStore.js";
import { PublicStreamError, type PublicStreamHub, type SubscriberSink } from "./PublicStreamHub.js";

export interface PublicStreamRouteDeps {
  hub: PublicStreamHub;
  grants: PublicStreamGrantStore;
  windowMs: number;
  adminToken?: string;
  sidecarToken?: string;
}

function bearer(request: FastifyRequest): string | null {
  const auth = request.headers["authorization"];
  if (typeof auth !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match ? match[1]! : null;
}

function sameSecret(given: string | null, expected: string | undefined): boolean {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function body(request: FastifyRequest): Record<string, unknown> {
  const raw = request.body;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).header("cache-control", "no-store").send({ error: { code, message } });
}

const MAX_UNSENT_BYTES = 2 * 1024 * 1024;

/** Failed token attempts per client address, to slow guessing and floods. */
class FailedAttempts {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly limit = 20, private readonly windowMs = 60_000) {}
  blocked(key: string, now = Date.now()): boolean {
    const hit = this.hits.get(key);
    return !!hit && hit.resetAt > now && hit.count >= this.limit;
  }
  record(key: string, now = Date.now()): void {
    if (this.hits.size > 50_000) this.hits.clear();
    const hit = this.hits.get(key);
    if (!hit || hit.resetAt <= now) this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
    else hit.count++;
  }
}

function selection(source: Record<string, unknown>): PublicStreamName[] {
  return parseStreamSelection({ streams: source["streams"], profile: source["profile"] });
}

export function registerPublicStreamRoutes(app: FastifyInstance, deps: PublicStreamRouteDeps): void {
  const clientIp = createEffectiveClientIpResolver();
  const failed = new FailedAttempts();

  app.get("/streams/v1", async (_request, reply) => {
    return reply.header("cache-control", "public, max-age=300").send({
      transport: "sse",
      subscribe: "/streams/v1/subscribe",
      authentication: "Authorization: Bearer <token>, from this provider's admin or approved by a Pod user",
      replayWindowHours: Math.round((deps.windowMs / 3_600_000) * 10) / 10,
      streams: PUBLIC_STREAMS,
      profiles: PUBLIC_STREAM_PROFILES,
    });
  });

  app.get("/streams/v1/subscribe", async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    if ("access_token" in query || "token" in query) {
      return fail(reply, 400, "token_in_url", "Send the token in the Authorization header, never in the address");
    }
    let grant;
    try {
      grant = await deps.grants.lookup(bearer(request));
    } catch {
      return fail(reply, 503, "unavailable", "Stream tokens cannot be checked right now; try again shortly");
    }
    if (!grant) {
      // A valid token always gets through. Repeated bad ones from one address are slowed.
      const ip = clientIp(request);
      if (ip !== "unknown") {
        if (failed.blocked(ip)) return fail(reply, 429, "too_many_attempts", "Too many failed attempts; try again in a minute");
        failed.record(ip);
      }
      return fail(reply, 401, "unauthorized", "A valid stream token is required");
    }

    let streams: PublicStreamName[];
    try {
      streams = selection(query);
    } catch (error) {
      return fail(reply, 400, "bad_streams", error instanceof Error ? error.message : "Bad stream selection");
    }
    if (streams.length === 0) streams = [...grant.streams];
    const notAllowed = streams.filter((name) => !grant.streams.includes(name));
    if (notAllowed.length) return fail(reply, 403, "stream_not_allowed", `This token may not read: ${notAllowed.join(", ")}`);

    const lastEventId = request.headers["last-event-id"];
    const rawCursor = typeof lastEventId === "string" && lastEventId ? lastEventId : query["cursor"];
    let positions;
    if (rawCursor !== undefined && rawCursor !== "") {
      positions = decodeCursor(rawCursor) ?? undefined;
      if (!positions) return fail(reply, 400, "bad_cursor", "The cursor is not one this provider gave out");
    }
    let sinceMs: number | undefined;
    if (!positions && typeof query["since"] === "string" && query["since"]) {
      sinceMs = Date.parse(query["since"]);
      if (!Number.isFinite(sinceMs)) return fail(reply, 400, "bad_since", "since must be an ISO 8601 time");
    }

    const request_ = { grantId: grant.id, maxConnectionsForGrant: grant.maxConnections, streams, positions, sinceMs };
    try {
      deps.hub.admit(request_);
    } catch (error) {
      if (error instanceof PublicStreamError) return fail(reply, error.status, error.code, error.message);
      throw error;
    }

    reply.hijack();
    const raw = reply.raw;
    let end: (() => void) | undefined;
    let closed = false;
    const sink: SubscriberSink = {
      send(event, data, id) {
        if (closed || raw.destroyed || raw.writableEnded) return false;
        // Past this much unsent, the client is too far behind: it reconnects from its cursor.
        if (raw.writableLength > MAX_UNSENT_BYTES) return false;
        try {
          const text = event === "" ? ": keepalive\n\n" : `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${data}\n\n`;
          raw.write(text);
          return true;
        } catch {
          return false;
        }
      },
      pressured() {
        return raw.writableNeedDrain;
      },
      drained(timeoutMs) {
        if (closed || raw.destroyed) return Promise.resolve(false);
        if (!raw.writableNeedDrain) return Promise.resolve(true);
        return new Promise((resolve) => {
          const timer = setTimeout(() => { cleanup(); resolve(false); }, timeoutMs);
          const onDrain = () => { cleanup(); resolve(true); };
          const onClose = () => { cleanup(); resolve(false); };
          const cleanup = () => { clearTimeout(timer); raw.off("drain", onDrain); raw.off("close", onClose); };
          raw.once("drain", onDrain);
          raw.once("close", onClose);
        });
      },
      close() {
        if (closed) return;
        closed = true;
        if (!raw.destroyed) raw.end();
      },
    };
    raw.once("close", () => { closed = true; end?.(); });
    raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, private",
      "x-content-type-options": "nosniff",
      "x-accel-buffering": "no",
      connection: "keep-alive",
    });
    raw.write(`: subscribed to ${streams.join(",")}\n\n`);
    try {
      end = await deps.hub.subscribe(request_, sink);
    } catch (error) {
      // Another connection took the last place between the check and now.
      const code = error instanceof PublicStreamError ? error.code : "internal_error";
      sink.send("error", JSON.stringify({ code }));
      sink.close();
      return;
    }
    if (closed) end();
  });

  // ---- Admin: server grants ----------------------------------------------
  if (deps.adminToken) {
    const admin = (request: FastifyRequest, reply: FastifyReply): boolean => {
      if (sameSecret(bearer(request), deps.adminToken)) return true;
      void fail(reply, 401, "UNAUTHORIZED", "Valid admin token required");
      return false;
    };

    app.post("/internal/admin/public-streams/grants", async (request, reply) => {
      if (!admin(request, reply)) return;
      const input = body(request);
      try {
        const { grant, token } = await deps.grants.create({
          kind: "server",
          label: String(input["label"] ?? ""),
          streams: selection(input),
          maxConnections: input["maxConnections"] as number | undefined,
          expiresInDays: input["expiresInDays"] as number | undefined,
        });
        return reply.code(201).header("cache-control", "no-store").send({ grant, token, note: "The token is shown only now. Only its hash is kept." });
      } catch (error) {
        return fail(reply, 400, "BAD_REQUEST", error instanceof Error ? error.message : "Bad request");
      }
    });

    app.get("/internal/admin/public-streams/grants", async (request, reply) => {
      if (!admin(request, reply)) return;
      return reply.header("cache-control", "no-store").send({ grants: await deps.grants.list(), connections: deps.hub.connectionCount });
    });

    app.delete("/internal/admin/public-streams/grants/:id", async (request, reply) => {
      if (!admin(request, reply)) return;
      const id = String((request.params as { id?: string }).id ?? "");
      const removed = await deps.grants.revoke(id);
      return removed ? reply.code(204).send() : fail(reply, 404, "NOT_FOUND", "No such grant");
    });
  }

  // ---- Pod: grants for apps a user approved -------------------------------
  if (deps.sidecarToken) {
    const pod = (request: FastifyRequest, reply: FastifyReply): boolean => {
      if (sameSecret(bearer(request), deps.sidecarToken)) return true;
      void fail(reply, 401, "unauthorized", "Sidecar token required");
      return false;
    };

    app.post("/internal/public-streams/app-grants", async (request, reply) => {
      if (!pod(request, reply)) return;
      const input = body(request);
      try {
        const { grant, token } = await deps.grants.create({
          kind: "app",
          label: String(input["label"] ?? input["appId"] ?? ""),
          streams: selection(input),
          maxConnections: input["maxConnections"] as number | undefined,
          expiresInDays: (input["expiresInDays"] as number | undefined) ?? 365,
          approvedBy: input["approvedBy"] as string | undefined,
          appId: input["appId"] as string | undefined,
        });
        return reply.code(201).header("cache-control", "no-store").send({ grant, token });
      } catch (error) {
        return fail(reply, 400, "bad_request", error instanceof Error ? error.message : "Bad request");
      }
    });

    app.delete("/internal/public-streams/app-grants/:id", async (request, reply) => {
      if (!pod(request, reply)) return;
      const id = String((request.params as { id?: string }).id ?? "");
      const source = { ...((request.query ?? {}) as Record<string, unknown>), ...body(request) };
      const approvedBy = typeof source["approvedBy"] === "string" ? source["approvedBy"] : "";
      if (!approvedBy) return fail(reply, 400, "bad_request", "approvedBy is required");
      const appId = typeof source["appId"] === "string" && source["appId"] ? source["appId"] : undefined;
      const removed = await deps.grants.revoke(id, { approvedBy, ...(appId ? { appId } : {}) });
      return removed ? reply.code(204).send() : fail(reply, 404, "not_found", "No such app grant for that account");
    });
  }
}
