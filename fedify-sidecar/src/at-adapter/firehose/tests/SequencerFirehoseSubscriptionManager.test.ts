/**
 * The subscribeRepos fan-out on its own, with a scripted sequencer source: backfill ordering against live frames that
 * arrive meanwhile, OutdatedCursor / FutureCursor, slow consumers, and a sequencer that is down.
 */
import { describe, expect, it } from 'vitest';
import { decodeFirst, encode } from 'cborg';
import { SequencerFirehoseSubscriptionManager, type FirehoseSubscriber } from '../AtFirehoseSubscriptionManager.js';
import {
  FutureCursorError,
  type SequencerEventSource,
  type SequencerEventsPage,
  type SequencerEventsRequest,
  type SequencerFrame,
} from '../PodSequencerClient.js';

function frame(seq: number, padding = 0): SequencerFrame {
  const body = { seq, did: 'did:plc:x', time: 't', ...(padding > 0 ? { handle: 'h'.repeat(padding) } : {}) };
  return { seq, bytes: Buffer.concat([encode({ op: 1, t: '#identity' }), encode(body)]) };
}

function decode(bytes: Uint8Array): { header: Record<string, unknown>; body: Record<string, unknown> } {
  const [header, rest] = decodeFirst(bytes);
  const [body] = decodeFirst(rest);
  return { header: header as Record<string, unknown>, body: body as Record<string, unknown> };
}

/** A sequencer holding frames 1..head, oldest retained `oldest`. `beforePage` runs before each page is answered. */
class ScriptedSource implements SequencerEventSource {
  public frames: SequencerFrame[] = [];
  public oldest = 1;
  public requests: SequencerEventsRequest[] = [];
  public failures = 0;
  /** Bytes per page, about (at least one frame), as the Pod sequencer caps a page at ~8 MiB. */
  public maxPageBytes = Infinity;
  public beforePage: ((request: SequencerEventsRequest) => Promise<void> | void) | null = null;

  public constructor(head: number) {
    for (let seq = 1; seq <= head; seq += 1) this.frames.push(frame(seq));
  }

  public get head(): number {
    return this.frames.length === 0 ? 0 : this.frames[this.frames.length - 1]!.seq;
  }

  public append(padding = 0): SequencerFrame {
    const next = frame(this.head + 1, padding);
    this.frames.push(next);
    return next;
  }

  public async openEvents(request: SequencerEventsRequest): Promise<SequencerEventsPage> {
    this.requests.push(request);
    await this.beforePage?.(request);
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error('sequencer unreachable');
    }
    const cursor = request.cursor ?? this.head;
    if (cursor > this.head) throw new FutureCursorError();
    const outdated = cursor < this.oldest - 1;
    const after = outdated ? this.oldest - 1 : cursor;
    const selected: SequencerFrame[] = [];
    let bytes = 0;
    for (const f of this.frames.filter((f) => f.seq > after && f.seq >= this.oldest).slice(0, request.limit ?? 1000)) {
      if (selected.length > 0 && bytes + f.bytes.byteLength > this.maxPageBytes) break;
      selected.push(f);
      bytes += f.bytes.byteLength;
    }
    return {
      head: this.head,
      oldest: this.oldest,
      outdated,
      cancel: () => undefined,
      frames: async function* () {
        for (const f of selected) yield f;
      },
    };
  }
}

class RecordingSubscriber implements FirehoseSubscriber {
  public readonly messages: Uint8Array[] = [];
  public closed: { code?: number; reason?: string } | null = null;
  public buffered = 0;
  /** When set, sends never complete (a client that stopped reading). */
  public stalled = false;

  public constructor(public readonly id: string, public readonly cursor?: number) {}

  public send(data: Uint8Array): Promise<void> {
    this.messages.push(data);
    return this.stalled ? new Promise(() => undefined) : Promise.resolve();
  }

  public async close(code?: number, reason?: string): Promise<void> {
    this.closed = { code, reason };
  }

  public bufferedAmount(): number {
    return this.buffered;
  }

  public seqs(): number[] {
    return this.messages.map((m) => decode(m).body['seq'] as number);
  }
}

describe('SequencerFirehoseSubscriptionManager', () => {
  it('forwards live frames byte for byte to every subscriber without a cursor', async () => {
    const source = new ScriptedSource(3);
    const manager = new SequencerFirehoseSubscriptionManager(source);
    const a = new RecordingSubscriber('a');
    const b = new RecordingSubscriber('b');
    await manager.attach(a);
    await manager.attach(b);
    const f4 = frame(4);
    manager.publish(f4);
    manager.publish(frame(5));
    expect(a.seqs()).toEqual([4, 5]);
    expect(b.seqs()).toEqual([4, 5]);
    expect(a.messages[0]).toBe(f4.bytes);
    // No backfill read for a subscriber without a cursor.
    expect(source.requests).toEqual([]);
  });

  it('backfills from the cursor page by page, then joins live with no gap and no duplicate', async () => {
    const source = new ScriptedSource(7);
    const manager = new SequencerFirehoseSubscriptionManager(source, { backfillPageLimit: 2 });
    // While the backfill runs, the tail publishes frames that overlap what the backfill reads and frames past it.
    source.beforePage = (request) => {
      if (request.cursor === 4) {
        const f8 = source.append();
        manager.publish(frame(7)); // already covered by the backfill
        manager.publish(f8);
      }
    };
    const sub = new RecordingSubscriber('s', 2);
    await manager.attach(sub);
    expect(sub.seqs()).toEqual([3, 4, 5, 6, 7, 8]);
    // Done once the head of the first page (7) is reached; 8 came through the live queue as well.
    expect(source.requests.map((r) => [r.cursor, r.limit, r.waitMs])).toEqual([
      [2, 2, 0],
      [4, 2, 0],
      [6, 2, 0],
    ]);
    manager.publish(frame(8)); // a late duplicate is skipped
    manager.publish(frame(9));
    expect(sub.seqs()).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(sub.closed).toBeNull();
  });

  it('keeps paging past pages cut short by the byte cap until the head it started from (large frames)', async () => {
    const source = new ScriptedSource(0);
    for (let i = 0; i < 10; i += 1) source.append(100_000);
    source.maxPageBytes = 250_000; // two of these frames per page
    const manager = new SequencerFirehoseSubscriptionManager(source);
    // Live frames arrive while the backfill runs.
    source.beforePage = (request) => {
      if (request.cursor === 4) {
        manager.publish(source.append(100_000));
        manager.publish(source.append(100_000));
      }
    };
    const sub = new RecordingSubscriber('s', 0);
    await manager.attach(sub);
    expect(sub.seqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    // Pages of two frames although 1000 were asked for; it stopped once it passed 10, the head at the start.
    expect(source.requests.map((r) => r.cursor)).toEqual([0, 2, 4, 6, 8]);
    manager.publish(source.append());
    expect(sub.seqs().slice(-1)).toEqual([13]);
    expect(sub.closed).toBeNull();
  });

  it('ends a backfill that finds nothing more retained, tells the subscriber it missed frames, and goes live', async () => {
    const source = new ScriptedSource(3);
    const manager = new SequencerFirehoseSubscriptionManager(source, { backfillPageLimit: 2 });
    // After the first page, everything up to the start head is swept: frame 3 is never sent.
    source.beforePage = (request) => {
      if (request.cursor === 2) source.oldest = 4;
    };
    const sub = new RecordingSubscriber('s', 0);
    await manager.attach(sub);
    expect(sub.messages.map((m) => decode(m).header['t'])).toEqual(['#identity', '#identity', '#info']);
    expect(decode(sub.messages[2]!).body['name']).toBe('OutdatedCursor');
    manager.publish(source.append());
    expect(decode(sub.messages[3]!).body['seq']).toBe(4);
    expect(sub.closed).toBeNull();
  });

  it('sends OutdatedCursor when retention passes the position on a later page, once, and keeps going', async () => {
    const source = new ScriptedSource(8);
    const manager = new SequencerFirehoseSubscriptionManager(source, { backfillPageLimit: 2 });
    // The first page is in the window; before the second, the sweep removes 3..4; before the third, 7.
    source.beforePage = (request) => {
      if (request.cursor === 2) source.oldest = 5;
      if (request.cursor === 6) source.oldest = 8;
    };
    const sub = new RecordingSubscriber('s', 0);
    await manager.attach(sub);
    const kinds = sub.messages.map((m) => decode(m));
    expect(kinds.filter((k) => k.header['t'] === '#info').map((k) => k.body['name'])).toEqual(['OutdatedCursor']);
    // The info frame comes before the first frame after the gap.
    expect(kinds.map((k) => (k.header['t'] === '#info' ? 'info' : k.body['seq']))).toEqual([1, 2, 'info', 5, 6, 8]);
    expect(sub.closed).toBeNull();
  });

  it('a subscriber that disconnects while waiting for a backfill slot leaves the queue at once', async () => {
    const source = new ScriptedSource(2);
    const manager = new SequencerFirehoseSubscriptionManager(source, { maxConcurrentBackfills: 1 });
    let open!: () => void;
    source.beforePage = () => new Promise<void>((resolve) => (open = resolve));
    const running = new RecordingSubscriber('running', 0);
    const runningAttach = manager.attach(running);
    await new Promise((resolve) => setImmediate(resolve));
    // Many connect and disconnect while the one slot is busy: each wait settles on detach, none stays queued.
    const waits: Promise<void>[] = [];
    for (let i = 0; i < 50; i += 1) {
      const id = `w${i}`;
      waits.push(manager.attach(new RecordingSubscriber(id, 0)));
      await manager.detach(id);
    }
    await Promise.all(waits);
    expect(manager.backfillsWaiting).toBe(0);
    expect(manager.backfillsRunning).toBe(1);
    source.beforePage = null;
    open();
    await runningAttach;
    expect(running.seqs()).toEqual([1, 2]);
    // The slot was released normally, not handed to a cancelled waiter.
    expect(manager.backfillsRunning).toBe(0);
    const later = new RecordingSubscriber('later', 0);
    await manager.attach(later);
    expect(later.seqs()).toEqual([1, 2]);
    expect(source.requests).toHaveLength(2);
  });

  it('runs at most maxConcurrentBackfills backfills; the others wait their turn, queueing nothing meanwhile', async () => {
    const source = new ScriptedSource(4);
    const manager = new SequencerFirehoseSubscriptionManager(source, { maxConcurrentBackfills: 2, maxPendingFrames: 3 });
    const gates: Array<() => void> = [];
    source.beforePage = () => new Promise<void>((resolve) => gates.push(resolve));
    const subs = ['a', 'b', 'c', 'd'].map((id) => new RecordingSubscriber(id, 0));
    const attached = subs.map((sub) => manager.attach(sub));
    await new Promise((resolve) => setImmediate(resolve));
    expect(manager.backfillsRunning).toBe(2);
    expect(manager.backfillsWaiting).toBe(2);
    expect(source.requests).toHaveLength(2);
    // A waiting subscriber is not registered: live frames do not pile up for it (maxPendingFrames is 3).
    for (let i = 0; i < 4; i += 1) manager.publish(source.append());
    // One of the waiting ones goes away before its turn.
    await manager.detach('d');
    expect(manager.backfillsWaiting).toBe(1);
    source.beforePage = null;
    while (gates.length > 0) gates.shift()!();
    await Promise.all(attached);
    // a and b queued the four live frames while backfilling (more than maxPendingFrames: too slow); c, which waited,
    // backfilled everything from the sequencer and is live; d never started.
    expect(subs[0]!.closed?.reason).toBe('ConsumerTooSlow');
    expect(subs[2]!.seqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(subs[2]!.closed).toBeNull();
    expect(subs[3]!.messages).toEqual([]);
    expect(manager.backfillsRunning).toBe(0);
    expect(manager.backfillsWaiting).toBe(0);
    expect(source.requests.every((r) => r.cursor !== undefined)).toBe(true);
    expect(source.requests).toHaveLength(3);
    manager.publish(source.append());
    expect(subs[2]!.seqs().slice(-1)).toEqual([9]);
  });

  it('sends #info OutdatedCursor first for a cursor older than the window, then the oldest retained frames', async () => {
    const source = new ScriptedSource(6);
    source.oldest = 4;
    const manager = new SequencerFirehoseSubscriptionManager(source);
    const sub = new RecordingSubscriber('s', 1);
    await manager.attach(sub);
    const first = decode(sub.messages[0]!);
    expect(first.header).toEqual({ op: 1, t: '#info' });
    expect(first.body['name']).toBe('OutdatedCursor');
    expect(sub.messages.slice(1).map((m) => decode(m).body['seq'])).toEqual([4, 5, 6]);
  });

  it('answers a cursor ahead of the head with the FutureCursor error frame and closes', async () => {
    const source = new ScriptedSource(3);
    const manager = new SequencerFirehoseSubscriptionManager(source);
    const sub = new RecordingSubscriber('s', 10);
    await manager.attach(sub);
    expect(sub.messages).toHaveLength(1);
    expect(decode(sub.messages[0]!)).toEqual({ header: { op: -1 }, body: { error: 'FutureCursor', message: 'Cursor in the future.' } });
    expect(sub.closed?.code).toBe(1008);
    manager.publish(frame(4));
    expect(sub.messages).toHaveLength(1);
    expect(manager.size).toBe(0);
  });

  it('closes a live consumer whose socket buffer passes the cap with ConsumerTooSlow, without holding up others', async () => {
    const source = new ScriptedSource(0);
    const manager = new SequencerFirehoseSubscriptionManager(source, { maxBufferedBytes: 1000 });
    const slow = new RecordingSubscriber('slow');
    const fast = new RecordingSubscriber('fast');
    await manager.attach(slow);
    await manager.attach(fast);
    slow.buffered = 5000;
    manager.publish(frame(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(slow.closed?.code).toBe(1008);
    const last = decode(slow.messages[slow.messages.length - 1]!);
    expect(last).toEqual({ header: { op: -1 }, body: { error: 'ConsumerTooSlow', message: 'Stream consumer too slow' } });
    manager.publish(frame(2));
    expect(fast.seqs()).toEqual([1, 2]);
    expect(manager.size).toBe(1);
  });

  it('closes a backfilling consumer whose queued live frames pass the cap, or whose send does not complete in time', async () => {
    const source = new ScriptedSource(3);
    const manager = new SequencerFirehoseSubscriptionManager(source, { maxPendingFrames: 2, sendTimeoutMs: 50 });
    let release!: () => void;
    source.beforePage = () => new Promise<void>((resolve) => (release = resolve));
    const queued = new RecordingSubscriber('queued', 0);
    const attached = manager.attach(queued);
    await new Promise((resolve) => setImmediate(resolve));
    for (let seq = 4; seq <= 6; seq += 1) manager.publish(frame(seq));
    release();
    await attached;
    expect(queued.closed?.code).toBe(1008);
    expect(decode(queued.messages[queued.messages.length - 1]!).body['error']).toBe('ConsumerTooSlow');

    source.beforePage = null;
    const stalled = new RecordingSubscriber('stalled', 0);
    stalled.stalled = true;
    await manager.attach(stalled);
    expect(stalled.closed?.code).toBe(1008);
    expect(decode(stalled.messages[stalled.messages.length - 1]!).body['error']).toBe('ConsumerTooSlow');
    expect(manager.size).toBe(0);
  });

  it('retries a failed backfill read, and closes with 1011 (no invented frames) when the sequencer stays down', async () => {
    const source = new ScriptedSource(3);
    const manager = new SequencerFirehoseSubscriptionManager(source, { backfillAttempts: 3, sleep: async () => undefined });
    source.failures = 2;
    const recovered = new RecordingSubscriber('recovered', 1);
    await manager.attach(recovered);
    expect(recovered.seqs()).toEqual([2, 3]);
    expect(recovered.closed).toBeNull();

    source.failures = 5;
    const down = new RecordingSubscriber('down', 1);
    await manager.attach(down);
    expect(down.messages).toEqual([]);
    expect(down.closed?.code).toBe(1011);
  });

  it('closes every subscriber on a sequencer reset so each reconnects with its own cursor', async () => {
    const source = new ScriptedSource(2);
    const manager = new SequencerFirehoseSubscriptionManager(source);
    const live = new RecordingSubscriber('live');
    await manager.attach(live);
    manager.reset('future-cursor');
    await new Promise((resolve) => setImmediate(resolve));
    expect(live.closed?.code).toBe(1013);
    expect(manager.size).toBe(0);
  });

  it('refuses a malformed cursor', async () => {
    const manager = new SequencerFirehoseSubscriptionManager(new ScriptedSource(1));
    const sub = new RecordingSubscriber('bad', -1);
    await manager.attach(sub);
    expect(sub.closed?.code).toBe(1008);
    expect(manager.size).toBe(0);
  });
});
