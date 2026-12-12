/**
 * Pulls the original of a bridged copy from its own server when the copy
 * arrived first, so the original's content and counts replace the copy's
 * stand-in ("origin is truth").
 *
 * - A Bluesky original is read from the author's PDS, which the DID document
 *   names, and indexed as that author's post.
 * - A fediverse original is read from its own server and indexed as a post
 *   read from its origin, which the ActivityPub projector checks against the
 *   id and author it was asked for.
 *
 * Pulls run a few at a time, each original once; the queue is bounded, and a
 * pull that fails leaves the stand-in in place (it is labelled as bridged).
 */

import type { BridgedCopyClaim } from './BridgedCopy.js';

export interface BridgedOriginPullDeps {
  /** HTTPS base URL of the DID's PDS, or null. */
  resolvePds(did: string): Promise<string | null>;
  /** GET JSON from a public URL; null on any failure. */
  getJson(url: string): Promise<Record<string, unknown> | null>;
  /** GET an ActivityPub object from its own server; null on any failure. */
  fetchActivityPubObject(url: string): Promise<Record<string, unknown> | null>;
  projectAtPost(input: { did: string; uri: string; rkey: string; cid?: string; record: Record<string, unknown> }): Promise<void>;
  projectApOriginRead(input: { object: Record<string, unknown>; objectId: string; authorUri: string }): Promise<void>;
  maxConcurrent?: number;
  maxQueued?: number;
  onError?: (error: unknown, claim: BridgedCopyClaim) => void;
}

export class BridgedOriginPuller {
  private readonly queue: Array<{ claim: BridgedCopyClaim; docId: string }> = [];
  private readonly pending = new Set<string>();
  private running = 0;
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;

  constructor(private readonly deps: BridgedOriginPullDeps) {
    this.maxConcurrent = deps.maxConcurrent ?? 4;
    this.maxQueued = deps.maxQueued ?? 1000;
  }

  /** Queue a pull; returns false when it was already queued or the queue is full. */
  request(claim: BridgedCopyClaim, docId: string): boolean {
    if (this.pending.has(docId) || this.queue.length >= this.maxQueued) return false;
    this.pending.add(docId);
    this.queue.push({ claim, docId });
    this.drain();
    return true;
  }

  /** Resolves when nothing is queued or running (for tests and shutdown). */
  async idle(): Promise<void> {
    while (this.running > 0 || this.queue.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  private drain(): void {
    while (this.running < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.running += 1;
      void this.pull(next.claim, next.docId)
        .catch((error) => this.deps.onError?.(error, next.claim))
        .finally(() => {
          this.running -= 1;
          this.pending.delete(next.docId);
          this.drain();
        });
    }
  }

  private async pull(claim: BridgedCopyClaim, docId: string): Promise<void> {
    if (claim.original.protocol === 'at') {
      const { did, uri } = claim.original;
      const rkey = uri.slice(uri.lastIndexOf('/') + 1);
      const pds = await this.deps.resolvePds(did);
      if (!pds) return;
      const url = new URL('/xrpc/com.atproto.repo.getRecord', pds);
      url.searchParams.set('repo', did);
      url.searchParams.set('collection', 'app.bsky.feed.post');
      url.searchParams.set('rkey', rkey);
      const answer = await this.deps.getJson(url.toString());
      if (!answer || answer['uri'] !== uri) return;
      const record = answer['value'];
      if (!record || typeof record !== 'object' || Array.isArray(record)) return;
      if ((record as Record<string, unknown>)['$type'] !== 'app.bsky.feed.post') return;
      const cid = typeof answer['cid'] === 'string' ? answer['cid'] : undefined;
      await this.deps.projectAtPost({ did, uri, rkey, ...(cid ? { cid } : {}), record: record as Record<string, unknown> });
      return;
    }

    // A fediverse original, located by its ActivityPub id (docId is ap:<id>).
    if (!docId.startsWith('ap:')) return;
    const objectId = docId.slice(3);
    const object = await this.deps.fetchActivityPubObject(objectId);
    if (!object || object['id'] !== objectId) return;
    const attributedTo = idOf(object['attributedTo']);
    if (!attributedTo) return;
    await this.deps.projectApOriginRead({ object, objectId, authorUri: attributedTo });
  }
}

function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return idOf(value[0]);
  if (value && typeof value === 'object' && typeof (value as Record<string, unknown>)['id'] === 'string') {
    return (value as Record<string, unknown>)['id'] as string;
  }
  return null;
}
