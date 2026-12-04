/**
 * Creates any missing Redpanda topics with the governed settings, then checks
 * them. Built into the production image (dist/ops/bootstrap-redpanda-topics.js)
 * so a platform can run it as a pre-deploy step; the TypeScript script in
 * scripts/ needs dev tooling the image does not carry. Safe to repeat.
 *
 * Settings: REDPANDA_BROKERS, REDPANDA_TOPIC_BOOTSTRAP_PROFILE
 * (development | staging | production), REDPANDA_TOPIC_BOOTSTRAP_RETRIES,
 * REDPANDA_TOPIC_BOOTSTRAP_RETRY_BASE_MS.
 */
import {
  bootstrapRedpandaTopics,
  resolveTopicGovernanceOptionsFromEnv,
  verifyRedpandaTopics,
} from "../streams/redpanda-topic-governance.js";

try {
  const options = resolveTopicGovernanceOptionsFromEnv();
  await bootstrapRedpandaTopics(options);
  await verifyRedpandaTopics(options);
  console.log(JSON.stringify({ ok: true, profile: options.profile, brokers: options.brokers }));
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
}
