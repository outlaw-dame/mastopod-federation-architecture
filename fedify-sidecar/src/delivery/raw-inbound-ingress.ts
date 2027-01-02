/**
 * The sidecar's own (non-Fedify) inbox ingress.
 *
 * It verifies the delivery's HTTP Signature (RFC 9421 or draft-cavage)
 * before it answers. Before this, it answered 202 to anything and the
 * inbound worker verified later: a delivery that failed verification was
 * dead-lettered silently and the sender, told "accepted", never retried
 * (and a key fetch that merely timed out lost the activity for good).
 *
 *  - invalid or missing signature        -> 401, not enqueued
 *  - key document temporarily unreachable -> 503 + Retry-After, the sender retries
 *  - verified                             -> enqueued with the verified actor, 202
 *
 * The verified actor travels in the envelope (verification source
 * "sidecar-native") so the worker does not verify a second time; the worker
 * still checks that the activity's actor is that verified actor. Key
 * documents come from the same Redis cache the worker uses, fetched signed
 * (InboundKeyDocumentLoader) when not cached.
 *
 * INBOUND_VERIFY_BEFORE_ACCEPT=false is the escape hatch: the old behaviour
 * (202 first, the worker verifies) comes back.
 */

import type { FastifyReply, FastifyRequest } from "fastify";
import { resolveLocale, t as translateLocale } from "../http/locale.js";
import { createInboundEnvelope, type InboundEnvelope } from "../queue/sidecar-redis-queue.js";
import { normalizeHeaders } from "../utils/inbound-headers.js";
import { logger } from "../utils/logger.js";
import { verifyInboundHttpSignature } from "./inbound-http-signature-verifier.js";
import type { InboundKeyDocumentLoader } from "./inbound-key-document-loader.js";
import { localSignerForDelivery } from "./inbound-worker.js";

/** Retry-After for a delivery we could not judge because the sender's key was unreachable. */
export const KEY_UNAVAILABLE_RETRY_AFTER_SECONDS = 60;
/** Retry-After when too many verifications are already in flight. */
export const VERIFY_BUSY_RETRY_AFTER_SECONDS = 30;
const DEFAULT_MAX_IN_FLIGHT = 128;
const MAX_REASON_LENGTH = 200;

export type IngressVerification =
  | { kind: "verified"; actorUri: string }
  | { kind: "invalid"; error: string }
  | { kind: "unavailable"; error: string }
  | { kind: "busy" };

export interface InboundIngressVerifierOptions {
  loader: Pick<InboundKeyDocumentLoader, "verificationFetcher">;
  timeWindowMs?: number;
  /** Verifications allowed in flight at once; beyond it the ingress answers 503. */
  maxInFlight?: number;
  /** Public domain, used to name the local recipient that signs the key fetch. */
  domain?: string;
  activityPodsUrl: string;
  /** Public origins of this provider's Pod actors, to pick a signer for a shared-inbox delivery. */
  localActorOrigins?: readonly string[];
  /**
   * Longest the sender waits for a verdict. Past it the ingress answers 503
   * with Retry-After; the slot stays taken until the work behind it ends, so
   * maxInFlight still bounds what runs.
   */
  deadlineMs?: number;
}

/** Default for deadlineMs: inside Mastodon's ~10 s delivery timeout. */
export const DEFAULT_VERIFY_DEADLINE_MS = 8_000;

export class InboundIngressVerifier {
  private inFlight = 0;
  private readonly maxInFlight: number;

  constructor(private readonly options: InboundIngressVerifierOptions) {
    const max = options.maxInFlight;
    this.maxInFlight = Number.isFinite(max) && (max as number) > 0 ? Math.trunc(max as number) : DEFAULT_MAX_IN_FLIGHT;
  }

  async verify(envelope: InboundEnvelope): Promise<IngressVerification> {
    if (this.inFlight >= this.maxInFlight) return { kind: "busy" };
    this.inFlight += 1;
    const work = this.run(envelope).finally(() => {
      this.inFlight -= 1;
    });
    const deadline = this.options.deadlineMs ?? DEFAULT_VERIFY_DEADLINE_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<IngressVerification>((resolve) => {
      timer = setTimeout(
        () => resolve({ kind: "unavailable", error: "Verification took too long" }),
        Math.max(1, deadline),
      );
      timer.unref?.();
    });
    try {
      return await Promise.race([work, expired]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async run(envelope: InboundEnvelope): Promise<IngressVerification> {
    try {
      const signAs = localSignerForDelivery(envelope, this.options);
      const result = await verifyInboundHttpSignature(
        {
          method: envelope.method,
          path: envelope.path,
          headers: envelope.headers,
          body: typeof envelope.body === "string" ? envelope.body : "",
          receivedAt: envelope.receivedAt,
        },
        {
          fetchDocument: this.options.loader.verificationFetcher(signAs),
          ...(this.options.timeWindowMs !== undefined ? { timeWindowMs: this.options.timeWindowMs } : {}),
        },
      );
      if (result.valid && result.actorUri) return { kind: "verified", actorUri: result.actorUri };
      const error = (result.error ?? "Signature verification failed").slice(0, MAX_REASON_LENGTH);
      return result.temporary ? { kind: "unavailable", error } : { kind: "invalid", error };
    } catch (err) {
      // An unexpected failure in our own code is not the sender's fault.
      logger.error("Inbound signature verification threw", {
        error: err instanceof Error ? err.message : String(err),
      });
      return { kind: "unavailable", error: "Verification error" };
    }
  }
}

export interface RawInboundIngressDeps {
  getQueue(): Pick<{ enqueueInbound(envelope: InboundEnvelope): Promise<void> }, "enqueueInbound"> | null;
  /** Null when INBOUND_VERIFY_BEFORE_ACCEPT=false: accept first, the worker verifies. */
  verifier: Pick<InboundIngressVerifier, "verify"> | null;
  /** Answers 503 for a full Redis stream; false for any other error. */
  sendQueueCapacityResponse(reply: FastifyReply, error: unknown): boolean;
}

export function createRawInboundIngressHandler(deps: RawInboundIngressDeps) {
  return async (request: FastifyRequest, reply: FastifyReply, path: string): Promise<void> => {
    const locale = resolveLocale(request.headers["accept-language"]);
    const queue = deps.getQueue();
    if (!queue) {
      reply.status(503).send({
        error: "Service unavailable",
        message: translateLocale(locale, "common.serviceUnavailable"),
      });
      return;
    }

    const envelope = createInboundEnvelope({
      method: "POST",
      path,
      headers: normalizeHeaders(request.headers),
      body: request.body as string,
      remoteIp: request.ip,
    });

    if (deps.verifier) {
      const outcome = await deps.verifier.verify(envelope);
      switch (outcome.kind) {
        case "busy":
          reply
            .header("Retry-After", String(VERIFY_BUSY_RETRY_AFTER_SECONDS))
            .status(503)
            .send({ error: "Service unavailable", code: "VERIFY_BUSY" });
          return;
        case "unavailable":
          logger.warn("Inbound delivery deferred: sender key temporarily unavailable", {
            path,
            error: outcome.error,
          });
          reply
            .header("Retry-After", String(KEY_UNAVAILABLE_RETRY_AFTER_SECONDS))
            .status(503)
            .send({ error: "Service unavailable", code: "KEY_FETCH_UNAVAILABLE", reason: outcome.error });
          return;
        case "invalid":
          logger.info("Inbound delivery refused: HTTP signature not verified", {
            path,
            error: outcome.error,
          });
          reply.status(401).send({ error: "Invalid HTTP signature", reason: outcome.error });
          return;
        case "verified":
          envelope.verification = {
            source: "sidecar-native",
            actorUri: outcome.actorUri,
            verifiedAt: Date.now(),
          };
          break;
      }
    }

    try {
      await queue.enqueueInbound(envelope);
    } catch (error) {
      if (deps.sendQueueCapacityResponse(reply, error)) return;
      throw error;
    }
    reply.status(202).send({ accepted: true, envelopeId: envelope.envelopeId });
  };
}
