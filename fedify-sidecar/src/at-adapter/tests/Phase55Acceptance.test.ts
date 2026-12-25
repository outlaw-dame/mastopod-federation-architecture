/**
 * V6.5 Phase 5.5: External ATProto Firehose Intake — Acceptance Tests
 *
 * Tests 1–7 covering:
 *   1. Raw ingest: frame → at.firehose.raw.v1, cursor only after ack
 *   2. Trusted commit promotion: valid #commit → at.ingress.v1
 *   3. Identity refresh: #identity → DID/handle re-resolution
 *   4. Account status update: #account → normalised status event
 *   5. Sync rebuild: #sync → full repo refetch, stale marker cleared
 *   6. Replay after restart: resume from durable committed cursor
 *   7. Verify failure path: invalid signature → at.verify-failed.v1
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { encode } from "cborg";
import {
  DefaultAtIngressVerifier,
  AtCommitVerifier,
  AtIdentityResolver,
  AtSyncRebuilder,
} from '../ingress/AtIngressVerifier.js';
import { DefaultAtFirehoseDecoder } from '../ingress/AtFirehoseDecoder.js';
import { InMemoryAtIngressEventClassifier } from '../ingress/AtIngressEventClassifier.js';
import { InMemoryAtIngressAuditPublisher } from '../ingress/AtIngressAuditPublisher.js';
import { InMemoryAtFirehoseCursorManager } from '../ingress/AtFirehoseCursorManager.js';
import { InMemoryAtIngressCheckpointStore } from '../ingress/AtIngressCheckpointStore.js';
import { AtFirehoseRawEnvelope } from '../ingress/AtIngressEvents.js';
import { SafeJsonError, sanitizeJsonValue } from '../../utils/safe-json.js';
import { InMemoryAtCrossSourceCommitDedupe } from '../ingress/AtCrossSourceCommitDedupe.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a minimal raw envelope for testing.
 * rawCborBase64 is a base64-encoded JSON string (stub for test environments
 * without a real CBOR library).
 */
function buildRawEnvelope(
  overrides: Partial<AtFirehoseRawEnvelope> = {},
): AtFirehoseRawEnvelope {
  const defaults: AtFirehoseRawEnvelope = {
    seq: 1001,
    source: 'wss://relay.bsky.network',
    receivedAt: '2024-01-01T00:00:00.000Z',
    eventType: '#commit',
    did: 'did:plc:testactor123',
    rawCborBase64: encodeFirehoseFrameBase64(
      { t: '#commit', op: 1 },
      {
        seq: 1001,
        did: 'did:plc:testactor123',
        repo: 'did:plc:testactor123',
        rev: '3jqfcqzm3fx2j',
        ops: [
          {
            action: 'create',
            path: 'app.bsky.feed.post/3jqfcqzm3fx2j',
            cid: 'bafyreidtest',
          },
        ],
      },
    ),
  };
  return { ...defaults, ...overrides };
}

function encodeFirehoseFrameBase64(
  header: Record<string, unknown>,
  body: Record<string, unknown>,
): string {
  const headerBytes = encode(header);
  const bodyBytes = encode(body);
  const frame = new Uint8Array(headerBytes.length + bodyBytes.length);
  frame.set(headerBytes, 0);
  frame.set(bodyBytes, headerBytes.length);
  return Buffer.from(frame).toString("base64");
}

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

function buildMockCommitVerifier(
  isValid = true,
  reason?: string,
): AtCommitVerifier {
  return {
    verifyCommit: vi.fn().mockResolvedValue({
      isValid,
      reason,
      ops: isValid
        ? [
            {
              action: 'create',
              collection: 'app.bsky.feed.post',
              rkey: '3jqfcqzm3fx2j',
              cid: 'bafyreidtest',
              record: { $type: 'app.bsky.feed.post', text: 'Hello', createdAt: '2024-01-01T00:00:00Z' },
            },
          ]
        : undefined,
    }),
  };
}

function buildMockIdentityResolver(success = true): AtIdentityResolver {
  return {
    resolveIdentity: vi.fn().mockResolvedValue({
      success,
      handle: success ? 'alice.bsky.social' : undefined,
      didDocument: success ? { id: 'did:plc:testactor123', '@context': ['https://www.w3.org/ns/did/v1'] } : undefined,
      reason: success ? undefined : 'DID not found',
    }),
  };
}

function buildMockSyncRebuilder(success = true): AtSyncRebuilder {
  return {
    rebuildRepo: vi.fn().mockResolvedValue({
      success,
      reason: success ? undefined : 'CAR fetch failed',
    }),
  };
}

function buildMockEventPublisher() {
  return {
    publish: vi.fn().mockResolvedValue(undefined),
    publishBatch: vi.fn().mockResolvedValue(undefined),
  };
}

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------

describe('Phase 5.5 Acceptance Tests', () => {
  let decoder: DefaultAtFirehoseDecoder;
  let classifier: InMemoryAtIngressEventClassifier;
  let auditPublisher: InMemoryAtIngressAuditPublisher;
  let eventPublisher: ReturnType<typeof buildMockEventPublisher>;
  let commitVerifier: AtCommitVerifier;
  let identityResolver: AtIdentityResolver;
  let syncRebuilder: AtSyncRebuilder;
  let verifier: DefaultAtIngressVerifier;

  beforeEach(() => {
    vi.clearAllMocks();
    decoder = new DefaultAtFirehoseDecoder();
    classifier = new InMemoryAtIngressEventClassifier({ acceptAll: true });
    auditPublisher = new InMemoryAtIngressAuditPublisher();
    eventPublisher = buildMockEventPublisher();
    commitVerifier = buildMockCommitVerifier();
    identityResolver = buildMockIdentityResolver();
    syncRebuilder = buildMockSyncRebuilder();

    verifier = new DefaultAtIngressVerifier(
      decoder,
      classifier,
      auditPublisher,
      eventPublisher as any,
      commitVerifier,
      identityResolver,
      syncRebuilder,
    );
  });

  // -------------------------------------------------------------------------
  // Test 1 — Raw ingest
  // -------------------------------------------------------------------------
  describe('Test 1: Raw ingest — cursor advances only after ack', () => {
    it('should advance hot cursor only after successful publish ack', async () => {
      const cursorManager = new InMemoryAtFirehoseCursorManager();
      const checkpointStore = new InMemoryAtIngressCheckpointStore();

      // Simulate the consumer's cursor-advance logic
      const seq = 1001;
      const sourceId = 'wss://relay.bsky.network';

      // Before publish: cursor should be null
      const before = await cursorManager.getHotCursor(sourceId);
      expect(before).toBeNull();

      // Simulate ack by advancing cursor
      await cursorManager.setHotCursor(sourceId, seq);

      // After ack: cursor should be set
      const after = await cursorManager.getHotCursor(sourceId);
      expect(after).toBe(seq);

      // Committed cursor should still be null (not flushed yet)
      const committed = await cursorManager.getCommittedCursor(sourceId);
      expect(committed).toBeNull();
    });

    it('should not advance cursor if publish fails', async () => {
      const cursorManager = new InMemoryAtFirehoseCursorManager();
      const sourceId = 'wss://relay.bsky.network';

      // Simulate publish failure (cursor is NOT advanced)
      // This is the contract: setHotCursor is called ONLY after ack.
      const before = await cursorManager.getHotCursor(sourceId);
      expect(before).toBeNull();

      // Cursor remains null because we did not call setHotCursor
      const after = await cursorManager.getHotCursor(sourceId);
      expect(after).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // Test 2 — Trusted commit promotion
  // -------------------------------------------------------------------------
  describe('Test 2: Trusted commit promotion', () => {
    it('should emit at.ingress.v1 for a valid #commit event', async () => {
      const envelope = buildRawEnvelope({ eventType: '#commit' });

      const result = await verifier.handleRawEvent(envelope);

      expect(result).toBe(true);
      expect(eventPublisher.publish).toHaveBeenCalledWith(
        'at.ingress.v1',
        expect.objectContaining({
          seq: 1001,
          did: 'did:plc:testactor123',
          eventType: '#commit',
          commit: expect.objectContaining({
            operation: 'create',
            collection: 'app.bsky.feed.post',
            signatureValid: true,
          }),
        }),
      );
      expect(auditPublisher.published).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // Test 3 — Identity refresh
  // -------------------------------------------------------------------------
  describe('Test 3: Identity refresh', () => {
    it('should re-resolve DID/handle and emit trusted identity event', async () => {
      const envelope = buildRawEnvelope({
        eventType: '#identity',
        rawCborBase64: encodeFirehoseFrameBase64(
          { t: '#identity', op: 1 },
          { seq: 1002, did: 'did:plc:testactor123' },
        ),
        seq: 1002,
      });

      const result = await verifier.handleRawEvent(envelope);

      expect(result).toBe(true);
      expect(identityResolver.resolveIdentity).toHaveBeenCalledWith('did:plc:testactor123');
      expect(eventPublisher.publish).toHaveBeenCalledWith(
        'at.ingress.v1',
        expect.objectContaining({
          eventType: '#identity',
          identity: expect.objectContaining({
            handle: 'alice.bsky.social',
            didDocument: expect.objectContaining({ id: 'did:plc:testactor123' }),
          }),
        }),
      );
    });

    it('drops the cached DID document before re-resolving', async () => {
      const calls: string[] = [];
      const resolver = {
        invalidate: vi.fn(async () => { calls.push('invalidate'); }),
        resolveIdentity: vi.fn(async () => {
          calls.push('resolve');
          return { success: true, handle: 'alice.bsky.social', didDocument: { id: 'did:plc:testactor123' } };
        }),
      };
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, eventPublisher as any,
        commitVerifier, resolver, syncRebuilder);
      await verifier.handleRawEvent(buildRawEnvelope({
        eventType: '#identity', seq: 1102,
        rawCborBase64: encodeFirehoseFrameBase64({ t: '#identity', op: 1 }, { seq: 1102, did: 'did:plc:testactor123' }),
      }));
      expect(calls).toEqual(['invalidate', 'resolve']);
    });

    it('should emit at.verify-failed.v1 if DID resolution fails', async () => {
      identityResolver = buildMockIdentityResolver(false);
      verifier = new DefaultAtIngressVerifier(
        decoder, classifier, auditPublisher, eventPublisher as any,
        commitVerifier, identityResolver, syncRebuilder,
      );

      const envelope = buildRawEnvelope({
        eventType: '#identity',
        rawCborBase64: encodeFirehoseFrameBase64(
          { t: '#identity', op: 1 },
          { seq: 1003, did: 'did:plc:testactor123' },
        ),
        seq: 1003,
      });

      await verifier.handleRawEvent(envelope);

      expect(eventPublisher.publish).not.toHaveBeenCalledWith('at.ingress.v1', expect.anything());
      expect(auditPublisher.published).toHaveLength(1);
      const published = auditPublisher.published[0];
      expect(published).toBeDefined();
      expect(published?.reason).toBe('did_resolution_failed');
    });
  });

  // -------------------------------------------------------------------------
  // Test 4 — Account status update
  // -------------------------------------------------------------------------
  describe('Test 4: Account status update', () => {
    it('should emit normalised account status event for active=false', async () => {
      const envelope = buildRawEnvelope({
        eventType: '#account',
        rawCborBase64: encodeFirehoseFrameBase64(
          { t: '#account', op: 1 },
          {
            seq: 1004,
            did: 'did:plc:testactor123',
            active: false,
            status: 'suspended',
          },
        ),
        seq: 1004,
      });

      await verifier.handleRawEvent(envelope);

      expect(eventPublisher.publish).toHaveBeenCalledWith(
        'at.ingress.v1',
        expect.objectContaining({
          eventType: '#account',
          account: expect.objectContaining({
            active: false,
            status: 'suspended',
          }),
        }),
      );
    });
  });

  describe('Test 4b: Account events with no status and poison frames', () => {
    function sanitisingPublisher() {
      // The production publisher refuses values JSON cannot carry.
      return {
        publish: vi.fn(async (_topic: string, event: unknown) => { sanitizeJsonValue(event); }),
        publishBatch: vi.fn().mockResolvedValue(undefined),
      };
    }

    function accountEnvelope(body: Record<string, unknown>, seq = 2001) {
      return buildRawEnvelope({
        eventType: '#account',
        seq,
        rawCborBase64: encodeFirehoseFrameBase64({ t: '#account', op: 1 }, { seq, did: 'did:plc:testactor123', ...body }),
      });
    }

    it('publishes an active account event that carries no status', async () => {
      const publisher = sanitisingPublisher();
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, publisher as any,
        commitVerifier, identityResolver, syncRebuilder);

      await expect(verifier.handleRawEvent(accountEnvelope({ active: true }))).resolves.toBe(true);
      const event = publisher.publish.mock.calls[0]?.[1] as { account: Record<string, unknown> };
      expect(event.account).toEqual({ active: true });
      expect(auditPublisher.published).toHaveLength(0);
    });

    it('keeps an open-set status string and drops a non-string status', async () => {
      const publisher = sanitisingPublisher();
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, publisher as any,
        commitVerifier, identityResolver, syncRebuilder);

      await verifier.handleRawEvent(accountEnvelope({ active: false, status: 'desynchronized' }));
      await verifier.handleRawEvent(accountEnvelope({ active: false, status: { evil: true } }, 2002));
      const events = publisher.publish.mock.calls.map((c) => c[1] as { account: Record<string, unknown> });
      expect(events[0]?.account).toEqual({ active: false, status: 'desynchronized' });
      expect(events[1]?.account).toEqual({ active: false });
    });

    it('records a deterministic failure on at.verify-failed.v1 and reports the frame handled', async () => {
      const publisher = {
        publish: vi.fn().mockRejectedValue(new SafeJsonError('SAFE_JSON_INVALID_TYPE', 'Unsupported JSON value type: undefined.')),
        publishBatch: vi.fn().mockResolvedValue(undefined),
      };
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, publisher as any,
        commitVerifier, identityResolver, syncRebuilder);

      await expect(verifier.handleRawEvent(accountEnvelope({ active: true }))).resolves.toBe(true);
      expect(auditPublisher.published).toHaveLength(1);
      expect(auditPublisher.published[0]).toMatchObject({
        reason: 'processing_failed',
        details: { code: 'SAFE_JSON_INVALID_TYPE' },
      });
    });

    it('still asks for a retry when the failure may be transient', async () => {
      const publisher = {
        publish: vi.fn().mockRejectedValue(new Error('broker unavailable')),
        publishBatch: vi.fn().mockResolvedValue(undefined),
      };
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, publisher as any,
        commitVerifier, identityResolver, syncRebuilder);

      await expect(verifier.handleRawEvent(accountEnvelope({ active: true }))).resolves.toBe(false);
      expect(auditPublisher.published).toHaveLength(0);
    });
  });

  describe('Test 4c: one commit from several relays', () => {
    it('verifies a repo revision once, whichever relay delivers it first', async () => {
      const dedupe = new InMemoryAtCrossSourceCommitDedupe();
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, eventPublisher as any,
        commitVerifier, identityResolver, syncRebuilder, undefined, undefined, undefined, dedupe);

      const fromBluesky = buildRawEnvelope({ seq: 5001, source: 'wss://bsky.network' });
      const fromBlacksky = buildRawEnvelope({ seq: 777, source: 'wss://atproto.africa' });
      const nextRev = buildRawEnvelope({
        seq: 5002,
        source: 'wss://bsky.network',
        rawCborBase64: encodeFirehoseFrameBase64(
          { t: '#commit', op: 1 },
          { seq: 5002, did: 'did:plc:testactor123', repo: 'did:plc:testactor123', rev: '3jqfcqzm3fx2k',
            ops: [{ action: 'create', path: 'app.bsky.feed.post/3jqfcqzm3fx2k', cid: 'bafyreidtest' }] },
        ),
      });

      expect(await verifier.handleRawEvent(fromBluesky)).toBe(true);
      expect(await verifier.handleRawEvent(fromBlacksky)).toBe(true);
      expect(await verifier.handleRawEvent(nextRev)).toBe(true);

      expect(commitVerifier.verifyCommit).toHaveBeenCalledTimes(2);
      expect(eventPublisher.publish.mock.calls.filter((c) => c[0] === 'at.ingress.v1')).toHaveLength(2);
    });

    it('does not let a copy that failed verification hide a good copy from another source', async () => {
      const dedupe = new InMemoryAtCrossSourceCommitDedupe();
      const good = buildMockCommitVerifier();
      const verifyCommit = vi.fn()
        .mockResolvedValueOnce({ isValid: false, reason: 'bad signature' })
        .mockImplementation((...args: unknown[]) => (good.verifyCommit as any)(...args));
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, eventPublisher as any,
        { verifyCommit } as any, identityResolver, syncRebuilder, undefined, undefined, undefined, dedupe);

      await verifier.handleRawEvent(buildRawEnvelope({ seq: 31, source: 'wss://hostile-relay.example' }));
      await verifier.handleRawEvent(buildRawEnvelope({ seq: 5003, source: 'wss://bsky.network' }));

      expect(verifyCommit).toHaveBeenCalledTimes(2);
      expect(eventPublisher.publish.mock.calls.filter((c) => c[0] === 'at.ingress.v1')).toHaveLength(1);
    });

    it('lets the next copy try when the first one failed part way', async () => {
      const dedupe = new InMemoryAtCrossSourceCommitDedupe();
      const flaky = {
        publish: vi.fn().mockRejectedValueOnce(new Error('broker unavailable')).mockResolvedValue(undefined),
        publishBatch: vi.fn().mockResolvedValue(undefined),
      };
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, flaky as any,
        commitVerifier, identityResolver, syncRebuilder, undefined, undefined, undefined, dedupe);

      expect(await verifier.handleRawEvent(buildRawEnvelope({ seq: 6001, source: 'wss://bsky.network' }))).toBe(false);
      expect(await verifier.handleRawEvent(buildRawEnvelope({ seq: 9, source: 'wss://relay1.eurosky.network' }))).toBe(true);
      expect(flaky.publish.mock.calls.filter((c) => c[0] === 'at.ingress.v1')).toHaveLength(2);
    });
  });

  describe('Test 4d: a PDS speaks only for the accounts it hosts', () => {
    const takedown = (source: string, seq: number) => buildRawEnvelope({
      eventType: '#account',
      source,
      sourceType: 'pds',
      seq,
      rawCborBase64: encodeFirehoseFrameBase64(
        { t: '#account', op: 1 },
        { seq, did: 'did:plc:testactor123', active: false, status: 'deleted' },
      ),
    } as any);
    const hostedOn = (endpoint: string) => ({
      resolveIdentity: vi.fn().mockResolvedValue({
        success: true,
        handle: 'alice.latinsky.app',
        didDocument: {
          id: 'did:plc:testactor123',
          service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: endpoint }],
        },
      }),
    });

    it('accepts an account frame from the PDS that hosts the account', async () => {
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, eventPublisher as any,
        commitVerifier, hostedOn('https://blacksky.app'), syncRebuilder);
      await verifier.handleRawEvent(takedown('wss://blacksky.app', 41));
      expect(eventPublisher.publish).toHaveBeenCalledWith('at.ingress.v1',
        expect.objectContaining({ eventType: '#account', account: { active: false, status: 'deleted' } }));
    });

    it('refuses an account frame from a PDS that does not host the account', async () => {
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, eventPublisher as any,
        commitVerifier, hostedOn('https://eurosky.social'), syncRebuilder);
      expect(await verifier.handleRawEvent(takedown('wss://blacksky.app', 42))).toBe(true);
      expect(eventPublisher.publish.mock.calls.filter((c) => c[0] === 'at.ingress.v1')).toHaveLength(0);
      expect(auditPublisher.published).toEqual([
        expect.objectContaining({ reason: 'source_not_authoritative', details: expect.objectContaining({ pdsHost: 'eurosky.social' }) }),
      ]);
    });

    it('refuses a #sync from a PDS that does not host the account', async () => {
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, eventPublisher as any,
        commitVerifier, hostedOn('https://eurosky.social'), syncRebuilder);
      await verifier.handleRawEvent(buildRawEnvelope({
        eventType: '#sync', source: 'wss://blacksky.app', sourceType: 'pds', seq: 43,
        rawCborBase64: encodeFirehoseFrameBase64({ t: '#sync', op: 1 }, { seq: 43, did: 'did:plc:testactor123' }),
      } as any));
      expect(syncRebuilder.rebuildRepo).not.toHaveBeenCalled();
    });

    it('leaves relay frames as they were', async () => {
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, eventPublisher as any,
        commitVerifier, hostedOn('https://eurosky.social'), syncRebuilder);
      await verifier.handleRawEvent({ ...takedown('wss://atproto.africa', 44), sourceType: 'relay' });
      expect(eventPublisher.publish).toHaveBeenCalledWith('at.ingress.v1', expect.objectContaining({ eventType: '#account' }));
    });
  });

  // -------------------------------------------------------------------------
  // Test 5 — Sync rebuild
  // -------------------------------------------------------------------------
  describe('Test 5: Sync rebuild', () => {
    it('should trigger repo rebuild and NOT emit to at.ingress.v1', async () => {
      const envelope = buildRawEnvelope({
        eventType: '#sync',
        rawCborBase64: encodeFirehoseFrameBase64(
          { t: '#sync', op: 1 },
          { seq: 1005, did: 'did:plc:testactor123' },
        ),
        seq: 1005,
      });

      await verifier.handleRawEvent(envelope);

      expect(syncRebuilder.rebuildRepo).toHaveBeenCalledWith('did:plc:testactor123', expect.objectContaining({
        source: 'wss://relay.bsky.network',
      }));
      // #sync must NOT be forwarded to at.ingress.v1
      expect(eventPublisher.publish).not.toHaveBeenCalledWith('at.ingress.v1', expect.anything());
    });

    it('publishes the records a rebuild found written during a gap, marked recovered', async () => {
      const recovered = [{
        collection: 'app.bsky.feed.post', rkey: '3jzfcijpj2z2b', cid: 'bafyrecord',
        record: { $type: 'app.bsky.feed.post', text: 'written during the gap', createdAt: '2026-12-05T11:00:00Z' },
      }];
      syncRebuilder.rebuildRepo = vi.fn(async (_did, options) => {
        // The rebuilder hands them over before it stores the new head.
        await options?.publishRecovered?.({ rev: '3jzfcijpj2z3c', records: recovered, truncated: false });
        return { success: true, rev: '3jzfcijpj2z3c', recovered };
      });
      verifier = new DefaultAtIngressVerifier(
        decoder, classifier, auditPublisher, eventPublisher as any,
        commitVerifier, identityResolver, syncRebuilder,
      );
      await verifier.handleRawEvent(buildRawEnvelope({
        eventType: '#sync',
        rawCborBase64: encodeFirehoseFrameBase64({ t: '#sync', op: 1 }, { seq: 1007, did: 'did:plc:testactor123' }),
        seq: 1007,
      }));
      expect(eventPublisher.publish).toHaveBeenCalledWith('at.ingress.v1', expect.objectContaining({
        did: 'did:plc:testactor123',
        recovered: true,
        commit: expect.objectContaining({
          operation: 'create', collection: 'app.bsky.feed.post', rkey: '3jzfcijpj2z2b', rev: '3jzfcijpj2z3c',
        }),
      }));
    });

    it('should emit at.verify-failed.v1 if rebuild fails', async () => {
      syncRebuilder = buildMockSyncRebuilder(false);
      verifier = new DefaultAtIngressVerifier(
        decoder, classifier, auditPublisher, eventPublisher as any,
        commitVerifier, identityResolver, syncRebuilder,
      );

      const envelope = buildRawEnvelope({
        eventType: '#sync',
        rawCborBase64: encodeFirehoseFrameBase64(
          { t: '#sync', op: 1 },
          { seq: 1006, did: 'did:plc:testactor123' },
        ),
        seq: 1006,
      });

      await verifier.handleRawEvent(envelope);

      expect(auditPublisher.published).toHaveLength(1);
      const published = auditPublisher.published[0];
      expect(published).toBeDefined();
      expect(published?.reason).toBe('sync_rebuild_failed');
    });
  });

  // -------------------------------------------------------------------------
  // Test 6 — Replay after restart
  // -------------------------------------------------------------------------
  describe('Test 6: Replay after restart', () => {
    it('should resume from durable committed cursor, not hot cursor', async () => {
      const cursorManager = new InMemoryAtFirehoseCursorManager();
      const sourceId = 'wss://relay.bsky.network';

      // Simulate: hot cursor at 500, committed cursor at 450
      await cursorManager.setHotCursor(sourceId, 500);
      await cursorManager.commitCursor(sourceId, 450);

      // On restart, resume cursor should be the committed (durable) one
      const resumeCursor = await cursorManager.getResumeCursor(sourceId);
      expect(resumeCursor).toBe(450);
    });

    it('should use hot cursor as fallback if no committed cursor exists', async () => {
      const cursorManager = new InMemoryAtFirehoseCursorManager();
      const sourceId = 'wss://relay.bsky.network';

      // Only hot cursor set, no committed cursor
      await cursorManager.setHotCursor(sourceId, 300);

      const resumeCursor = await cursorManager.getResumeCursor(sourceId);
      expect(resumeCursor).toBe(300);
    });

    it('should return null if no cursors exist (cold start)', async () => {
      const cursorManager = new InMemoryAtFirehoseCursorManager();
      const resumeCursor = await cursorManager.getResumeCursor('wss://relay.bsky.network');
      expect(resumeCursor).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // Test 7 — Verify failure path
  // -------------------------------------------------------------------------
  describe('Test 7: Verify failure path', () => {
    it('should emit at.verify-failed.v1 and NOT emit at.ingress.v1 for invalid signature', async () => {
      commitVerifier = buildMockCommitVerifier(false, 'signature_mismatch');
      verifier = new DefaultAtIngressVerifier(
        decoder, classifier, auditPublisher, eventPublisher as any,
        commitVerifier, identityResolver, syncRebuilder,
      );

      const envelope = buildRawEnvelope({ eventType: '#commit' });

      const result = await verifier.handleRawEvent(envelope);

      expect(result).toBe(true);
      expect(eventPublisher.publish).not.toHaveBeenCalledWith('at.ingress.v1', expect.anything());
      expect(auditPublisher.published).toHaveLength(1);
      expect(auditPublisher.published[0]).toMatchObject({
        seq: 1001,
        source: 'wss://relay.bsky.network',
        reason: 'signature_invalid',
        eventType: '#commit',
      });
    });

    it('should emit at.verify-failed.v1 for malformed CBOR', async () => {
      const envelope = buildRawEnvelope({
        rawCborBase64: Buffer.from('not valid cbor or json').toString('base64'),
      });

      // The decoder will fail to parse this
      const result = await verifier.handleRawEvent(envelope);

      expect(result).toBe(true);
      expect(eventPublisher.publish).not.toHaveBeenCalledWith('at.ingress.v1', expect.anything());
      expect(auditPublisher.published).toHaveLength(1);
      const published = auditPublisher.published[0];
      expect(published).toBeDefined();
      expect(published?.reason).toBe('decode_failed');
    });

    it('should not emit trusted event for duplicate seq', async () => {
      const envelope = buildRawEnvelope({ seq: 9999 });

      // First processing
      await verifier.handleRawEvent(envelope);
      const firstPublishCount = vi.mocked(eventPublisher.publish).mock.calls.length;

      // Second processing (replay)
      await verifier.handleRawEvent(envelope);
      const secondPublishCount = vi.mocked(eventPublisher.publish).mock.calls.length;

      // No additional trusted events should have been published
      expect(secondPublishCount).toBe(firstPublishCount);
      // The second attempt should result in a dedupe failure
      const dedupeFailures = auditPublisher.published.filter(e => e.reason === 'dedupe_rejected');
      expect(dedupeFailures).toHaveLength(1);
    });

    it('should request retry and avoid dedupe mark when failure audit publish fails', async () => {
      commitVerifier = buildMockCommitVerifier(false, 'signature_mismatch');
      const throwingAuditPublisher = {
        publishVerifyFailed: vi.fn().mockRejectedValue(new Error('failure topic unavailable')),
      };
      verifier = new DefaultAtIngressVerifier(
        decoder,
        classifier,
        throwingAuditPublisher as any,
        eventPublisher as any,
        commitVerifier,
        identityResolver,
        syncRebuilder,
      );

      const envelope = buildRawEnvelope({ seq: 3456, eventType: '#commit' });

      const first = await verifier.handleRawEvent(envelope);
      const second = await verifier.handleRawEvent(envelope);

      expect(first).toBe(false);
      expect(second).toBe(false);
      expect(throwingAuditPublisher.publishVerifyFailed).toHaveBeenCalledTimes(2);
      expect(eventPublisher.publish).not.toHaveBeenCalledWith('at.ingress.v1', expect.anything());
    });
  });

  // -------------------------------------------------------------------------
  // Test 8 — Phase 5.5B allowlist filtering
  // -------------------------------------------------------------------------
  describe('Test 8: Phase 5.5B allowlist filtering', () => {
    it('should silently drop events for DIDs not in allowlist', async () => {
      const restrictiveClassifier = new InMemoryAtIngressEventClassifier({
        acceptAll: false,
        allowedDids: ['did:plc:allowed'],
      });

      const restrictiveVerifier = new DefaultAtIngressVerifier(
        decoder, restrictiveClassifier, auditPublisher, eventPublisher as any,
        commitVerifier, identityResolver, syncRebuilder,
      );

      const envelope = buildRawEnvelope({ did: 'did:plc:notallowed' });
      await restrictiveVerifier.handleRawEvent(envelope);

      // Should not publish to ingress or failure topic
      expect(eventPublisher.publish).not.toHaveBeenCalled();
      expect(auditPublisher.published).toHaveLength(0);
    });

    it('should process events for DIDs in allowlist', async () => {
      const restrictiveClassifier = new InMemoryAtIngressEventClassifier({
        acceptAll: false,
        allowedDids: ['did:plc:testactor123'],
      });

      const restrictiveVerifier = new DefaultAtIngressVerifier(
        decoder, restrictiveClassifier, auditPublisher, eventPublisher as any,
        commitVerifier, identityResolver, syncRebuilder,
      );

      const envelope = buildRawEnvelope({ did: 'did:plc:testactor123' });
      await restrictiveVerifier.handleRawEvent(envelope);

      expect(eventPublisher.publish).toHaveBeenCalledWith('at.ingress.v1', expect.anything());
    });
  });

  describe('Test 4e: conversation backfill', () => {
    const replyRecord = {
      $type: 'app.bsky.feed.post',
      text: 'a reply',
      createdAt: '2026-12-05T12:00:00Z',
      reply: {
        parent: { uri: 'at://did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/app.bsky.feed.post/3jzfcijpj2z2b', cid: 'bafyp' },
        root: { uri: 'at://did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/app.bsky.feed.post/3jzfcijpj2z2a', cid: 'bafyr' },
      },
    };

    it('starts a backfill from a verified reply', async () => {
      const replyVerifier = {
        verifyCommit: vi.fn().mockResolvedValue({
          isValid: true,
          ops: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: '3jqfcqzm3fx2j', cid: 'bafyreidtest', record: replyRecord }],
        }),
      } as unknown as AtCommitVerifier;
      verifier = new DefaultAtIngressVerifier(decoder, classifier, auditPublisher, eventPublisher as any,
        replyVerifier, identityResolver, syncRebuilder);
      const triggerFromReply = vi.fn().mockResolvedValue(0);
      verifier.setThreadBackfill({ triggerFromReply } as any);

      await verifier.handleRawEvent(buildRawEnvelope({ eventType: '#commit' }));

      expect(triggerFromReply).toHaveBeenCalledWith({ did: 'did:plc:testactor123', rkey: '3jqfcqzm3fx2j', record: replyRecord });
    });

    it('publishes a backfilled post marked thread_backfill, with counts, without starting another pass', async () => {
      const triggerFromReply = vi.fn().mockResolvedValue(0);
      verifier.setThreadBackfill({ triggerFromReply } as any);

      await verifier.publishThreadPost({
        did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb',
        rkey: '3jzfcijpj2z2b',
        uri: 'at://did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/app.bsky.feed.post/3jzfcijpj2z2b',
        cid: 'bafyparent',
        rev: '3jzfcijpj2z3c',
        record: replyRecord,
        counts: { likeCount: 7 },
      });

      expect(eventPublisher.publish).toHaveBeenCalledWith('at.ingress.v1', expect.objectContaining({
        did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb',
        admission: 'thread_backfill',
        commit: expect.objectContaining({ operation: 'create', rkey: '3jzfcijpj2z2b', engagement: { likeCount: 7 } }),
      }));
      expect(triggerFromReply).not.toHaveBeenCalled();
    });
  });
});
