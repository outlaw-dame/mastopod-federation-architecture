# Redpanda 26.3.2 staging migration — 2026-12-15 UTC

Scope: Papel staging only. The old 24.1.3 volume remains intact. No in-place storage-format upgrade or deletion.

## Evidence
- Modern broker image: docker.redpanda.com/redpandadata/redpanda:v26.3.2@sha256:ba4172f2ca0b196344b96a41e0ce557ddd3fab46523b0724df313ab87886ecdd.
- Independent 10 GB volume, one shard, production mode, overprovisioned, 2 GiB broker budget, 3 GB container limit, private network.
- Effective cluster settings checked: write caching disabled; automatic topic creation disabled. RF1 is staging only, not a high-availability production configuration.
- Source backup: 074e375f-5543-4c72-b7c4-4283a3f99030. Backup creation verified; restoration not tested.
- Copy and independent verification: 20 application topics, 51 partitions, 448 records, matching partition watermarks and three committed application offsets (78, 76, 61 for AP stream1). Keys, values, timestamps and headers included in canonical content digest.
- Source and target SHA-256: e2e4ed7864de8e4c889c8ff704413c3cde5b387d8289671660378c5d8a2eaf12.
- Source inventory contained four consumer groups; only one had committed application offsets. Empty group membership is not a durable checkpoint.
- Verification deployment a5a381d3-1ba1-4f85-95ba-b86ff857b14e returned MIGRATION_VERIFIED at 02:43:57 UTC.
- Raw AT Sync topic maximum message bytes raised to 9 MiB to match the existing application envelope contract; no general topic-limit increase.
- Redpanda uses Raft majority acknowledgement; min.insync.replicas can be absent. Verification checks actual replication factor and effective write caching instead.
- Source write fence confirmed at 02:45:35 UTC (deployment 931772d6-4813-4fcf-b83d-2ba8d900d873). Prior settings: kafka_noproduce_topics=[], auto_create_topics_enabled=true. All 20 application topics fenced, auto-create disabled.
- Client cutover committed at 02:46:54 UTC: fedify-sidecar, media-pipeline, media-workers REDPANDA_BROKERS=redpanda-modern.railway.internal:9092. Existing event-publish and moderation switches unchanged.

## Acceptance and rollback
Client startup, consumer group membership, protocol smoke, fresh workload measurements, and parking the legacy runtime are separate acceptance steps. Do not infer these from the successful copy. Keep the legacy volume and backup. Do not un-fence the old broker and revert clients after new writes have occurred without reconciling both event logs. Do not enable auto-creation on the modern broker to conceal a missing governed topic. Registry rate-limit failures occurred during probe setup; the pinned broker deployment and later private probes succeeded.

The migration script is staging-specific and refuses unexpected source changes. The isolated protocol workflow qualifies a fresh durable 26.3.2 broker independently of this live migration. A single-node staging deployment is not proof of multi-replica disaster recovery or power-loss durability.
