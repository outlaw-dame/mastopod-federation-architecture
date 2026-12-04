/**
 * purge-external-at-sessions
 *
 * One-off cleanup after retiring linked ATProto accounts. The sidecar used to
 * keep the upstream (outside PDS) session of each linked account, encrypted,
 * under Redis keys `at:external:session:<local-jti>`. Nothing reads those keys
 * any more; this script removes them.
 *
 * It walks the keyspace with SCAN (never KEYS) so it does not block Redis.
 *
 * Usage:
 *   npm run maintenance:purge-external-at-sessions               # dry run: count only
 *   npm run maintenance:purge-external-at-sessions -- --confirm  # delete
 *
 * Env:
 *   REDIS_URL            — default: redis://localhost:6379 (same as the sidecar)
 *   PURGE_SCAN_COUNT     — SCAN COUNT hint per round trip (default: 500)
 *
 * Run it after the backend detach has turned the remaining external bindings
 * back into local managed ones (or at any time: the keys are dead either way).
 */

import { Redis } from "ioredis";

const KEY_PREFIX = "at:external:session:";
const MATCH = `${KEY_PREFIX}*`;

function parseArgs(argv: string[]): { confirm: boolean } {
  let confirm = false;
  for (const arg of argv) {
    if (arg === "--confirm") confirm = true;
    else if (arg === "--dry-run") confirm = false;
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: purge-external-at-sessions [--dry-run | --confirm]");
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (argv.includes("--confirm") && argv.includes("--dry-run")) {
    console.error("Pass either --dry-run or --confirm, not both");
    process.exit(2);
  }
  return { confirm };
}

function scanCount(): number {
  const raw = Number.parseInt(process.env["PURGE_SCAN_COUNT"] ?? "500", 10);
  return Number.isSafeInteger(raw) && raw > 0 && raw <= 10_000 ? raw : 500;
}

async function main(): Promise<void> {
  const { confirm } = parseArgs(process.argv.slice(2));
  const redisUrl = process.env["REDIS_URL"] ?? "redis://localhost:6379";
  const count = scanCount();
  const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 3 });
  // Report connection failures once through the normal error path instead of ioredis' unhandled-error log.
  redis.on('error', () => {});

  let matched = 0;
  let deleted = 0;
  try {
    await redis.connect();
    let cursor = "0";
    do {
      const [next, keys] = await redis.scan(cursor, "MATCH", MATCH, "COUNT", count);
      cursor = next;
      // Belt and braces: MATCH is a glob, so re-check the literal prefix.
      const batch = keys.filter((key) => key.startsWith(KEY_PREFIX));
      matched += batch.length;
      if (confirm && batch.length > 0) {
        // UNLINK frees memory off the main thread; same semantics as DEL.
        deleted += await redis.unlink(...batch);
      }
    } while (cursor !== "0");
  } finally {
    redis.disconnect();
  }

  if (confirm) {
    console.log(`Deleted ${deleted} of ${matched} key(s) matching ${MATCH}`);
  } else {
    console.log(`Dry run: ${matched} key(s) match ${MATCH}. Re-run with --confirm to delete them.`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
