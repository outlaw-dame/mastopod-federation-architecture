# Redpanda broker efficiency and durability qualification

Status: first isolated qualification passed; repeated exact-head qualification and live migration pending. Do not upgrade the live volume on the basis of this record alone.

## Staging observations (2026-12-14)

Railway project papel-staging, service redpanda, single broker. Deployed image v24.1.3, one shard / 512M defaults, dev-container and overprovisioned flags, 5 GB persistent volume, private network. No public listener was configured. The 24h observation ending 2026-12-15T01:00:00Z reported 0.478 mean CPU cores, roughly 323 MiB mean memory and 89 MB volume use. Daily CPU means over the preceding week were 0.4775, 0.4881, 0.4909, 0.4963, 0.4983, 0.4996 and 0.4772 cores. Some days recorded zero private RX; this is not proof of zero Kafka traffic. Broker useful-busy CPU and consumer lag were unavailable.

Redpanda 24.1 ended support April 30, 2025. The exact version's documentation says dev-container includes unsafe-bypass-fsync and write caching. Overprovisioned is already enabled, so adding it again is not a fix. Do not interpret host CPU as useful broker CPU without reactor metrics.

## Isolated experiment

The redpanda-broker-efficiency workflow compares v24.1.3 and v26.3.2 with matching one-shard / 512M dev settings, then a separate v26.3.2 durability-oriented arm with 2G, explicit production mode and overprovisioned. No live volume, credentials or network access to application services is used. All arms run sequentially on the same runner, with image digests and host provenance recorded. The third arm changes both memory and durability configuration, so is not an isolated version-only comparison. The first 30-second idle sample and 1,000 ordered records are preliminary reference evidence, not saturation, HA, or disk-power-loss certification.

The durable arm must disable cluster write caching, reject a visible fsync-bypass process flag, produce with acks=-1, verify every record, kill/restart the same disposable container and verify every record again. A process restart cannot establish persistence through host power loss. Production mode and explicit write-caching setting are not sufficient to certify production readiness of a shared Docker host or single broker.

## Migration and acceptance gates

- [x] Capture seven-day baseline and actual service launch configuration.
- [x] Identify deployed version and dev-mode durability mismatch.
- [x] Implement a disposable comparison workflow (execution must still qualify).
- [x] Obtain first successful exact-head benchmark artifact (run 49446288717, c21eff2).
- [ ] Obtain successful repeated exact-head benchmark evidence after workflow hardening; extend duration before claiming a durable efficiency improvement.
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

## First isolated qualification (2026-12-14 ET)

Run: https://github.com/outlaw-dame/mastopod-federation-architecture/actions/runs/49446288717, exact head c21eff255a7f7d74650ae8e5fd156c4bbe2fba79. Artifact redpanda-broker-efficiency SHA-256 ae999bafee05977ec5323cee57a3aaba209cd553389872e73a4271df7dad9341; summary was inspected from job logs. All three arms returned identical ordered records.

| Arm | Idle CPU cores | cgroup memory bytes | Produce 1000 records (s) | Process crash/recovery |
| --- | ---: | ---: | ---: | --- |
| 24.1.3 dev | 0.002223 | 192245760 | 0.414592 | not tested |
| 26.3.2 dev | 0.002826 | 103718912 | 0.430090 | not tested |
| 26.3.2 durable | 0.002841 | 252227584 | 0.432173 | identical records; write caching disabled before and after |

The old version is also nearly idle when isolated: version replacement alone cannot be assumed to fix Railway's sustained ~0.48 cores. Compare deployment conditions and real client behavior. The durable arm changes memory and durability settings, and this single short sample does not establish a throughput or HA guarantee. The follow-up workflow pins both pulled image digests, repeats the three arms in reverse order, uses 60-second idle samples, captures broker configuration, and fails when mandatory evidence is incomplete.

Fresh Railway volume backup 074e375f-5543-4c72-b7c4-4283a3f99030 was confirmed listed (89 MB, 2026-12-15T02:21:39.978Z). Restore has not been tested. No live broker configuration changed.

## Adjacent reliability observations (not a Redpanda causality claim)

2026-12-15 01:00Z–02:27Z: 352 HTTP 200 identity-change responses, no recorded non-200 statuses on that endpoint; 21 subscribeRepos status-0 records (not HTTP 5xx). Historical backend logs include identity-changes and projection-api fetch ECONNREFUSED around 11:27Z and ETIMEDOUT at 17:15Z on Dec 14. These are consistent with an unavailable triple-store dependency; confirm against deployment timeline and exact runtime routing before changing client retry behavior. Current backend source already uses bounded keyset pagination on new cursors. Keep checkpoint and authorization semantics; do not reset cursors or use stale data to mask availability errors. Sidecar reported 37 heartbeat error log entries during a 15-minute bucket in the later window; inspect broker/client health and group rebalance behavior before tuning any polling interval. These observations are not proof of a causal relationship between identity errors and broker CPU.
