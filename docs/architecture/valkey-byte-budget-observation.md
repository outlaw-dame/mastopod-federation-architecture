# Valkey byte-capacity qualification

## One-shot evidence (no runtime modification)

Run `npx tsx scripts/observe-valkey-capacity.ts <role>` from the sidecar directory in the **authorized private runtime/network** with `VALKEY_DIAGNOSTIC_URL` set from that role's existing secret environment (never print the URL or supply it on a command line). The role and URL's logical DB must match: cache=0, Bull=1, OIDC=2, general=3, federation=4, media=5. A role whose ACL denies a diagnostic stays unavailable; don't broaden its privileges or expose a TCP proxy. The script performs only bounded INFO, DBSIZE, known-lane counts/allocated bytes, consumer-group lag/pending/oldest pending ID/idle observations, and at most three SCAN batches / 64 keys with MEMORY USAGE sampling five nested items. It returns aggregate numeric fields only (no key names, values, credentials, group/consumer names or raw errors), no extrapolated DB-wide size and no state changes. The first pending ID's age/idle is not the maximum idle across all pending items. Global INFO appears the same for logical roles and must not be summed. ACL-denied/missing readings are null, not zero. Use repeated standalone observations at low/higher workload and during backup/AOF rewrite, not continuous scans.

## Evidence so far

Staging Railway 24-hour container metrics: ~563–595 MB RAM against ~1,000 MB container limit, ~405 MB minimum observed container headroom; 50 GB allocated disk, ~1.79–2.05 GB occupied. That does **not** prove free Valkey logical memory, AOF fork headroom, or absence of write refusals. Effective maxmemory and native metrics still require a private operator/runtime session. The connector has no shell; available diagnostic environment has no Railway CLI/token or redis-cli and the private endpoint is not publicly exposed. Do not fetch or print secrets to work around this.

#653 disposable real Valkey 9.1.4 allocation specimen (job 163852988945): 100 synthetic metadata-only records per field size; after reading 50, park 25 and DLQ 25 with actual media operations. Server MEMORY USAGE SAMPLES 0 measured entire known benchmark keys:

| Payload field bytes | Ready bytes/entry | Scheduled bytes/entry | DLQ bytes/entry | Mixed 100 records bytes |
|---:|---:|---:|---:|---:|
| 256 | 334.48 | 701.44 | 505.60 | 51,318 |
| 1,024 | 1,240.40 | 1,579.52 | 1,336.00 | 139,054 |
| 4,096 | 5,152.40 | 5,158.40 | 5,161.28 | 515,886 |
| 16,384 | 20,520.88 | 20,520.96 | 20,522.24 | 2,052,470 |

50 PEL entries added 4,318–5,054 bytes (~86–101 B each for this fixture). These are allocation observations; no assumption they represent actual media jobs. Example: 10,000 synthetic 4KiB ready records occupy ~51.5 MB, not 40.96 MB; 10,000 16KiB records ~205 MB. Several simultaneous ready/delayed/DLQ lanes plus states and caches share one server and can exceed the nominal cap despite all count thresholds passing. Delayed and DLQ may add further payload bytes. The real #653 durable-prefix proof also recovered four exact records after process SIGKILL/restart with zero duplicate transitions/PEL residue; WAITAOF only qualifies confirmed local fsync, not unflushed everysec writes.

## Budget and release gates

1. Capture actual Valkey `maxmemory`, `used_memory`, `used_memory_rss`, `mem_not_counted_for_evict`, fragmentation, peak COW during rewrite/backup, OOM/error counters, and per-role/lane baseline/peak/lag. Logical DB is not isolation. Preserve auth/consent and queue authority. Container headroom needs measured RSS/COW and client/AOF buffers rather than just dataset bytes.
2. Set measured available work bytes from the lesser of logical maxmemory and the container budget after observed peak non-dataset/RSS/COW/buffer reserve. Reserve critical non-queue baseline plus representative burst and recovery headroom. Measure actual serialized payload size distribution including headers and fanout across inbound/outbound/retry/DLQ/media, canonical shared references, and Bull. For each lane model ready+PEL and delayed+DLQ separately using observed p95/p99 allocation per record; count cap alone is insufficient. Do not extrapolate sample keys toall roles. Require high-water warnings and explicit backpressure while leaving durable source pending; no eviction/drop of work, no arbitrary cap changes or retry loss. Reconcile atomic counts/bytes and uncertain writes on actual broker before activation.
3. Stress 1/2/4 workers, slow origin/HTTP Retry-After, held jobs, blocked downstream, queue/DLQ at cap, abrupt process and broker restart, real AOF rewrite/replica failure, and auth/cache responsiveness. Record p95/p99 latency, oldest pending age, lag, RSS and rejected writes. Require exact input/observed membership, zero missing work or unqualified duplicate effects; distinguish at-least-once external side effects.
4. If the measured shared server cannot preserve critical capacity, consider isolated evictable cache versus durable/auth/queue process boundary. Do not enable arbitrary eviction on current shared server (or use Valkey Cluster without logical DB/multi-key transaction compatibility proof). No automatic infrastructure change from this evidence.

Security patch #649 and queue reliability #651, outbound retry timing #652, and application AOF measurement #653 are separate qualification gates. No production activation or claims of live byte-budget enforcement from these fixtures.
