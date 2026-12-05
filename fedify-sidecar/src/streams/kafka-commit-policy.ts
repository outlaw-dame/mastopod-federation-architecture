/**
 * Offset commit policy for consumers that resolve offsets by hand.
 *
 * KafkaJS only persists progress from `commitOffsetsIfNecessary()` when an
 * interval or a threshold is set: with `autoCommit: false` and neither, the
 * call is a no-op and the group never commits. A restarted or rebalanced
 * consumer then starts where `fromBeginning` says (the end of the topic by
 * default), skipping everything published while it was down.
 *
 * These values make each `commitOffsetsIfNecessary()` call commit the
 * offsets resolved so far once 100 messages or 5 seconds have passed. On a
 * crash at most that much is replayed, so handlers must stay idempotent.
 */
export const MANUAL_RESOLVE_COMMIT_POLICY = {
  autoCommit: false,
  autoCommitInterval: 5_000,
  autoCommitThreshold: 100,
} as const;
