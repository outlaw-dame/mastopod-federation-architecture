/**
 * Accounts on the public broker (the opt-in direct firehose).
 *
 * Admin (MRF admin token, private network only):
 *   POST   /internal/admin/public-firehose/subscribers            body {label, profile | streams}; the password is in the answer, once
 *   GET    /internal/admin/public-firehose/subscribers
 *   DELETE /internal/admin/public-firehose/subscribers/:username
 *
 * Pod (sidecar token): accounts for apps a Pod user approved
 *   POST   /internal/public-firehose/app-subscribers              body {approvedBy, appId, label?, profile | streams}
 *   DELETE /internal/public-firehose/app-subscribers/:username    body or query: approvedBy, appId
 *
 * Public:
 *   GET    /streams/v1/firehose                                   the broker address, topics and CA (no account needed to read this)
 */
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { PUBLIC_STREAM_NAMES, PUBLIC_STREAM_PROFILES, parseStreamSelection } from "../catalog.js";
import { publicTopicName, type PublicFirehoseConfig } from "./config.js";
import type { PublicFirehoseAccess } from "./PublicFirehoseAccess.js";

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
    try { const parsed: unknown = JSON.parse(raw); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}; } catch { return {}; }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).header("cache-control", "no-store").send({ error: { code, message } });
}

function errorStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : "";
  return /required|needs|Unknown|Too many/i.test(message) ? 400 : 502;
}

export function registerPublicFirehoseRoutes(app: FastifyInstance, deps: {
  access: PublicFirehoseAccess;
  config: PublicFirehoseConfig;
  adminToken?: string;
  sidecarToken?: string;
}): void {
  app.get("/streams/v1/firehose", async (_request, reply) => reply.header("cache-control", "public, max-age=300").send({
    protocol: "kafka",
    bootstrapServers: deps.config.publicAddress,
    securityProtocol: "SASL_SSL",
    saslMechanism: "SCRAM-SHA-512",
    access: "An account from this provider's admin, or one a Pod user approved for an app. Each account reads only its streams' topics, with consumer groups named <username>.<anything>.",
    retentionHours: deps.config.retentionMs / 3_600_000,
    topics: Object.fromEntries(PUBLIC_STREAM_NAMES.map((name) => [name, publicTopicName(name)])),
    profiles: PUBLIC_STREAM_PROFILES,
    caPem: deps.config.caPem,
  }));

  if (deps.adminToken) {
    const admin = (request: FastifyRequest, reply: FastifyReply): boolean => {
      if (sameSecret(bearer(request), deps.adminToken)) return true;
      void fail(reply, 401, "UNAUTHORIZED", "Valid admin token required");
      return false;
    };
    app.post("/internal/admin/public-firehose/subscribers", async (request, reply) => {
      if (!admin(request, reply)) return;
      const input = body(request);
      try {
        const made = await deps.access.create({ kind: "server", label: input["label"], streams: parseStreamSelection({ streams: input["streams"], profile: input["profile"] }) });
        return reply.code(201).header("cache-control", "no-store").send({ ...made, note: "The password is shown only now. It is not kept." });
      } catch (error) {
        return fail(reply, errorStatus(error), "CREATE_FAILED", error instanceof Error ? error.message : "Could not make the account");
      }
    });
    app.get("/internal/admin/public-firehose/subscribers", async (request, reply) => {
      if (!admin(request, reply)) return;
      return reply.header("cache-control", "no-store").send({ subscribers: await deps.access.list() });
    });
    app.delete("/internal/admin/public-firehose/subscribers/:username", async (request, reply) => {
      if (!admin(request, reply)) return;
      try {
        const removed = await deps.access.remove(String((request.params as { username?: string }).username ?? ""));
        return removed ? reply.code(204).send() : fail(reply, 404, "NOT_FOUND", "No such subscriber");
      } catch (error) {
        return fail(reply, 502, "REMOVE_FAILED", error instanceof Error ? error.message : "Could not remove the account");
      }
    });
  }

  if (deps.sidecarToken) {
    const pod = (request: FastifyRequest, reply: FastifyReply): boolean => {
      if (sameSecret(bearer(request), deps.sidecarToken)) return true;
      void fail(reply, 401, "unauthorized", "Sidecar token required");
      return false;
    };
    app.post("/internal/public-firehose/app-subscribers", async (request, reply) => {
      if (!pod(request, reply)) return;
      const input = body(request);
      try {
        const made = await deps.access.create({
          kind: "app",
          label: input["label"] ?? input["appId"],
          streams: parseStreamSelection({ streams: input["streams"], profile: input["profile"] }),
          approvedBy: input["approvedBy"],
          appId: input["appId"],
        });
        return reply.code(201).header("cache-control", "no-store").send(made);
      } catch (error) {
        return fail(reply, errorStatus(error), "create_failed", error instanceof Error ? error.message : "Could not make the account");
      }
    });
    app.delete("/internal/public-firehose/app-subscribers/:username", async (request, reply) => {
      if (!pod(request, reply)) return;
      const source = { ...((request.query ?? {}) as Record<string, unknown>), ...body(request) };
      const approvedBy = typeof source["approvedBy"] === "string" ? source["approvedBy"] : "";
      if (!approvedBy) return fail(reply, 400, "bad_request", "approvedBy is required");
      const appId = typeof source["appId"] === "string" && source["appId"] ? source["appId"] : undefined;
      try {
        const removed = await deps.access.remove(String((request.params as { username?: string }).username ?? ""), { approvedBy, ...(appId ? { appId } : {}) });
        return removed ? reply.code(204).send() : fail(reply, 404, "not_found", "No such app subscriber for that account");
      } catch (error) {
        return fail(reply, 502, "remove_failed", error instanceof Error ? error.message : "Could not remove the account");
      }
    });
  }
}
