/**
 * Groups the copies of one inbound activity that are on their way to several local inboxes, so
 * ActivityPods receives them in one handover.
 *
 * Local actors advertise no sharedInbox, so a remote server delivers the same activity once to every
 * local recipient's own inbox, and each copy used to reach ActivityPods as its own request. There each
 * copy repeated the account lookup and ran its own side-effects job. Copies of the same activity (same
 * id, same verified actor, byte-identical body) that the inbound worker is forwarding at the same time
 * now wait up to `windowMs` and go as one request listing every target inbox. ActivityPods still writes
 * each recipient's Pod on its own and answers per inbox, so every delivery keeps its own acknowledgement,
 * retry and dead-letter handling.
 *
 * A group of one goes out in the original single-inbox form, so nothing changes for an activity that
 * reaches one local inbox.
 */

import { createHash } from "node:crypto";

/** Outcome of one forwarded delivery, as `InboundWorker.forwardToActivityPods` reports it. */
export interface InboundForwardResult {
  success: boolean;
  permanent?: boolean;
  error?: string;
}

/** What every copy in a group shares; the target inbox is per copy. */
export interface InboundForwardPayload {
  activity: Record<string, unknown>;
  verifiedActorUri: string;
  receivedAt: number;
  remoteIp: string;
  benchmark: boolean;
}

export interface InboundForwardBatcherOptions {
  /** How long the first copy of an activity waits for others. 0 sends every copy on its own. */
  windowMs: number;
  /** Most inboxes in one request; a full group is sent at once. */
  maxBatch: number;
  /** Sends one copy in the single-inbox form. */
  sendSingle(targetInbox: string, payload: InboundForwardPayload): Promise<InboundForwardResult>;
  /**
   * Sends several copies in one request. Returns a result per target inbox, or null when the receiver
   * does not support batches (an older ActivityPods), in which case each copy is sent on its own.
   */
  sendBatch(
    targetInboxes: string[],
    payload: InboundForwardPayload,
  ): Promise<Map<string, InboundForwardResult> | null>;
  /** Called once when the receiver turns out not to support batches. */
  onBatchUnsupported?(): void;
}

interface PendingGroup {
  payload: InboundForwardPayload;
  waiters: Map<string, Array<(result: InboundForwardResult) => void>>;
  timer: ReturnType<typeof setTimeout> | null;
}

/** Copies may join one request only when the whole activity body is the same. */
export function inboundForwardGroupKey(payload: InboundForwardPayload): string | null {
  const id = payload.activity["id"];
  if (typeof id !== "string" || id.length === 0) return null;
  const body = createHash("sha256").update(JSON.stringify(payload.activity)).digest("hex");
  return `${payload.verifiedActorUri}\n${id}\n${body}\n${payload.benchmark ? 1 : 0}`;
}

export class InboundForwardBatcher {
  private readonly pending = new Map<string, PendingGroup>();
  private batchUnsupportedUntil = 0;

  constructor(private readonly options: InboundForwardBatcherOptions) {}

  /** Batching is off when the window is 0, and for a while after the receiver rejected a batch. */
  get enabled(): boolean {
    return this.options.windowMs > 0 && this.options.maxBatch > 1 && Date.now() >= this.batchUnsupportedUntil;
  }

  forward(targetInbox: string, payload: InboundForwardPayload): Promise<InboundForwardResult> {
    const key = this.enabled ? inboundForwardGroupKey(payload) : null;
    if (key === null) return this.options.sendSingle(targetInbox, payload);

    return new Promise<InboundForwardResult>((resolve) => {
      let group = this.pending.get(key);
      if (!group) {
        group = { payload, waiters: new Map(), timer: null };
        this.pending.set(key, group);
        group.timer = setTimeout(() => void this.flush(key), this.options.windowMs);
      }
      const waiters = group.waiters.get(targetInbox) ?? [];
      waiters.push(resolve);
      group.waiters.set(targetInbox, waiters);
      if (group.waiters.size >= this.options.maxBatch) void this.flush(key);
    });
  }

  /** Sends whatever is waiting now (used on shutdown and by tests). */
  async flushAll(): Promise<void> {
    await Promise.all([...this.pending.keys()].map((key) => this.flush(key)));
  }

  private async flush(key: string): Promise<void> {
    const group = this.pending.get(key);
    if (!group) return;
    this.pending.delete(key);
    if (group.timer) clearTimeout(group.timer);

    const targets = [...group.waiters.keys()];
    const settle = (target: string, result: InboundForwardResult) => {
      for (const resolve of group.waiters.get(target) ?? []) resolve(result);
    };
    const sendEachAlone = async () => {
      await Promise.all(
        targets.map(async (target) => settle(target, await this.safeSingle(target, group.payload))),
      );
    };

    if (targets.length === 1) {
      await sendEachAlone();
      return;
    }

    let results: Map<string, InboundForwardResult> | null;
    try {
      results = await this.options.sendBatch(targets, group.payload);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      for (const target of targets) settle(target, { success: false, permanent: false, error });
      return;
    }
    if (results === null) {
      // An ActivityPods without batch support: send these copies one by one, and do not try a batch
      // again for a while (a rolling deploy finishes, then batching resumes).
      this.batchUnsupportedUntil = Date.now() + 10 * 60_000;
      this.options.onBatchUnsupported?.();
      await sendEachAlone();
      return;
    }
    for (const target of targets) {
      settle(target, results.get(target) ?? { success: false, permanent: false, error: "No result for this inbox" });
    }
  }

  private async safeSingle(target: string, payload: InboundForwardPayload): Promise<InboundForwardResult> {
    try {
      return await this.options.sendSingle(target, payload);
    } catch (err) {
      return { success: false, permanent: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

/** How a per-inbox status from ActivityPods maps to the worker's forward result. */
export function forwardResultFromStatus(status: number, error?: string): InboundForwardResult {
  if (status >= 200 && status < 300) return { success: true };
  const message = `ActivityPods returned ${status}${error ? `: ${error}` : ""}`;
  // 4xx are permanent (except 429), as for a single forward.
  if (status >= 400 && status < 500 && status !== 429) return { success: false, permanent: true, error: message };
  return { success: false, permanent: false, error: message };
}
