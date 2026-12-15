# Staging broker and queue resource evidence — 2026-12-15 UTC

## Verified modernization closure

PR #369 exact head cc7e439: Fedify Fast Checks, AP Interop Smoke and real-broker AP/AT transport passed. Codex's fence timing concern addressed with an independent post-fence read-only verification: 448 records, 20 topics, 51 partitions and three committed offsets, identical canonical SHA-256. Legacy retirement deployment 195399b2-39b6-4a40-a837-6d954021a9e9 emitted LEGACY_REDPANDA_PARKED_VOLUME_RETAINED at 03:01:19 UTC. The old startup command is retained in Railway deployment history; restoration requires reconciliation of any post-cutover writes, not simply switching DNS or clearing a write fence. Volume 5a7a3866-7841-43df-9639-a904e915dc78 and existing backups retained. No volume was deleted. Modern backup 357d9f4e-a603-440f-8ce0-d9eb00edebb4 confirmed; daily/weekly scheduling enabled. Restore rehearsal remains pending.

Post-cutover 10 one-minute CPU samples: modern 0.006688 cores, legacy 0.491125 cores. After parking, the legacy broker is absent from sampled CPU series. These are observed staging resource measurements, not equivalent-load saturation results or a billing guarantee.

## Queue and broker read-only diagnostic

Probe deployment 4dd68958-5b7a-48a1-87fc-6b88505748cc completed 03:01:54 UTC. No key names, values, payloads or credentials collected. INFO and Kafka admin reads only.

| Observation | Valkey 9.1.4 | Redis 8.2.11 |
| --- | ---: | ---: |
| Uptime seconds | 874446 | 983477 |
| Used memory bytes | 10016528 | 1099688 |
| RSS bytes | 23531520 | 23572480 |
| Connected clients (includes probe) | 88 | 1 |
| Blocked clients | 22 | 0 |
| Instantaneous operations/sec | 53 | 0 |
| Lifetime commands | 13022819 | 12 |
| Keys | 4426 | 0 |
| AOF enabled | 1 | 0 |
| AOF current size bytes | 3747337 | not applicable |
| AOF delayed fsync cumulative | 5 | not applicable |
| Evictions/rejected connections | 0/0 | 0/0 |

Valkey's 10-second command rate sample: XLEN 13.29/s, ZRANGEBYSCORE 11.60/s, EVAL 9.20/s, EVALSHA 2.40/s, ZRANGE 2.40/s, BRPOPLPUSH 2.40/s, XREADGROUP 2.00/s, XAUTOCLAIM 2.00/s. Commands within scripts can overlap with outer EVAL counts: do not sum as independent client requests. 22 blocked clients can be normal blocking queue consumers. Do not close these based on count alone.

Valkey volume reported 1,071,087,616 bytes in the latest hourly sample versus 3,747,337-byte active AOF. This is a discrepancy, not evidence of safe-to-delete files. Obtain volume inventory and backup/restore qualification before storage cleanup. Preserve noeviction and durable queue state. Redis appeared unused in the initial observation; the subsequent resolved route audit and retirement evidence below qualify its staging runtime retirement, while keeping the old volume.

All four modern broker application consumer groups were Stable with one member. Feed stream group had three committed partitions and zero known committed lag. Other groups had no committed offsets; zero known lag is not proof of event delivery.

## Next resource acceptance gates

- [x] Collect actual aggregate Valkey and Redis command, memory, persistence and connection evidence.
- [x] Verify stable modern broker consumer groups.
- [x] Resolve configured active application Redis-compatible routes and park the empty standalone Redis runtime; preserve volume and monitor.
- [ ] Complete long-run dormant job/recovery qualification; no full HA or backup restore claims.
- [ ] Attribute Valkey polling to exact scheduler and worker paths; measure request rate, transferred bytes, CPU and latency under matched workloads.
- [ ] Benchmark adaptive scheduling without compromising delayed work deadlines, reclaim, retry durability or stream backpressure.
- [ ] Investigate Valkey disk-versus-active-AOF discrepancy with safe filesystem inventory and recoverable backup; no blind deletion.
- [ ] Run actual MRF rejection and media producer/consumer integration against exact modern broker; verify policy decisions and downstream acknowledgment, not only startup.
- [ ] Rehearse modern backup restoration and run a sustained mixed-workload resource comparison.

Relevant queue code: fedify-sidecar/src/queue/sidecar-redis-queue-core.ts, sidecar-redis-queue.ts, delivery/outbox-intent-delay-scheduler.ts; media-pipeline-sidecar/src/queue/retryScheduler.ts, streamRetention.ts. No Go work, no change to moderation policy or authorization.

## Oxigraph / Valkey-only staging consolidation (2026-12-15 UTC)

Private probe deployment b9fa0632-2373-47a8-866a-7d730147287c confirmed that the actual primary RDF endpoint was already Oxigraph, not Fuseki. Fuseki was the reverse mirror. All nine datasets and 38,845 quads matched using the deployed ActivityPods fingerprint implementation; source was read twice to detect concurrent mutation. A repeat at 03:10:48 UTC during backend redeployment matched again. The backend mirror URL/password were cleared; readiness returned 200. The legacy Fuseki and Redis runtimes were replaced with one-shot retirement commands, and original deployments were removed. Original volumes and backups are preserved. No data files deleted. Redis's manual retirement command removes Railway managed-database support for that parked instance; active Valkey is unchanged. Backup IDs: Oxigraph bae4d07c-1dc2-426e-832e-f2434144c9ed; Fuseki 562e2f94-9869-464e-8e5a-601234c4d455; Valkey c6f63834-9585-4dc0-a0ba-5b8a81952d49; Redis 3cb182a1-10a3-4d2a-af9f-4853db5e15e5. Oxigraph/Valkey daily and weekly backups enabled; restore qualification remains open.

Resolved routes: ActivityPods cache DB0, queue DB1, OIDC DB2, general DB3, transporter DB4; Fedify DB4; media ingress/workers DB5 all use Valkey. Redis-compatible variable names and commands are retained. Logical database separation is not a security isolation boundary. Post-retirement probe e4964149-2c08-4552-8b3a-a6cddfef6d17 passed 6/6 checks: Oxigraph dataset inventory + no mirror and no observed TCP connections to retired services; isolated Valkey Streams delivery, pending reclaim, ack and delete; ActivityPods readiness; ATProto describeServer; Fedify readiness; media health. TCP attempts to legacy hosts timed out, not evidence of a closed port by themselves; retirement logs, removed deployments and absent subsequent CPU series corroborate runtime parking. First probe mislabeled a timeout as a successful listener; corrected and repeated. Temporary probe references cleared and one-shot parking initiated. Full end-to-end media/MRF, sustained load, and restore qualification remain open. See ActivityPods PR #650 for source-level documentation; no Go changes.
