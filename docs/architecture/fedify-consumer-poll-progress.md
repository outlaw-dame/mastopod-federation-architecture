# Local federation consumer progress diagnostics

Scope: process-local observation of the existing four Valkey/Redis Streams
readers. This does not add broker traffic, a worker restart policy, a queue
authority or a readiness dependency. `/health` reports fixed-lane diagnostics
without asking the broker; readiness/admission semantics unchanged.

- `starting`: worker launch requested, before the first broker poll.
- `polling`: XAUTOCLAIM or XREADGROUP in progress. A successful empty
  response is still broker progress. A claim exceeding 30 seconds, or a
  bounded read exceeding max(30 seconds, three configured blocking-read
  durations), is flagged as a stalled poll. An indefinite read has no
  bounded-read deadline.
- `between-polls`: successful response, possibly dispatching/parking or
  waiting for capacity. Long age is informational, not evidence of a hung
  business handler.
- `poll-error`: most recent poll rejected; failure count remains available
  after recovery. Error payloads and queue contents are not exposed.
- `disabled`, `not-started`, `stopped`: do not imply remote fleet health.

Metrics: fedify_queue_consumer_poll_stalled, phase_age_seconds (fixed phase
label), failed_polls (since queue connection), last_successful_poll_age_seconds
(omitted until observed), all prefixed fedify_queue_consumer_. Scraping the
existing /metrics endpoint still depends on existing broker queries; /health
can independently expose the local observation.

Use these observations alongside pending age, queue backlog, completed
delivery rates, retry/DLQ and per-handler latency. Do not fail readiness,
force restarts or declare a healthy remote worker fleet from these indicators
alone. Next gate: real-broker interruption and in-flight business-handler
progress evidence before selecting a restart/admission threshold.
