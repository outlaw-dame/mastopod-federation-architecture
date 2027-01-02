/**
 * Loads the remote actor / key documents needed to verify an inbound HTTP
 * Signature.
 *
 * - Every network read goes through the shared SSRF-guarded egress policy
 *   with a hard size cap (fetchRemoteActivityPubDocument).
 * - Documents are cached (Redis, shared by the ingress and the inbound
 *   worker), so a burst of deliveries from one actor costs one fetch.
 * - The GET is signed through the Pod's internal signing API when a signer is
 *   configured. Servers in "authorized fetch" / secure mode (Mastodon secure
 *   mode, GoToSocial, Bonfire) refuse unsigned reads of actor documents, so an
 *   unsigned key fetch made every delivery from them fail. The signer is the
 *   local recipient actor when the delivery names one, otherwise the sidecar's
 *   instance (relay) actor. With no signer, or when signing fails, the read
 *   goes out unsigned exactly as before; a signed read the remote answers with
 *   401/403 is retried once unsigned, so signing never makes a fetch that used
 *   to work fail.
 */

import {
  fetchRemoteActivityPubDocument,
  type RemoteDocumentFetchFailure,
  type RemoteDocumentSignedHeaders,
} from "../federation/fep8fcf/RemoteKeyDocumentFetcher.js";
import { logger } from "../utils/logger.js";
import { TemporaryKeyFetchError, type LegacyDocumentFetcher } from "./legacy-http-signature-verifier.js";

/** Signs a GET of `url` as `actorUri` (the Pod's internal signing API). */
export type KeyFetchSigner = (
  actorUri: string,
  url: string,
) => Promise<RemoteDocumentSignedHeaders | null>;

export interface InboundKeyDocumentCache {
  get(url: string): Promise<unknown>;
  set(url: string, document: Record<string, unknown>, ttlSeconds: number): Promise<void>;
}

export interface InboundKeyDocumentLoaderOptions {
  cache: InboundKeyDocumentCache;
  userAgent: string;
  timeoutMs: number;
  maxResponseBytes: number;
  cacheTtlMs?: number;
  signer?: KeyFetchSigner;
  /** Sidecar actor that signs when no local recipient is known (instance/relay actor). */
  instanceActorUri?: string;
  /** Upper bound for one signing call. Defaults to 3 s. */
  signTimeoutMs?: number;
  /** Upper bound for one whole document fetch (signing, redirects, body). Unset: per-wait timeouts only. */
  totalTimeoutMs?: number;
}

export interface KeyDocumentFetchOptions {
  bypassCache?: boolean;
  /** Local actor to sign the read as (the delivery's recipient). */
  signAs?: string | null;
}

export type KeyDocumentFetchOutcome =
  | { ok: true; document: Record<string, unknown> }
  | {
      ok: false;
      /**
       * True when the failure is worth retrying later: the remote was
       * unreachable, timed out, answered 429/5xx, or refused a read we could
       * not sign because our own signer was unavailable.
       */
      temporary: boolean;
      reason: string;
    };

const DEFAULT_SIGN_TIMEOUT_MS = 3_000;

export class InboundKeyDocumentLoader {
  private readonly options: InboundKeyDocumentLoaderOptions;

  constructor(options: InboundKeyDocumentLoaderOptions) {
    this.options = options;
  }

  private readonly inFlight = new Map<string, Promise<KeyDocumentFetchOutcome>>();

  /** Document, or null on any failure (see fetchDetailed for why). */
  async fetch(url: string, options: KeyDocumentFetchOptions = {}): Promise<Record<string, unknown> | null> {
    const outcome = await this.fetchDetailed(url, options);
    return outcome.ok ? outcome.document : null;
  }

  /**
   * A fetcher for the signature verifiers: null for a missing or refused
   * document, TemporaryKeyFetchError when the remote is unreachable right
   * now, so the caller can ask the sender to retry instead of refusing it.
   */
  verificationFetcher(signAs: string | null): LegacyDocumentFetcher {
    return async (url, { bypassCache }) => {
      const outcome = await this.fetchDetailed(url, { bypassCache, signAs });
      if (outcome.ok) return outcome.document;
      if (outcome.temporary) throw new TemporaryKeyFetchError(`Key document temporarily unavailable (${outcome.reason})`);
      return null;
    };
  }

  /**
   * Concurrent requests for the same document share one network read (a
   * burst of deliveries from one actor before its document is cached).
   */
  async fetchDetailed(url: string, options: KeyDocumentFetchOptions = {}): Promise<KeyDocumentFetchOutcome> {
    const key = `${options.bypassCache ? "fresh" : "any"} ${url}`;
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const started = this.fetchUncoalesced(url, options).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, started);
    return started;
  }

  private async fetchUncoalesced(url: string, options: KeyDocumentFetchOptions): Promise<KeyDocumentFetchOutcome> {
    const fetchUrl = url.includes("#") ? (url.split("#")[0] ?? "") : url;
    if (!fetchUrl) return { ok: false, temporary: false, reason: "invalid-url" };

    if (!options.bypassCache) {
      try {
        const cached = await this.options.cache.get(fetchUrl);
        if (cached && typeof cached === "object" && !Array.isArray(cached)) {
          return { ok: true, document: cached as Record<string, unknown> };
        }
      } catch (err) {
        logger.warn("Key document cache read failed", {
          fetchUrl,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const signers = this.signerChain(options.signAs ?? null);
    let signingFailed = false;
    const sign = signers.length > 0
      ? async (target: string) => {
          const headers = await this.signWithChain(signers, target);
          if (!headers) signingFailed = true;
          return headers;
        }
      : undefined;

    let failure: RemoteDocumentFetchFailure | null = null;
    const attempt = (withSigner: boolean) => {
      failure = null;
      return fetchRemoteActivityPubDocument(fetchUrl, {
        userAgent: this.options.userAgent,
        timeoutMs: this.options.timeoutMs,
        maxResponseBytes: this.options.maxResponseBytes,
        ...(this.options.totalTimeoutMs ? { totalTimeoutMs: this.options.totalTimeoutMs } : {}),
        ...(withSigner && sign ? { sign } : {}),
        onFailure: (reported) => {
          failure = reported;
        },
      });
    };

    let fetched: Awaited<ReturnType<typeof fetchRemoteActivityPubDocument>>;
    try {
      fetched = await attempt(true);
      const first = failure as RemoteDocumentFetchFailure | null;
      if (!fetched && first?.signed && (first.status === 401 || first.status === 403)) {
        // The remote would not accept our signature (it may not reach our
        // actor document yet, or rejects any signature it cannot check);
        // an unsigned read is what always worked for non-secure servers.
        fetched = await attempt(false);
      }
    } catch (err) {
      logger.warn("Error fetching verification document", {
        fetchUrl,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, temporary: true, reason: "fetch-error" };
    }

    if (!fetched) {
      const reported = failure as RemoteDocumentFetchFailure | null;
      const status = reported?.status;
      // A secure-mode server refusing a read we could not sign is our outage,
      // not a bad signature on the delivery.
      const refusedUnsigned = signingFailed && (status === 401 || status === 403);
      const temporary = reported?.kind === "unavailable" || refusedUnsigned;
      logger.warn("Failed to fetch verification document", {
        fetchUrl,
        kind: reported?.kind ?? "unknown",
        ...(status !== undefined ? { status } : {}),
        signed: reported?.signed ?? false,
        temporary,
      });
      return {
        ok: false,
        temporary,
        reason: refusedUnsigned
          ? "signer-unavailable"
          : `${reported?.kind ?? "unknown"}${status !== undefined ? `-${status}` : ""}`,
      };
    }

    try {
      await this.options.cache.set(
        fetchUrl,
        fetched.document,
        Math.ceil((this.options.cacheTtlMs ?? 3_600_000) / 1000),
      );
    } catch (err) {
      logger.warn("Key document cache write failed", {
        fetchUrl,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return { ok: true, document: fetched.document };
  }

  private signerChain(signAs: string | null): string[] {
    if (!this.options.signer) return [];
    const chain: string[] = [];
    if (signAs) chain.push(signAs);
    const instance = this.options.instanceActorUri;
    if (instance && instance !== signAs) chain.push(instance);
    return chain;
  }

  private async signWithChain(actors: string[], url: string): Promise<RemoteDocumentSignedHeaders | null> {
    const signer = this.options.signer;
    if (!signer) return null;
    const timeoutMs = this.options.signTimeoutMs ?? DEFAULT_SIGN_TIMEOUT_MS;
    for (const actorUri of actors) {
      const headers = await withTimeout(signer(actorUri, url), timeoutMs).catch(() => null);
      if (headers && headers.date && headers.signature) return headers;
    }
    return null;
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(1, timeoutMs));
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
