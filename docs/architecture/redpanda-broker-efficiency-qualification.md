# Redpanda broker efficiency and durability qualification

Status: baseline collected; qualification pending. Do not upgrade the live volume on the basis of this record alone.

## Staging observations (2026-12-14)

Railway project papel-staging, service redpanda, single broker. Deployed image v24.1.3, one shard / 512M defaults, dev-container and overprovisioned flags, 5 GB persistent volume, private network. No public listener was configured. The 24h observation ending 2026-12-15T01:00:00Z reported 0.478 mean CPU cores, roughly 323 MiB mean memory and 89 MB volume use. Daily CPU means over the preceding week were 0.4775, 0.4881, 0.4909, 0.4963, 0.4983, 0.4996 and 0.4772 cores. Some days recorded zero private RX; this is not proof of zero Kafka traffic. Broker useful-busy CPU and consumer lag were unavailable.

Redpanda 24.1 ended support April 30, 2025. The exact version's documentation says dev-container includes unsafe-bypass-fsync and write caching. Overprovisioned is already enabled, so adding it again is not a fix. Do not interpret host CPU as useful broker CPU without reactor metrics.

## Isolated experiment

The redpanda-broker-efficiency workflow compares v24.1.3 and v26.3.2 with matching one-shard / 512M dev settings, then a separate v26.3.2 durability-oriented arm with 2G, explicit production mode and overprovisioned. No live volume, credentials or network access to application services is used. All arms run sequentially on the same runner, with image digests and host provenance recorded. The third arm changes both memory and durability configuration, so is not an isolated version-only comparison. A 30-second idle sample and 1,000 ordered records are preliminary reference evidence, not saturation, HA, or disk-power-loss certification.

The durable arm must disable cluster write caching, reject a visible fsync-bypass process flag, produce with acks=-1, verify every record, kill/restart the same disposable container and verify every record again. A process restart cannot establish persistence through host power loss. Production mode and explicit write-caching setting are not sufficient to certify production readiness of a shared Docker host or single broker.

## Migration and acceptance gates

- [x] Capture seven-day baseline and actual service launch configuration.
- [x] Identify deployed version and dev-mode durability mismatch.
- [x] Implement a disposable comparison workflow (execution must still qualify).
- [ ] Obtain successful exact-head benchmark artifacts; repeat in alternating order and extend duration before claiming a durable efficiency improvement.
- [ ] Collect actual broker reactor busy CPU, per-topic throughput, consumer groups/lag, retries, partition counts and disk flush metrics via private operator access.
- [ ] Capture live topic settings, offsets, topic inventory, broker configuration, exact current image digest and fresh recoverable backup. Prove restore on an isolated copy.
- [ ] Rehearse a vendor-supported upgrade sequence on copied data, never a direct unqualified multi-release jump; alternatively prove controlled migration with event/offset reconciliation. Check each step's compatibility, license constraints and rollback boundaries.
- [ ] Re-run existing AP stream, maximum AT Sync raw-frame, media event, MRF rejection audit and indexing compatibility proofs against the exact chosen image and durability settings.
- [ ] Coordinate a staging maintenance window, preserve original volume and rollback evidence, confirm no acknowledged events or offsets lost, then measure 24h CPU/heap/lag and end-to-end correctness before promotion.
- [ ] Reconcile Railway configuration and deployment documentation; keep live traffic unchanged until qualified.

No change to live startup configuration or storage format is authorized by the benchmark workflow. No Go implementation is included.

## Primary references

- https://docs.redpanda.com/streaming/24.1/reference/rpk/rpk-redpanda/rpk-redpanda-start/
- https://docs.redpanda.com/streaming/24.1/reference/rpk/rpk-redpanda/rpk-redpanda-mode/
- https://docs.redpanda.com/streaming/current/reference/releases/redpanda/
- https://docs.redpanda.com/streaming/current/upgrade/rolling-upgrade/
- https://docs.redpanda.com/streaming/current/develop/manage-topics/config-topics/
- https://docs.redpanda.com/streaming/current/manage/monitoring/
