/**
 * Bound external ATProto Sync v1.1 raw payloads end-to-end.
 * Sync v1.1 caps the complete WebSocket frame at 5,000,000 bytes (decimal MB),
 * inclusive of CBOR framing. Base64 expands that to 6,666,668 bytes before
 * JSON metadata and Kafka overhead.
 * Keep large-message allowances scoped to the raw external firehose topic.
 */
export const AT_SYNC_MAX_FRAME_BYTES = 5_000_000;
export const AT_SYNC_RAW_MAX_EVENT_BYTES = 8 * 1024 * 1024;
export const AT_SYNC_RAW_TOPIC_MAX_MESSAGE_BYTES = 9 * 1024 * 1024;
export const AT_SYNC_RAW_FETCH_BYTES_PER_PARTITION = 10 * 1024 * 1024;
export const AT_SYNC_RAW_FETCH_BYTES = 16 * 1024 * 1024;

/** Shape limits for one decoded record: long-form articles nest lists, quotes and tables deeply. */
export const AT_RECORD_JSON_LIMITS = {
  maxDepth: 24,
  maxNodes: 20_000,
  maxArrayLength: 4_000,
  maxObjectKeys: 4_000,
} as const;
/**
 * Shape limits for a published event. It wraps one record in a few envelope
 * levels, so it has to allow more than the record limits: otherwise a record
 * that verified is dropped when it is published.
 */
export const AT_EVENT_JSON_LIMITS = {
  ...AT_RECORD_JSON_LIMITS,
  maxDepth: AT_RECORD_JSON_LIMITS.maxDepth + 8,
  maxNodes: AT_RECORD_JSON_LIMITS.maxNodes + 1_000,
} as const;
