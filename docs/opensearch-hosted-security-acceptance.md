# Papel hosted OpenSearch security acceptance

Status: integration gate, not production activation. 2026-12-13.

## Qualified repository evidence

- OpenSearch 3.10.1 and JavaScript client 3.10.0.
- #332: fresh-index Zstandard level 1 opt-in; existing codecs unchanged.
- #334: compressed generation storage and lifecycle reconciliation rehearsal, not a live cutover.
- #336: persistent staging subdirectory with existing mount contents preserved and non-root database execution.
- #338, exact head 524a607fa67ce2f5eba11dfcc82735798ef2a9ba, run 49171134463: real security-enabled cluster, verified TLS, scoped bootstrap, bulk and lifecycle writer, reader, role separation. Candidate role configuration is not installed in the hosted security index by merging.
- #337: shared client trust and distinct reader/writer/bootstrap credentials; exact head 9dd3287be89af6a2b1f511de0898513d6d1c555c passed 13/13 workflows; merged at 189bd8e81dcaf8264c353716822347d8385a44a3. #341 is the combined real-server proof, pending qualification. Require the combined evidence before configuring hosted consumers.

## Existing staging service

Railway papel-staging includes a single isolated OpenSearch service with a persistent 1 GB volume, 2 vCPU and 2 GB memory limit, and 768 MB heap. The currently observed cluster has initialized its security index. The service has no public HTTP domain or TCP proxy; existing sidecar indexing is not being enabled by this change. A platform deployment status alone is not application readiness evidence. Existing unrelated environment patch (16 changes at observation) must not be applied or discarded by this workstream.

The initial security configuration in the existing volume must be treated as persisted state. Merely adding new role files or a new certificate to an image is not evidence of an applied security-index migration. Do not delete or reset the volume, import the fixture CA, reuse fixture passwords, publish a database endpoint, or disable TLS verification.

## Required staged transition

1. Inventory the actual deployed revision, private DNS identity, security configuration generation, persisted volume, current cluster health, existing service consumers, and recovery requirements. Keep index consumption disabled until acceptance. Verify independent operator access and a bounded recovery plan for the current security configuration; this includes security metadata, not merely a successful cluster snapshot.
2. Provision an independently managed, non-demo CA and node certificate bound to the actual private service DNS identity, using the approved secret provisioning mechanism. CA signing material and operator private credentials stay outside the application runtime and repository. Provision independently generated, scoped service identities through the supported secret-management interface; do not print credentials in CI, logs, PRs or user-visible reports.
3. Apply the reviewed security configuration through an operator-approved, authenticated management path on the existing cluster. Verify actual persisted role state, certificate identity, renewal and recovery, and the absence of leftover default/demo access. If this cannot be qualified on the existing isolated staging cluster, document the blocker rather than silently creating a replacement cluster or relaxing trust.
4. Confirm the new client and server role policy together on a disposable cluster. Include existing-index bootstrap, canonical writes and bulk receipts, public retrieval, lifecycle deletion, restart and strict certificate verification. Separate the bootstrap lifecycle from ongoing reader/writer privilege where feasible; do not substitute the administrator account.
5. Establish authenticated private connectivity only after the preceding trust and persisted-policy gates qualify. Verify the endpoint from the intended sidecar network without exposing a public proxy. Use synthetic acceptance documents only; do not start real stream ingestion or move consumer offsets as part of the test.
6. Record actual version, cluster identity, role-limited operation results, retained synthetic records after a controlled restart, and resource utilization during bounded indexing/search. Record no secrets or private user data. Confirm the existing staging patch is unchanged and the previous deployment can be recovered.
7. Live ingestion and existing-index migration require separate current-consent, replay and lifecycle reconciliation evidence. Public and personal/app search remain separate scopes. A successful HTTPS request, GREEN cluster state, or benchmark is not sufficient for public search disclosure acceptance.

## Observability and cost

Use Railway CPU, memory, persistent disk, crash and restart metrics first. During initial idle/startup observation memory was approximately 1.25 GB, disk 31 MB; these are not production capacity measurements. Keep the current resource limits until a representative hosted workload qualifies. Measure p95/p99 latency, heap and GC behavior, index and translog usage, shard count, rejected operations and recovery time. Do not lower durability or replication policy for production to make a benchmark appear cheaper. The optional Performance Analyzer startup messages are not, by themselves, a reason to restart a healthy node.

Acceptance requires actual hosted evidence. The disposable role proof is necessary, not sufficient. No changes to signup, PDS provisioning, Track A scoped-release boundaries, or production release controls.


## 2026-12-30 hosted staging storage incident

At 17:58 UTC the existing public-content primary shard 2 failed during a Lucene
segment merge with “No space left on device”; the cluster became RED and recovery
retries exhausted. The 1 GiB persistent volume subsequently regained some free
space, but that alone did not recover the primary. The writer was also denied
`indices:data/read/scroll/clear` before the disk incident. These are separate
failures: the narrowly scoped writer-role addition requires a disposable
security proof AND a separately verified hosted policy application.

Recovery order (staging only; retain evidence):

1. Confirm the existing volume identity and mount, available bytes and current
   backups/recovery evidence. Expand **that volume**, initially to 5 GiB to
   provide segment-merge headroom; verify actual capacity after expansion.
   Do not create a replacement, delete index data, lower disk watermarks, disable
   security, or force-allocate a stale or empty primary.
2. Check authenticated private cluster health, allocation explanation and disk
   usage. A controlled restart of the same persisted service may release a
   stuck shard lock. If automatic recovery has exhausted retry attempts, a
   separately authorized operator may request
   `POST /_cluster/reroute?retry_failed=true` (no allocation commands and no
   `accept_data_loss`); inspect the result. Do not grant reroute or administration
   to a runtime service identity. If the primary has no valid copy after
   recovery, stop and qualify a verified restoration or rebuild instead.
3. Verify all primary shards are assigned, canonical schemas and retained
   records are present, TLS and scoped access still apply, and bootstrap can
   succeed. Apply the reviewed scroll-clear role update using the established
   secured configuration management path; verify its persisted state.
4. Reconcile affected Redpanda source records and governed DLQ receipts against
   current source authorization, tombstones and consent before any replay.
   Never blindly replay DLQ records or reset consumer offsets. Confirm bounded
   write throughput, consumer lag and eventual reconciliation with actual
   evidence. Treat a Railway SUCCESS deployment status as insufficient.
5. Set capacity alerts and re-evaluate baseline and peak merge headroom using
   volume utilization, shard allocation and write backlog measurements. Keep
   existing index codec and replica policy until separately qualified.

The proposed indexer hardening retains source offsets and uses capped backoff
for classified backend unavailability or incomplete lifecycle receipts instead
of spending the poison-message budget. Genuine deterministic record failures
remain subject to the governed DLQ. This does not recover previously DLQ'd
records, certify a hosted rollout, or change acceptance status by itself.
