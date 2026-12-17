# Queue metrics scrape behavior

The sidecar metrics route observes four pending counts, four ready-stream lengths (including assigned pending entries), and four dead-letter stream lengths. All twelve reads can use node-redis auto-pipelining in one batch. These are independent observations, not an atomic snapshot.

Concurrent HTTP scrapes using the same queue instance share a single in-flight read batch. When that batch settles, the next scrape reads fresh observations. No stale cache, extra polling timer, or new broker dependency is introduced. If any read fails, the batch rejects after its outstanding reads settle; it does not report fabricated zero values or start additional batches while a sibling read is still outstanding. This is not a broker deadline or a substitute for hosted capacity qualification.

Metrics reads no longer create a missing consumer group. A missing group causes a scrape failure, while the existing startup and consumer repair behaviors remain unchanged. Queue health and delivery readiness are not modified. Actual broker-roundtrip savings depend on the scrape overlap and transport; measure in staging before assigning resource or cost savings.
