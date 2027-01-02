# Cached queue Lua: staged rollout acceptance gate

## Decision and scope

Keep the existing Valkey Streams work authority and Redpanda event backbone.
Cached Lua changes the transport of already qualified fixed scripts, not
the scripts' durable transitions. The explicit feature flag stays off by
default. No live mutation is performed by this record.

PR #376 implemented opt-in EVALSHA with fallback only after a definite
NOSCRIPT response (never after ambiguous network/timeout errors). PR #383
qualified active promotion equivalence on Valkey 9.1.4 and Redis 7.2.4:
85.81% less command input for the active outbox fixture and 79.78% less for
the active outbound fixture; the idle 1000-call comparisons measured 90.29%
and 85.59% reductions respectively. These are command-byte measurements,
not hosted latency, total network or cost savings.

## Read-only observations

All times UTC on 2026-12-16, staging. Historical service-level measurement
window 01:50–02:50 (12 five-minute buckets), before deployment replacement:
0.063996 average CPU cores, 170826728 average memory bytes, 96703448 private
TX bytes and 8767268 private RX bytes.

Network-flow rollups of the same hour, grouped by destination/source port
for the Fedify sidecar and peer_kind=service, returned:

| Direction | Port | Bytes |
| --- | --- | ---: |
| Egress | 6379 | 96962948 |
| Egress | 9092 | 1960539 |
| Egress | all other | 447024 |
| Egress | total | 99370511 |
| Ingress | 6379 | 6846466 |
| Ingress | all other | 2451432 |
| Ingress | total | 9297898 |

97.58% of recorded egress flow bytes went to the Redis-compatible port.
The peer identifier was unresolved for most bytes; port attribution is
consistent with the previously resolved Valkey route, not a per-command
trace or definitive attribution of every flow to Valkey. Network-flow
rollups and service metric totals are different observations; do not
subtract or sum them together.

The replacement staging deployment 0d91bc8f-d04c-417e-84d2-e2c3e3f51ba3
started 03:05:01 UTC. Its pinned image
ghcr.io/outlaw-dame/fedify-sidecar@sha256:6f59acae6eac52bdce950c9bde0a045dd2a5169d9861d8b77509e5615be62064
matches the published digest for b9acf0f3802fe63bd968914f2fa1f790ea67855d
(workflow 49635769616). Source at that revision requires the explicit
QUEUE_CACHED_LUA=true flag; Railway variable-name inventory confirms the
flag is absent. All 16 staging services reported zero issues and zero
recent deployment failures (8-hour status window). No pending changes
were present. OAuth inventory withheld secret values; none were read.

Preliminary baseline on this exact newer deployment, 03:06–03:13 UTC,
seven one-minute buckets:

| Metric | Observed |
| --- | ---: |
| CPU mean cores | 0.051557 |
| CPU peak one-minute sample cores | 0.106393 |
| Memory mean bytes | 273163703 |
| Memory peak one-minute sample bytes | 289206272 |
| Private TX bytes | 11529730 |
| Private RX bytes | 1075131 |
| Recorded service egress to port 6379 bytes | 11295139 |

Shortly after restart, not a matched steady-state workload. Do not
attribute differences between the two images to cached Lua. The current
image's memory usage warrants a longer steady-state measurement, not a
memory limit or replica change based on seven minutes.

## Reproducible read-only measurement

Use the exact deployment ID per arm and equal UTC windows after warm-up.
RailQL queries (one-minute or five-minute step; sum counter buckets and
average equal-duration CPU/memory samples):

- metric railway.cpu.time{deployment=ID} rollup sum over 1min | sum | rate
- metric railway.memory.usage{deployment=ID} rollup avg over 1min | sum
- metric railway.network.private.tx{deployment=ID} rollup sum | sum
- metric railway.network.private.rx{deployment=ID} rollup sum | sum
- flows{deployment=ID peer_kind=service direction=egress dst_port=6379} rollup sum(byte_count)

Also obtain queue backlog, pending counts, DLQ deltas, delivered job
counts, retries, event publication counts, and latency distribution from
the existing telemetry. Do not infer a rate from a missing bucket. Use
only aggregate evidence; no keys, messages, credentials or signing
material. Compare matched workload rates/mix and identical image, broker,
replica counts and configurations except the single feature flag.

## Controlled activation and rollback (not executed)

1. Coordinate with other workstreams and confirm staging-only scope,
   healthy current deployment, no pending unrelated changes, exact image
   digest, Redis-compatible permissions for EVALSHA and ordinary EVAL,
   and read-only baseline. Capture rollback state (flag absent or prior
   exact value) without recording credentials.
2. Obtain explicit approval for staging configuration/deployment. Apply
   only QUEUE_CACHED_LUA=true on the existing Fedify image, no production,
   media, broker, volume or replica changes. Verify the resulting immutable
   deployment and effective flag. Never flush the shared script cache.
3. Require readiness, one queue authority, intact durable admissions and
   recovery, no newly introduced script/permission errors or unexplained
   DLQ/retry growth. Exercise both idle and representative active workload
   on controlled fixture data. Measure multiple matched windows after
   warm-up and normalize bytes/CPU by completed work, not just time.
4. Reject a rollout if correctness regresses, delivery latency/backlog
   increases materially or telemetry is insufficient to verify integrity.
   Quantify actual network and CPU benefits separately; no performance
   acceptance on a lone synthetic measurement. On failure restore the
   previous flag, keep the same image unless separately approved, and
   verify readiness, durable pending work and subsequent settlement.
5. Record results and only then close hosted cached-Lua and resource
   qualification milestones. Automatic GitHub staging deployment is still
   skipped for missing RAILWAY_TOKEN; never recreate or expose a token.

Sources: PR #383 real-broker run 49619950163; image publishing run
49635769616; live Railway environment status, deployment inventory,
variable-name inventory and aggregate RailQL samples above.
