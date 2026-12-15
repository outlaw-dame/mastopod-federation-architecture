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
- Initial migration configured the raw AT Sync topic at 9 MiB; normal sidecar bootstrap restored the 1 MiB setting because verified external firehose ingestion is not enabled. Keep the existing explicit opt-in gate for 9 MiB; no general topic-limit increase.
- Redpanda uses Raft majority acknowledgement; min.insync.replicas can be absent. Verification checks actual replication factor and effective write caching instead.
- Source write fence confirmed at 02:45:35 UTC (deployment 931772d6-4813-4fcf-b83d-2ba8d900d873). Prior settings: kafka_noproduce_topics=[], auto_create_topics_enabled=true. All 20 application topics fenced, auto-create disabled.
- The fence deployment compared source and target watermarks and committed offsets against the earlier verified digest snapshot both before applying the fence and after the fence took effect; it failed closed and restored the previous configuration on error. `FENCE_VERIFIED` at 02:45:35 UTC confirms the source still contained exactly 448 records and matching checkpoints before the client cutover.
- Client cutover committed at 02:46:54 UTC: fedify-sidecar, media-pipeline, media-workers REDPANDA_BROKERS=redpanda-modern.railway.internal:9092. Existing event-publish and moderation switches unchanged.

## Acceptance and rollback
Client startup, consumer group membership, protocol smoke, fresh workload measurements, and parking the legacy runtime are separate acceptance steps. Do not infer these from the successful copy. Keep the legacy volume and backup. Do not un-fence the old broker and revert clients after new writes have occurred without reconciling both event logs. Do not enable auto-creation on the modern broker to conceal a missing governed topic. Registry rate-limit failures occurred during probe setup; the pinned broker deployment and later private probes succeeded.

The migration script is staging-specific and refuses unexpected source changes. The isolated protocol workflow qualifies a fresh durable 26.3.2 broker independently of this live migration. A single-node staging deployment is not proof of multi-replica disaster recovery or power-loss durability.

## Post-cutover reconciliation

The read-only post-fence verification at deployment c3aa6a95-16b8-4772-a291-ca9b637e00f7 returned MIGRATION_VERIFIED with postFence=true: 20 topics, 51 partitions, all 448 legacy records identical to the modern prefix, SHA-256 e2e4ed7864de8e4c889c8ff704413c3cde5b387d8289671660378c5d8a2eaf12 on both brokers, and all three committed offsets preserved. Destination contained 448 records during this check; no synthetic live events were injected. The tool checks the source fence at both ends, contiguous prefix content and monotonic destination offsets; it refuses a missing record, checkpoint regression, or source drift. The first attempt detected the raw-topic 1 MiB/9 MiB difference; this is expected with disabled verified external ingress, and the migration tool now preserves the existing opt-in rather than forcing a larger limit.

Fresh modern volume backup 357d9f4e-a603-440f-8ce0-d9eb00edebb4 (171 MB) confirmed listed; daily and weekly backup schedules enabled. Restore remains untested.

Original 40f0383 real-broker workflow 49449668876 passed AP stream semantics and both synthetic maximum 5,000,000-byte AT Sync frame round trips (6,666,872 serialized bytes, digest verified), with no compression and Zstandard. Full signed external firehose, MRF and media end-to-end acceptance remain separate.
