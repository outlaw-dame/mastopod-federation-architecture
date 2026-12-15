# Fedify queue authority contract

The sidecar owns one durable work queue authority: Valkey Streams, pending claims, delay scheduling, admission, dead letters and APDM delivery markers. Redpanda is the replayable event log, not a second delivery authority.

Fedify is the ActivityPub runtime and verified inbox boundary. Its native MessageQueue API (inbox, outbox, fanout and manually started consumers) is not activated in this integration. Setting manuallyStartQueue true makes the intent explicit. HTTP route callers receive a bound, immutable fetch-only facade, not the raw Federation capability with queue startup and direct context sending methods. The adapter's outbound worker invocation signs and performs one attempt, returning the result for the sidecar's retry scheduler. This is a capability narrowing, not a new queue engine.

## Qualification
- Actual installed Fedify type definitions must accept the startup option and fetch signature.
- Real Fedify signed-inbox test: await durable handoff before response, reject failed handoff, accept retry.
- Outbound transient response returns one result and one network attempt; no duplicate retry owner.
- Existing real federation and APDM retention proofs remain mandatory.

## Future native interface evaluation
Do not map opaque upstream MessageQueue messages blindly into existing activity envelopes. First document exact upstream payloads, delivery/ack and nativeRetrial semantics, delay behavior, enqueueMany partial failures, shutdown cancellation, context/signing authority, retry horizon and fanout behavior. If adopted, use an explicit adapter to the same authoritative work store and one worker owner, with a migration fence, rollback/replay evidence and matched latency/CPU/network benchmarks. Never activate a second inbox/outbox/fanout consumer alongside the existing workers. Upstream docs: https://fedify.dev/manual/mq and https://fedify.dev/manual/deploy.

This qualification does not claim to implement Fedify's entire MessageQueue interface, cross-replica exactly-once delivery or full horizontal scaling acceptance.

## Architectural decision: keep Redpanda

Fedify's native interface and our broker split solve different problems. The
native interface would be an optional compatibility layer over the existing
Valkey delivery authority; it would not replace the Redpanda event log or
change ActivityPods' signing/identity authority. A broker swap is not part of this work.

| Candidate | Decision and reason |
| --- | --- |
| Current fetch-only Fedify runtime + Valkey workers + Redpanda events | Baseline; preserve the existing admission, pending claims, retries, and event consumers. |
| Custom native MessageQueue adapter over the existing Valkey authority + Redpanda events | Evaluate only with isolated compatibility tests; no runtime activation. |
| Second Fedify-managed Redis queue plus existing workers | Reject competing job and retry ownership. |
| Move federation job ownership into Redpanda | Not proposed; would require explicit replacement of the existing delay, pending claim, acknowledgement, backpressure, and delivery marker contracts, not merely transport substitution. |

### Native adapter acceptance (nonactivating)

- Pin exact upstream Fedify version; inspect inbox, outbox, fanout payloads and retry behavior against the installed types, not just current documentation.
- Define the existing authoritative handoff for each supported upstream queue message; reject unsupported message kinds rather than route them through a parallel worker.
- Prove successful admission, failure propagation, delayed enqueue, batch partial failure, cancellation, and retry delegation with the same queue authority; worker restart must not silently acknowledge unfinished jobs.
- Keep receipt, worker attempt, and downstream Redpanda event publication distinct. A replayed event is not permission to re-execute a delivery.
- Compare throughput, p95 latency, CPU, broker traffic and backlog under matched workloads. A native interface is not automatically an efficiency win.
- Qualify separate web and worker processes, readiness, graceful shutdown and durable recovery before any activation. Real multi-process and sustained staging measurements remain separate from same-process broker-client tests.

The sidecar socket/consumer lifecycle hardening in PR #375 passed 12 exact-head
workflows and Codex code review; merged at a2a81e60a8dcc09fabcfc3a48c77cbd85fa01473.
PR #386's c83fa27d isolated real-server proof passed Redis 7.2.4 and Valkey 9.1.4
with one consumer group, no remaining ready or pending entries, and recovery
of a departed client's unacknowledged Stream ID. Its revised integrated proof
must qualify again before merging. These are queue-client results, not evidence
of hosted worker capacity or a reason to change brokers.

Upstream reference: https://fedify.dev/manual/mq and https://fedify.dev/manual/deploy.
