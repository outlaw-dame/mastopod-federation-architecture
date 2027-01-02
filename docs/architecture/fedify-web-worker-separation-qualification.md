# Fedify web and worker separation: first qualification gate

Baseline: master 70111d8c33802a4fc4f9510a808c22a1197f8f8e. Preserve Valkey Streams as the one delivery
authority, Redpanda as the replayable event log, and ActivityPods' signing
authority. No live rollout or additional broker.

## Current coupling and scope

The previous index.ts gates both authenticated outbox webhooks on the local
outbox-intent worker flag. Merely disabling local workers on a public replica
would therefore refuse legitimate outbound admissions. The candidate makes
only these two webhook admission gates independent, with strict explicit
ENABLE_OUTBOX_WEBHOOK_ADMISSION=true/false and legacy behavior when absent.
The /ready response reports the local admission capability, not remote worker
liveness. Do not activate the producer-only option without a separately
qualified consumer on the exact same broker, keys and consumer group.

The combined fixture remains. The split fixture runs two actual sidecar
processes with separate HTTP ports, a shared disposable Valkey and Redpanda,
checks each /ready role, verifies worker-only routes refuse admission and
producer authentication is intact, and observes a zero-target ActivityPods
intent through Stream1 and firehose without outbound fanout. This is an
isolated candidate, not full hosted or external AP delivery qualification.

Still required before hosted role separation:
- Report forwarding initialization and relay subscription ownership are also
  coupled to the local outbox worker flag. Preserve provider actor paths and
  inbound relay behavior; only one intended subscription controller.
- Map ATProto ingestion, indexing, notifications, media sync and entryway
  recovery ownership with their respective tracks; do not replicate them by
  turning on an entire second sidecar.
- Inspect readiness and long-lived worker failure reporting: local enabled
  flags alone are not proof of healthy worker execution or remote liveness.
- Qualify separate inbound and outbound processing and actual nonzero
  federation fanout, authenticated observation publication, backpressure,
  process loss, rolling replacement, readiness, and shutdown.
- Measure per-role broker connections, CPU, memory, network, latency and
  backlog; then roll out by immutable image with a reversible configuration
  and one authority. No public worker listener.

## Hosted baseline, not a matched workload benchmark

Read-only Railway measurement, 2026-12-16 01:50–02:50 UTC, staging,
Fedify deployment 249b95f2-8bcc-4812-866a-cc152d8bb263. Twelve 5-minute
samples, no query warnings. Average CPU 0.063996 cores, average memory
170826728 bytes, private TX 96703448 bytes and RX 8767268 bytes across
one hour. These are service-wide private traffic, not Valkey-attributed
bytes. All 16 services reported no issues or failed deployments in the
8-hour check. Current deployment predates these candidates.
Compare matched traffic and same replica count before and after a qualified
image rollout, then separately evaluate cached Lua and role separation.
Do not infer a cost reduction from synthetic throughput or this baseline.
