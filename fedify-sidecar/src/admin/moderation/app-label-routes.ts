/**
 * Labels for ActivityPods apps (Memory, Paper and others), internal, with the sidecar token:
 *
 * POST /internal/labels/query
 *   { "subjects": ["at://did:plc:…/app.bsky.feed.post/…", { "uri": "at://…", "cid": "bafy…" }, "did:plc:…"],
 *     "labelers": ["did:plc:…"] }                     // optional; default: the sidecar's default labelers
 *   → { "subjects": [{ uri, cid?, labels: [{ src, uri, cid?, val, cts, exp? }], unavailable: [labelerDid], selfLabels: [..] | null }],
 *       "labelers": [{ did, status: "ok" | "unavailable" | "backoff" | "timeout" }] }
 *   Up to 100 subjects (post or standard.site document URIs, account DIDs) and 20 labelers.
 *   A labeler in a subject's `unavailable` list could not be read in time: that is "not known",
 *   never "no labels". `selfLabels` is the author's own labels when the sidecar holds the record.
 *
 * POST /internal/labels/labelers
 *   { "labelers": ["did:plc:…"] }                     // optional; default as above
 *   → { "labelers": [{ did, status, labelValues: [..], definitions: [{ identifier, severity, blurs,
 *        defaultSetting, adultOnly, locales: [{ lang, name, description }] }] }],
 *       "globalDefinitions": [{ identifier, configurable, defaultSetting, adultOnly, blurs, severity, selfApplicable }] }
 *
 * Nothing about the person asking is sent to a labeler.
 */
import type { FastifyInstance } from "fastify";
import { bearerAuthorized } from "../../discovery/routes.js";
import {
  MAX_LABEL_SUBJECTS,
  MAX_LABELERS,
  parseLabelSubject,
  parseLabelerDids,
  type AppLabelLookup,
} from "./app-label-lookup.js";
import { GLOBAL_LABEL_DEFINITIONS, type LabelerDefinitionsReader } from "./app-labeler-definitions.js";

export function registerAppLabelRoutes(app: FastifyInstance, deps: {
  sidecarToken: string;
  defaultLabelers: readonly string[];
  lookup: AppLabelLookup;
  definitions: LabelerDefinitionsReader;
  logger?: { error(message: string, meta?: Record<string, unknown>): void };
}): void {
  const labelersFrom = (value: unknown): string[] | null => {
    if (value === undefined) return deps.defaultLabelers.length > 0 ? [...deps.defaultLabelers] : null;
    return parseLabelerDids(value);
  };

  app.post("/internal/labels/query", { bodyLimit: 256 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!bearerAuthorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const rawSubjects = body["subjects"];
    const labelers = labelersFrom(body["labelers"]);
    if (!Array.isArray(rawSubjects) || rawSubjects.length === 0 || rawSubjects.length > MAX_LABEL_SUBJECTS) {
      return reply.code(400).send({
        error: "invalid_request",
        message: `subjects must be 1 to ${MAX_LABEL_SUBJECTS} post URIs, { uri, cid } entries or account DIDs`,
      });
    }
    if (!labelers) {
      return reply.code(400).send({ error: "invalid_request", message: `labelers must be 1 to ${MAX_LABELERS} distinct DIDs` });
    }
    const subjects = [];
    const seen = new Set<string>();
    for (const raw of rawSubjects) {
      const subject = parseLabelSubject(raw);
      if (!subject) {
        return reply.code(400).send({ error: "invalid_request", message: "each subject must be an at:// post or document URI (with an optional CID) or a DID" });
      }
      const key = `${subject.uri}\u0000${subject.cid ?? ""}`;
      if (!seen.has(key)) {
        seen.add(key);
        subjects.push(subject);
      }
    }
    try {
      return await deps.lookup.query(subjects, labelers);
    } catch (error) {
      deps.logger?.error("labels: query failed", { error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: "unavailable" });
    }
  });

  app.post("/internal/labels/labelers", { bodyLimit: 32 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!bearerAuthorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const labelers = labelersFrom(body["labelers"]);
    if (!labelers) {
      return reply.code(400).send({ error: "invalid_request", message: `labelers must be 1 to ${MAX_LABELERS} distinct DIDs` });
    }
    try {
      return { labelers: await deps.definitions.read(labelers), globalDefinitions: GLOBAL_LABEL_DEFINITIONS };
    } catch (error) {
      deps.logger?.error("labels: labeler definitions failed", { error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: "unavailable" });
    }
  });
}
