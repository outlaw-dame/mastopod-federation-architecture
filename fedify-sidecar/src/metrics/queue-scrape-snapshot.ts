type Lane = "inbound" | "outbound" | "outbox_intent" | "origin_reconcile";

interface QueueScrapeReader {
  getPendingCount(lane: Lane, options: { repairMissingGroup: false }): Promise<number>;
  getStreamLength(lane: Lane): Promise<number>;
  getDlqLength(lane: Lane): Promise<number>;
}

interface QueueScrapeSnapshot {
  outboundPending: number;
  inboundPending: number;
  outboxIntentPending: number;
  originReconcilePending: number;
  outboundLength: number;
  inboundLength: number;
  outboxIntentLength: number;
  originReconcileLength: number;
  dlqInboundLength: number;
  dlqOutboundLength: number;
  dlqOutboxIntentLength: number;
  dlqOriginReconcileLength: number;
}

const flights = new WeakMap<QueueScrapeReader, Promise<QueueScrapeSnapshot>>();

/**
 * Only simultaneous scrapes share a snapshot. No cache, timer, or durable
 * queue mutation. The values remain independent broker observations rather
 * than an atomic queue snapshot.
 */
export function readQueueScrapeSnapshot(queue: QueueScrapeReader): Promise<QueueScrapeSnapshot> {
  const existing = flights.get(queue);
  if (existing) return existing;
  const flight: Promise<QueueScrapeSnapshot> = Promise.resolve().then(async () => {
    const readOnly = { repairMissingGroup: false } as const;
    const reads = [
      queue.getPendingCount("outbound", readOnly),
      queue.getPendingCount("inbound", readOnly),
      queue.getPendingCount("outbox_intent", readOnly),
      queue.getPendingCount("origin_reconcile", readOnly),
      queue.getStreamLength("outbound"),
      queue.getStreamLength("inbound"),
      queue.getStreamLength("outbox_intent"),
      queue.getStreamLength("origin_reconcile"),
      queue.getDlqLength("inbound"),
      queue.getDlqLength("outbound"),
      queue.getDlqLength("outbox_intent"),
      queue.getDlqLength("origin_reconcile"),
    ] as const;
    // Do not release the flight on an early rejection while other commands
    // remain in flight. All reads share the existing client auto-pipelining.
    // This does not add a broker deadline; a failed batch still rejects.
    await Promise.allSettled(reads);
    const [
      outboundPending, inboundPending, outboxIntentPending, originReconcilePending,
      outboundLength, inboundLength, outboxIntentLength, originReconcileLength,
      dlqInboundLength, dlqOutboundLength, dlqOutboxIntentLength, dlqOriginReconcileLength,
    ] = await Promise.all(reads);
    return {
      outboundPending, inboundPending, outboxIntentPending, originReconcilePending,
      outboundLength, inboundLength, outboxIntentLength, originReconcileLength,
      dlqInboundLength, dlqOutboundLength, dlqOutboxIntentLength, dlqOriginReconcileLength,
    };
  }).finally(() => {
    if (flights.get(queue) === flight) flights.delete(queue);
  });
  flights.set(queue, flight);
  return flight;
}
