# Delayed outbound backlog accounting

The ready-stream cap and the delayed store are different resource boundaries. A bounded ready stream does not bound the total scheduled backlog or the bytes held in the delayed payload hash.

One read-only broker operation now observes schedule cardinality, payload-hash cardinality, due count, and age of the oldest due entry using the same process clock as promotion. The values are atomic with respect to that operation; they are not atomic with the separately observed ready-stream length. The count-mismatch flag detects cardinality differences only, not equality of identities. No payloads or identifiers leave the broker; no automatic repair, trimming, acknowledgement, scheduling or admission policy is changed.

Overlapping observations on one instance share a flight. No timer or stale cache is added. A disconnected client, interrupted connection or invalid reply is not interpreted as zero work. Core-only test mode omits the metric, and an empty due set omits the age metric. Ready and delayed metrics continue to be separate so operators do not double-count pending entries.

Qualification extends the existing disposable real-broker proof to observe the full-ready situation and the drained situation. Hosted observation and sustained load remain separate acceptance gates.

## Capacity follow-up

Before imposing a delayed-store cap, qualify the entire replacement handoff: new admission versus already-durable input, monotonic per-job replacement, mixed ready/delayed batches, non-destructive capacity refusal, and source ACK only after durable replacement. A driver's retry loop must retain ownership when replacement admission cannot complete. Item counts alone do not establish a memory-byte cap. Do not introduce expiration, eviction, or trimming of accepted jobs to enforce a cap. Establish baseline counts, due age, and memory under controlled staged pressure before enabling admission changes.
