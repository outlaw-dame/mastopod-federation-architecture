/**
 * Readiness of the Pod repository service, the only place hosted ATProto repositories live.
 *
 * The sidecar keeps no repository state of its own: commits, records and CAR exports come from the account's
 * repository shard (PodRepoClient). This gate fails closed: until every shard in ATPROTO_REPO_SHARDS is configured,
 * reachable and accepts our token, repository reads and writes answer a stable 503 instead of anything else, and no
 * write starts: no blob is linked and nothing is committed. A projection may already have written the record's
 * pending alias; the next write to that record reuses it (a create, as the repository holds no record), and a delete
 * of it just clears the alias.
 *
 * A healthy answer is cached briefly, a failure for less, so a shard that comes back is used again quickly and a
 * shard that goes away is noticed by the next probe (the client also fails closed on every call by itself).
 */

import type { PodRepoClient, PodRepoReadiness } from './PodRepoClient.js';

export class AtprotoRepositoryNotReadyError extends Error {
  public readonly code = "ATPROTO_PDS_REPOSITORY_NOT_READY";
  public readonly statusCode = 503;
  public readonly retryable = true;

  public constructor() {
    super("Signed AT Protocol repository storage is not available");
    this.name = "AtprotoRepositoryNotReadyError";
    Object.setPrototypeOf(this, AtprotoRepositoryNotReadyError.prototype);
  }
}

export interface AtprotoRepositoryReadinessOptions {
  /** How long a ready answer is trusted (ms). Default 30 s. */
  readyTtlMs?: number;
  /** How long a not-ready answer is kept before probing again (ms). Default 5 s. */
  notReadyTtlMs?: number;
  now?: () => number;
}

export class AtprotoRepositoryReadiness {
  private cached: { result: PodRepoReadiness; at: number } | null = null;
  private inFlight: Promise<PodRepoReadiness> | null = null;
  private readonly readyTtlMs: number;
  private readonly notReadyTtlMs: number;
  private readonly now: () => number;

  public constructor(
    private readonly podRepo: Pick<PodRepoClient, "checkReady">,
    options: AtprotoRepositoryReadinessOptions = {},
  ) {
    this.readyTtlMs = options.readyTtlMs ?? 30_000;
    this.notReadyTtlMs = options.notReadyTtlMs ?? 5_000;
    this.now = options.now ?? Date.now;
  }

  /** The current readiness (probing the shards when the cached answer is stale). Never throws. */
  public async check(): Promise<PodRepoReadiness> {
    const cached = this.cached;
    if (cached) {
      const ttl = cached.result.ready ? this.readyTtlMs : this.notReadyTtlMs;
      if (this.now() - cached.at < ttl) return cached.result;
    }
    if (!this.inFlight) {
      this.inFlight = this.podRepo
        .checkReady()
        .catch((): PodRepoReadiness => ({ ready: false, reason: "readiness probe failed", shards: [] }))
        .then((result) => {
          this.cached = { result, at: this.now() };
          return result;
        })
        .finally(() => {
          this.inFlight = null;
        });
    }
    return this.inFlight;
  }

  /** Throws AtprotoRepositoryNotReadyError unless the repository service is ready. */
  public async assertReady(): Promise<void> {
    const result = await this.check();
    if (!result.ready) throw new AtprotoRepositoryNotReadyError();
  }
}
