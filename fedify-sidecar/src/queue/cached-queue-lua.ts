import { createHash } from "node:crypto";
import type { createClient } from "redis";

type EvalClient = Pick<ReturnType<typeof createClient>, "eval" | "evalSha">;
type EvalOptions = { keys: string[]; arguments: string[] };

/**
 * Redis/Valkey use SHA-1 as a script identifier (not an integrity/security
 * boundary). Compute it once for the fixed script, not for every poll.
 * Retry ONLY a definitive NOSCRIPT response, which means no Lua ran.
 * An ambiguous socket/timeout failure may have applied the mutation.
 * Leave EVAL as the default until deployment permissions and workload
 * are qualified; this flag changes only transport, not script semantics.
 */
export function cachedQueueLua(script: string) {
  const sha = createHash("sha1").update(script).digest("hex");
  return async (client: EvalClient, options: EvalOptions) => {
    if (process.env["QUEUE_CACHED_LUA"] !== "true") return client.eval(script, options);
    try {
      return await client.evalSha(sha, options);
    } catch (error) {
      if (!(error instanceof Error) || !/^NOSCRIPT(?:\s|$)/.test(error.message)) throw error;
      return client.eval(script, options);
    }
  };
}
