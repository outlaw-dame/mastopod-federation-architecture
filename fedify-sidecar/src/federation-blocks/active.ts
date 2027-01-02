/**
 * The block set this process enforces, read synchronously at every federation edge.
 *
 * FederationBlockService installs a new set whenever the shared snapshot changes. Until one is installed
 * (or with FEDERATION_BLOCKLISTS=off) every lookup answers "not blocked". While the first refresh's report
 * window runs, matches are counted as "would block" but not enforced.
 */
import { federationBlockDecisions } from "../metrics/index.js";
import { FederationBlockSet, type BlockMatch } from "./FederationBlockSet.js";

export type BlockCheckPoint =
  | "ingress"
  | "domain-check"
  | "public-stream"
  | "discovery"
  | "media";

interface ActiveState {
  set: FederationBlockSet;
  isEnforcing: () => boolean;
  /** Blocks an admin made by hand apply at once (mode enforce), with no report window and no list needed. */
  isManualEnforcing?: () => boolean;
  onMatch?: (match: BlockMatch, point: BlockCheckPoint, enforced: boolean) => void;
  onPeer?: (domain: string) => void;
}

let state: ActiveState = { set: FederationBlockSet.empty(), isEnforcing: () => false };

export function installFederationBlockSet(next: ActiveState): void {
  state = next;
}

export function resetFederationBlockSet(): void {
  state = { set: FederationBlockSet.empty(), isEnforcing: () => false };
}

export function activeFederationBlockSet(): FederationBlockSet {
  return state.set;
}

export function isFederationBlockEnforcing(): boolean {
  return state.isEnforcing();
}

/** Whether a compiled entry is in force now: every entry while enforcing, manual ones as soon as mode is enforce. */
export function isEnforcedEntry(entry: { sources: string[] }): boolean {
  return state.isEnforcing() || (entry.sources.includes("manual") && state.isManualEnforcing?.() === true);
}

/**
 * The block that applies to this host at this point, or null. A match is reported (metric, hit count)
 * whether or not it is enforced; null comes back while not enforcing.
 */
export function federationBlockFor(hostOrUrl: string | null | undefined, point: BlockCheckPoint): BlockMatch | null {
  if (!hostOrUrl) return null;
  const match = state.set.match(hostOrUrl);
  if (!match) {
    const watched = state.set.matchWatched(hostOrUrl);
    if (watched) report(watched, point, false);
    return null;
  }
  const enforcing = state.isEnforcing();
  // Before list enforcement starts, a manual block still applies by itself.
  const applied = enforcing
    ? match
    : state.isManualEnforcing?.() === true
      ? state.set.match(hostOrUrl, { manualOnly: true })
      : null;
  const enforced = applied !== null && applied.severity === match.severity;
  report(match, point, enforced);
  return applied;
}

function report(match: BlockMatch, point: BlockCheckPoint, enforced: boolean): void {
  federationBlockDecisions.inc({ severity: match.severity, point, enforced: enforced ? "true" : "false" });
  try {
    state.onMatch?.(match, point, enforced);
  } catch {
    // Reporting never decides the outcome.
  }
}

/** Nothing is accepted from, sent to or fetched from a suspended server. */
export function isFederationSuspended(hostOrUrl: string | null | undefined, point: BlockCheckPoint = "domain-check"): boolean {
  return federationBlockFor(hostOrUrl, point)?.severity === "suspend";
}

/** Limited servers stay out of public feeds, search and relays; their posts still reach their followers. */
export function isFederationLimited(hostOrUrl: string | null | undefined, point: BlockCheckPoint = "public-stream"): boolean {
  return federationBlockFor(hostOrUrl, point)?.severity === "silence";
}

/** Discovery and suggestions show neither suspended nor limited servers. */
export function isExcludedFromDiscovery(hostOrUrl: string | null | undefined): boolean {
  return federationBlockFor(hostOrUrl, "discovery") !== null;
}

/** Media is not fetched from suspended servers or from servers listed with reject_media. */
export function rejectsFederationMedia(hostOrUrl: string | null | undefined): boolean {
  const match = federationBlockFor(hostOrUrl, "media");
  return match !== null && (match.severity === "suspend" || match.rejectMedia);
}

/** A server we deliver to (someone there follows us, or we follow someone there). */
export function notePeerDomain(domain: string | null | undefined): void {
  if (!domain) return;
  try {
    state.onPeer?.(domain);
  } catch {
    // Best effort.
  }
}
