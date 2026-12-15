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
of a departed client's unacknowledged Stream ID. The strengthened revision
32400321 passed all three workflows and merged at 6ea70b73791f03d1039dc0a24fcb6019c08ccb8f.
These are queue-client results; hosted worker capacity remains unqualified.

Upstream reference: https://fedify.dev/manual/mq and https://fedify.dev/manual/deploy.

## Version-specific interface evaluation (Fedify 2.4.6)

The installed lock resolves `@fedify/fedify` to 2.4.6. The tagged upstream
[source interface](https://github.com/fedify-dev/fedify/blob/2.4.6/packages/fedify/src/federation/mq.ts)
and [message types](https://github.com/fedify-dev/fedify/blob/2.4.6/packages/fedify/src/federation/queue.ts)
clarify the actual contract.

| Contract | Required design consideration |
| --- | --- |
| `enqueue` / `enqueueMany` | Delay, ordering key, optional deduplication key. Ordinary outbound batching is chunked; do not claim `atomicEnqueueMany` for a multi-chunk admission. |
| `listen` | Lifetime is tied to the abort signal. The inspected 2.4.6 runtime retains the started-queue identity after cancellation, so a fresh runtime/queue instance is needed for restart unless a future version qualifies different behavior. |
| `nativeRetrial` | Transfers retry responsibility for supported cases. The 2.4.6 outbox handler can still explicitly enqueue a retry when Retry-After is supplied; the property alone does not establish sole retry authority. |
| `nativeDeduplication` | The backend must enforce the declared deduplication window. It is not the same as APDM delivery completion or attempt idempotency. |
| `atomicEnqueueMany` | Advertise only if all messages are accepted atomically. A partial batch must not be represented as all-or-none. |
| `getDepth` | Waiting jobs exclude already assigned work. Raw Stream length includes pending jobs and is insufficient as the native depth metric. |

The upstream `Message` union is explicitly opaque and subject to change.
In 2.4.6 it covers inbox, outbox, fanout and background tasks. Native outbox
and fanout messages can carry sender private-key JWKs. Our queue must never
persist these or copy them into diagnostic output. Keep ActivityPods' current
signing authority; no adapter should serialize native outbox/fanout messages
blindly. Native inbox messages also carry verification/normalization state
that is not automatically equivalent to the sidecar's verified handoff.

The new isolated compatibility test uses the actual installed Fedify runtime
with an in-memory recording fixture to check explicit listener selection,
shared queue identity, cancellation, synthetic task retry ownership and
deduplication delegation. It cannot establish backend durability or AP delivery
semantics, and is not used by production code. Retry-After, authorization,
ordering, capacity, batch failure and crash recovery must still be qualified
before offering a live adapter.

Source for lifecycle, task routing and Retry-After behavior:
https://github.com/fedify-dev/fedify/blob/2.4.6/packages/fedify/src/federation/middleware.ts

## Independent process evidence

PR #390, revision 09f7805d, successfully ran the independent child-process
proof in [CI run 49635652738](https://github.com/outlaw-dame/mastopod-federation-architecture/actions/runs/49635652738).
The fixture ran 180 inbound and 180 outbound jobs per arm, in 1/3/3/1 process
order. Each worker connected to the same disposable broker and the same
consumer group. All decoded payloads and original Stream IDs matched, and
both lanes drained to zero ready and pending entries. The test also terminated
a child after both lanes were read, observed preserved pending work, confirmed
the replacement consumer acquired ownership, and verified acknowledgement
and removal. The fixture uses a 250 ms reclaim age and does not change
production reclaim settings.

| Engine | Mean one-process jobs/s | Mean three-process jobs/s |
| --- | ---: | ---: |
| Valkey 9.1.4 | 3314 | 4037 |
| Redis 7.2.4 | 2211 | 2874 |

These short, pre-admitted same-host samples include IPC and disconnect in
drain time but exclude process startup. Three processes used more aggregate
worker CPU and increased per-job read/ack p95. The result supports queue
concurrency and process-loss recovery; it does not establish hosted HTTP
capacity, end-to-end latency, steady-state cost, or exactly-once effects.
