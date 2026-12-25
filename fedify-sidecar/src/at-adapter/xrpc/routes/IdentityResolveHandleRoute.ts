/**
 * V6.5 Phase 4: com.atproto.identity.resolveHandle
 *
 * Resolves an ATProto handle to its canonical DID. Accounts here are answered from this server; any other handle is
 * looked up where its owner publishes it (DNS, then /.well-known/atproto-did). The Bluesky app asks the account's own
 * server for this whenever a profile is opened by its handle, so refusing other handles showed "Handle not found".
 *
 * Answers from outside are kept a few minutes, and only so many lookups run at once: anyone can call this route.
 *
 * Security:
 *   - Handle is validated against the ATProto handle grammar before any
 *     lookup is attempted.
 *   - The response body contains only the DID — no internal binding data
 *     is ever forwarded.
 *
 * Ref: https://atproto.com/lexicon/com-atproto-identity#comatprotoidentityresolvehandle
 */

import { HandleResolutionReader, isValidDid, isValidHandle } from '../../identity/HandleResolutionReader.js';
import { XrpcError, XrpcErrors } from '../middleware/XrpcErrorMapper.js';

/** Looks a handle up where its owner publishes it; null when there is none. */
export type OutsideHandleLookup = (handle: string) => Promise<string | null>;

const FOUND_TTL_MS = 5 * 60_000;
const MISSING_TTL_MS = 60_000;
const CACHE_MAX = 5000;
const MAX_LOOKUPS = 50;

export class IdentityResolveHandleRoute {
  private readonly outside = new Map<string, { did: string | null; until: number }>();
  private readonly running = new Map<string, Promise<string | null>>();

  constructor(
    private readonly handleResolver: HandleResolutionReader,
    private readonly lookUpOutside?: OutsideHandleLookup,
    private readonly now: () => number = Date.now,
  ) {}

  async handle(handle: string | undefined): Promise<{ headers: Record<string, string>; body: any }> {
    // 1. Validate.
    if (!handle?.trim()) {
      throw XrpcErrors.invalidRequest('handle parameter is required');
    }
    const trimmed = handle.trim().toLowerCase();
    if (!isValidHandle(trimmed)) {
      throw XrpcErrors.invalidHandle(trimmed);
    }

    // 2. Resolve.
    const did = (await this.handleResolver.resolveHandle(trimmed)) ?? (await this.resolveOutside(trimmed));
    if (!did) {
      throw XrpcErrors.handleNotFound(trimmed);
    }

    return {
      headers: {},
      body: { did }
    };
  }

  private async resolveOutside(handle: string): Promise<string | null> {
    if (!this.lookUpOutside) return null;
    const kept = this.outside.get(handle);
    if (kept && kept.until > this.now()) return kept.did;
    const already = this.running.get(handle);
    if (already) return already;
    if (this.running.size >= MAX_LOOKUPS) throw new XrpcError(503, 'ServiceUnavailable', 'Too many handle lookups; try again');
    const lookup = this.lookUpOutside(handle)
      .then((did) => (did && isValidDid(did) ? did : null))
      .catch(() => null)
      .then((did) => {
        this.outside.delete(handle);
        if (this.outside.size >= CACHE_MAX) this.outside.delete(this.outside.keys().next().value as string);
        this.outside.set(handle, { did, until: this.now() + (did ? FOUND_TTL_MS : MISSING_TTL_MS) });
        return did;
      })
      .finally(() => this.running.delete(handle));
    this.running.set(handle, lookup);
    return lookup;
  }
}
