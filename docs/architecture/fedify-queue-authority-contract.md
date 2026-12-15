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
