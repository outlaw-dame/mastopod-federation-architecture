/**
 * Single atomic aggregate observation, independent of the ready stream.
 * Read-only commands only; no payload retrieval, key scan, or per-job labels.
 * The supplied time matches the process wall-clock used by promotion.
 */
export const DELAYED_OUTBOUND_SNAPSHOT_LUA = `
  local scheduled = redis.call('ZCARD', KEYS[1])
  local payloads = redis.call('HLEN', KEYS[2])
  local due = redis.call('ZCOUNT', KEYS[1], '-inf', ARGV[1])
  local oldestDueAgeMs = -1
  if due > 0 then
    local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
    oldestDueAgeMs = math.floor(math.max(0, tonumber(ARGV[1]) - tonumber(first[2])))
  end
  return {scheduled, payloads, due, oldestDueAgeMs}
`;

export interface DelayedOutboundSnapshot {
  scheduled: number;
  payloadEntries: number;
  due: number;
  oldestDueAgeMs: number | null;
}

export function parseDelayedOutboundSnapshot(raw: unknown): DelayedOutboundSnapshot {
  if (!Array.isArray(raw) || raw.length !== 4 || raw.some(value => typeof value !== "number" || !Number.isSafeInteger(value))) {
    throw new Error("Invalid delayed outbound snapshot");
  }
  const [scheduled, payloadEntries, due, age] = raw as [number, number, number, number];
  if (scheduled < 0 || payloadEntries < 0 || due < 0 || due > scheduled
      || (due === 0 ? age !== -1 : age < 0)) {
    throw new Error("Inconsistent delayed outbound snapshot");
  }
  return { scheduled, payloadEntries, due, oldestDueAgeMs: due === 0 ? null : age };
}

export function renderDelayedOutboundSnapshot(snapshot: DelayedOutboundSnapshot | null): string[] {
  if (snapshot === null) return [];
  const result = [
    "# HELP fedify_outbound_delayed_scheduled Number of jobs in the delayed schedule",
    "# TYPE fedify_outbound_delayed_scheduled gauge",
    `fedify_outbound_delayed_scheduled ${snapshot.scheduled}`,
    "# HELP fedify_outbound_delayed_payload_entries Number of entries in the delayed payload hash",
    "# TYPE fedify_outbound_delayed_payload_entries gauge",
    `fedify_outbound_delayed_payload_entries ${snapshot.payloadEntries}`,
    "# HELP fedify_outbound_delayed_due Number of scheduled jobs eligible for promotion",
    "# TYPE fedify_outbound_delayed_due gauge",
    `fedify_outbound_delayed_due ${snapshot.due}`,
    "# HELP fedify_outbound_delayed_count_mismatch Whether schedule and payload cardinalities differ",
    "# TYPE fedify_outbound_delayed_count_mismatch gauge",
    `fedify_outbound_delayed_count_mismatch ${snapshot.scheduled === snapshot.payloadEntries ? 0 : 1}`,
  ];
  if (snapshot.oldestDueAgeMs !== null) {
    result.push("# HELP fedify_outbound_delayed_oldest_due_age_seconds How long the oldest due schedule entry has been eligible",
      "# TYPE fedify_outbound_delayed_oldest_due_age_seconds gauge",
      `fedify_outbound_delayed_oldest_due_age_seconds ${snapshot.oldestDueAgeMs / 1000}`);
  }
  return result;
}
