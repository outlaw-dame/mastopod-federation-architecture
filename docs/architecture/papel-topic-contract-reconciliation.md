# Papel: reconcile historical federation topic proposal

Baseline: 44b2d717aa5bd85f9490bd0c693b22ab659f5cf7. This is a reconciliation, not a second federation pipeline or a release attestation.

## Contract mapping

| Proposed role | Existing implementation / disposition |
|---|---|
| ap.outbox.activity.v1 | Authoritative ap.delivery-plan.v1 Zod + JSON Schema contract, durable sidecar outbox intent. Do not independently expand raw recipients. |
| ap.delivery.task/retry/dlq.v1 | Existing Redis-compatible Streams queue, OutboxIntentWorker, OutboundWorker, claims and delayed scheduler. Do not add Kafka work queues. |
| ap.inbound.http/activity/retry/dlq.v1 | Existing Fedify ingress, inbound worker, verification, relay hydration and per-recipient idempotency. Do not persist arbitrary HTTP headers or private bodies in public topics. |
| public.os.write/materialize.v1 | Existing public streams, search indexing and feed consumers. Preserve visibility, consent, moderation, origin and tombstone checks. |
| media.discovered/fetch/blossom.stored/process/processed/dlq.v1 | Existing media-pipeline sidecar and media.asset.created.v1 event; do not add a competing media workflow. Verify media ownership, authorization, SSRF and lifecycle before new events. |
| ap.signing.audit.v1 | Existing signing authority and signing-client contracts. A request is not authority; never log keys, credentials or blind recipients. |
| federation.remote-health.v1 | Existing DomainReputationStore and worker retry controls. No new topic unless measured need. |

## Current default AP and bridge log policy

| Topic | Partitions | Retention days | Cleanup |
|---|---:|---:|---|
| ap.stream1.local-public.v1 | 3 | 7 | delete |
| ap.stream2.remote-public.v1 | 3 | 7 | delete |
| ap.firehose.v1 | 1 | 30 | delete |
| ap.tombstones.v1 | 1 | 30 | compact,delete |
| ap.outbound.v1 | 3 | 1 | delete |
| ap.inbound.v1 | 3 | 1 | delete |
| ap.mrf.rejected.v1 | 1 | 90 | delete |
| canonical.v1 | 6 | 30 | delete |
| at.jetstream.unverified.v1 (opt-in) | 3 | 1 | delete |
| canonical.notifications.dlq.v1 (opt-in) | 3 | 7 | delete |

Source of truth: v6-topology.ts and redpanda-topic-governance.ts (also governs AT ingress/commit/repo-op/identity/account, media and quarantine logs). Development RF1/minISR1, staging RF2/minISR1, production RF3/minISR2; compression.type=producer. These are configured targets, not measured cluster state. Do not increase partitions blindly: keys may remap and cross-topic ordering is not guaranteed. No automatic retention expansion from the old proposal.

Custom AP names must agree across producer and consumers. When changing FIREHOSE_TOPIC also explicitly set REDPANDA_FIREHOSE_TOPIC; for TOMBSTONE_TOPIC set REDPANDA_TOMBSTONE_TOPIC and TOMBSTONES_TOPIC identically. Legacy-only custom names fail governance. Review every external consumer and ACL before an intentional rename; this patch does not execute a rename or migration.

## Reference implementation and proof boundary

- Delivery Plan contract: fedify-sidecar/src/delivery/ActivityPubDeliveryPlanContract.ts and contracts/ap.delivery-plan.v1.schema.json. Use the existing validators rather than a parallel envelope.
- Router/worker: outbound-webhook.ts, outbox-intent-worker.ts, outbound-worker.ts, outbox-intent-delay-scheduler.ts. Preserve provider ownership and target authority; retry after durable handoff, not by sleeping a Kafka consumer.
- Public producer: redpanda-producer.ts; canonical intent types in v6-topology.ts. The producer's sendBatch plus acks=-1 is not a cross-topic atomic transaction. Partial writes must be accounted for by idempotent replay and measured recovery; transactional publication or reconciliation needs a separate proof, not an untested activation.
- Existing signing client offers signBatch and signOne. Do not increase signing batch size to 200–500 without authorization, freshness, body binding, partial-result and load proofs.
- No replacement schemas, topics, new dependencies, broker changes, release-fuse changes or live mutations. Production gate remains #186 and authentic same-account ActivityPub plus ATProto hosted acceptance.


## Closeout ordering (2026-12-09)

PR #277 already contains the stronger overlapping remote-response cleanup and fatal shutdown admission/state machine, with recovery and interrupted-stream tests. Remove the redundant #278 variants, retain #278 topic isolation, explicit regression wiring and external-relay fixture isolation. Integrate #277 first (patched Node image qualification required); then revalidate #278 on that exact integrated base. Do not deploy an older vulnerable runtime or interpret the prior 15/15 result as combined-head certification.
