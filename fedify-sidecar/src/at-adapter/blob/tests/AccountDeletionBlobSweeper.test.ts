/**
 * AccountDeletionBlobSweeper: a deleted account's blobs are dropped once, from a kept place in the sequencer.
 */
import { describe, expect, it } from 'vitest';
import { encode } from 'cborg';
import {
  AccountDeletionBlobSweeper,
  isAccountDeletedBody,
  RedisAccountDeletionSweepState,
  type AccountDeletionSweepState,
} from '../AccountDeletionBlobSweeper.js';
import {
  FutureCursorError,
  type SequencerEventsPage,
  type SequencerEventsRequest,
  type SequencerEventSource,
  type SequencerFrame,
} from '../../firehose/PodSequencerClient.js';

const ALICE = 'did:plc:alicealicealicealiceaaaa';
const BOB = 'did:plc:bobbobbobbobbobbobbobbbbb';

function frame(seq: number, t: string, body: Record<string, unknown>): SequencerFrame {
  return { seq, bytes: Buffer.concat([encode({ op: 1, t }), encode({ seq, time: '2026-12-23T08:00:00.000Z', ...body })]) };
}

const deleted = (seq: number, did: string) => frame(seq, '#account', { did, active: false, status: 'deleted' });

/** A sequencer that answers every frame after the cursor (from the oldest when the cursor is below it). */
class FakeSource implements SequencerEventSource {
  public frames: SequencerFrame[] = [];
  public oldest = 1;
  public requests: SequencerEventsRequest[] = [];
  public failNext = 0;
  public futureCursor = false;

  public async openEvents(request: SequencerEventsRequest): Promise<SequencerEventsPage> {
    this.requests.push(request);
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('sequencer unavailable');
    }
    const head = this.frames.at(-1)?.seq ?? 0;
    if (this.futureCursor && (request.cursor ?? 0) > 0) {
      this.futureCursor = false;
      throw new FutureCursorError();
    }
    const cursor = request.cursor ?? head;
    const outdated = cursor < this.oldest - 1;
    const after = outdated ? this.oldest - 1 : cursor;
    const page = this.frames.filter((f) => f.seq > after && f.seq >= this.oldest).slice(0, request.limit ?? 1000);
    return {
      head,
      oldest: this.oldest,
      outdated,
      frames: async function* () {
        for (const f of page) yield f;
      },
      cancel: () => undefined,
    };
  }
}

class MemoryState implements AccountDeletionSweepState {
  public cursor: number | null = null;
  public leaseOwner: string | null = null;
  public async getCursor() {
    return this.cursor;
  }
  public async setCursor(seq: number) {
    this.cursor = seq;
  }
  public async holdLease(owner: string) {
    if (this.leaseOwner === null || this.leaseOwner === owner) {
      this.leaseOwner = owner;
      return true;
    }
    return false;
  }
  public async releaseLease(owner: string) {
    if (this.leaseOwner === owner) this.leaseOwner = null;
  }
}

function setup() {
  const source = new FakeSource();
  const state = new MemoryState();
  const dropped: string[] = [];
  let failDrop = 0;
  const lifecycle = {
    dropAccount: async (did: string) => {
      if (failDrop > 0) {
        failDrop -= 1;
        throw new Error('index unavailable');
      }
      dropped.push(did);
    },
  };
  const sweeper = new AccountDeletionBlobSweeper({ source, state, lifecycle, waitMs: 0 });
  return { source, state, dropped, sweeper, failDropOnce: () => (failDrop = 1) };
}

describe('isAccountDeletedBody', () => {
  it('matches only an inactive account with status deleted', () => {
    expect(isAccountDeletedBody({ did: ALICE, active: false, status: 'deleted' })).toBe(true);
    expect(isAccountDeletedBody({ did: ALICE, active: false, status: 'deactivated' })).toBe(false);
    expect(isAccountDeletedBody({ did: ALICE, active: false, status: 'takendown' })).toBe(false);
    expect(isAccountDeletedBody({ did: ALICE, active: true })).toBe(false);
    expect(isAccountDeletedBody({ did: 'alice', active: false, status: 'deleted' })).toBe(false);
    expect(isAccountDeletedBody(null)).toBe(false);
  });
});

describe('AccountDeletionBlobSweeper', () => {
  it('drops the blobs of each deleted account, and only those', async () => {
    const { source, state, dropped, sweeper } = setup();
    source.frames = [
      frame(1, '#identity', { did: ALICE, handle: 'alice.test' }),
      frame(2, '#account', { did: ALICE, active: false, status: 'deactivated' }),
      frame(3, '#commit', { repo: BOB, rev: '3l', ops: [] }),
      deleted(4, BOB),
      frame(5, '#account', { did: ALICE, active: false, status: 'takendown' }),
    ];
    await sweeper.runOnce();
    expect(dropped).toEqual([BOB]);
    expect(state.cursor).toBe(5);
  });

  it('starts from the oldest retained frame on its first run, so earlier deletions count', async () => {
    const { source, dropped, sweeper } = setup();
    source.oldest = 3;
    source.frames = [deleted(3, ALICE), deleted(4, BOB)];
    await sweeper.runOnce();
    expect(source.requests[0]?.cursor).toBe(0);
    expect(dropped).toEqual([ALICE, BOB]);
  });

  it('keeps its place, so a deletion sequenced while it was stopped is still seen', async () => {
    const { source, state, dropped, sweeper } = setup();
    source.frames = [deleted(1, ALICE)];
    await sweeper.runOnce();
    source.frames.push(frame(2, '#identity', { did: BOB }), deleted(3, BOB));
    await sweeper.runOnce();
    expect(source.requests[1]?.cursor).toBe(1);
    expect(dropped).toEqual([ALICE, BOB]);
    expect(state.cursor).toBe(3);
  });

  it('does not move past a deletion whose drop failed, so the next pass retries it', async () => {
    const { source, state, dropped, sweeper, failDropOnce } = setup();
    source.frames = [frame(1, '#identity', { did: ALICE }), deleted(2, BOB), frame(3, '#identity', { did: ALICE })];
    failDropOnce();
    await expect(sweeper.runOnce()).rejects.toThrow('index unavailable');
    expect(state.cursor).toBe(1);
    await sweeper.runOnce();
    expect(dropped).toEqual([BOB]);
    expect(state.cursor).toBe(3);
  });

  it('skips frames it cannot decode', async () => {
    const { source, state, dropped, sweeper } = setup();
    source.frames = [{ seq: 1, bytes: new Uint8Array([0xff, 0x00]) }, deleted(2, ALICE)];
    await sweeper.runOnce();
    expect(dropped).toEqual([ALICE]);
    expect(state.cursor).toBe(2);
  });

  it('reads the sequencer again from its oldest frame after a reset', async () => {
    const { source, state, dropped } = setup();
    state.cursor = 40;
    source.futureCursor = true;
    source.frames = [deleted(1, ALICE)];
    const looping = new AccountDeletionBlobSweeper({
      source,
      state,
      lifecycle: { dropAccount: async (did) => void dropped.push(did) },
      waitMs: 0,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
    });
    looping.start();
    const deadline = Date.now() + 2000;
    while (dropped.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    await looping.stop();
    expect(dropped[0]).toBe(ALICE);
    expect(state.cursor).toBe(1);
  });

  it('waits while another replica holds the lease', async () => {
    const { source, state, dropped } = setup();
    state.leaseOwner = 'another-replica';
    source.frames = [deleted(1, ALICE)];
    const sleeps: number[] = [];
    const sweeper = new AccountDeletionBlobSweeper({
      source,
      state,
      lifecycle: { dropAccount: async (did) => void dropped.push(did) },
      waitMs: 0,
      standbyMs: 1234,
      sleep: async (ms) => {
        sleeps.push(ms);
        await new Promise((resolve) => setTimeout(resolve, 5));
      },
    });
    sweeper.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await sweeper.stop();
    expect(dropped).toEqual([]);
    expect(source.requests).toHaveLength(0);
    expect(sleeps[0]).toBe(1234);
  });
});

describe('RedisAccountDeletionSweepState', () => {
  /** Enough of Redis for the two scripts and the cursor. */
  function fakeRedis() {
    const store = new Map<string, string>();
    return {
      store,
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string) => void store.set(key, value),
      eval: async (script: string, _numKeys: number, key: string, owner: string) => {
        const current = store.get(key);
        if (script.includes("'PX'")) {
          if (current === undefined || current === owner) {
            store.set(key, owner);
            return 1;
          }
          return 0;
        }
        if (current === owner) {
          store.delete(key);
          return 1;
        }
        return 0;
      },
    };
  }

  it('keeps one place per shard and ignores a malformed one', async () => {
    const redis = fakeRedis();
    const a = new RedisAccountDeletionSweepState(redis, '0');
    const b = new RedisAccountDeletionSweepState(redis, '1');
    expect(await a.getCursor()).toBeNull();
    await a.setCursor(17);
    expect(await a.getCursor()).toBe(17);
    expect(await b.getCursor()).toBeNull();
    redis.store.set('at:blob:account-deletion-sweep:1:cursor', 'nope');
    expect(await b.getCursor()).toBeNull();
    await expect(a.setCursor(-1)).rejects.toThrow(RangeError);
  });

  it('gives the lease to one owner at a time, and lets it go', async () => {
    const state = new RedisAccountDeletionSweepState(fakeRedis(), '0');
    expect(await state.holdLease('one', 90_000)).toBe(true);
    expect(await state.holdLease('one', 90_000)).toBe(true);
    expect(await state.holdLease('two', 90_000)).toBe(false);
    await state.releaseLease('two');
    expect(await state.holdLease('two', 90_000)).toBe(false);
    await state.releaseLease('one');
    expect(await state.holdLease('two', 90_000)).toBe(true);
  });
});
