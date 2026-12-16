# Local federation handler progress

The local queue poll monitor and the worker handler monitor answer different questions:

- A successful poll, even an empty read, shows that the broker responded.
- A dispatched but unsettled handler indicates local work in progress.
- A lane with no active work and no recent settlements can be idle; this is not an error by itself.

All four federation lanes expose aggregate, process-local observations at the existing health and metrics endpoints. Uninstantiated workers are represented as null in health and have no metric samples. An age is absent from metrics when no corresponding observation exists.

`active` counts unsettled handler invocations, excluding prefetched entries still waiting for concurrency capacity. `oldestActiveAgeMs` measures the oldest active invocation. `lastSettledAgeMs` measures time since any handler promise settled. Fulfilled and rejected counts are lifetime promise settlement counts, not business outcomes: fulfilled handlers may have acknowledged, parked, retried, or dead-lettered work. Continue using durable queue and delivery evidence for outcome accounting.

The monitor uses monotonic elapsed time, one timestamp per active invocation, and fixed lane/outcome dimensions. It retains no job IDs, actor IDs, destinations, payloads or exception messages. It runs no timer, performs no broker requests and makes no admission, retry, restart or readiness decision. Metrics reset on process restart. A single running handler can be legitimately slow; determine alert thresholds using hosted latency evidence rather than treating an age threshold as automatic proof of a failure.

Qualification includes concurrent out-of-order settlement and rejected promises plus the existing four-lane prefetched-entry shutdown and capacity fences. Hosted failure/recovery and sustained-load acceptance remain separate.
