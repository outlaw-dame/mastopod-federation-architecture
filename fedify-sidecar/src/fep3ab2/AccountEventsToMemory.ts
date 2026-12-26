/**
 * Tells Memory, Paper's app, that something of an account's own changed: its notifications, or its encrypted chat.
 * Memory keeps the word in the account's Durable Stream, which the account's open apps follow
 * (https://github.com/durable-streams/durable-streams).
 *
 * The Pod says so on the private realtime channel, for its own accounts. Only the account and the kind go on to Memory,
 * never the event's content. What Memory couldn't take waits here, once per account and kind, and is sent again.
 *
 * On when posts are passed on to Memory (AtIngressToMemory), to the same server with the same secret.
 * MEMORY_ACCOUNT_EVENTS=false turns it off.
 */
import type { MemoryApWebhookConfig } from "../delivery/memory-ap-webhook-config.js";
import type { FepPrivateRealtimeMessage } from "./contracts.js";
import { NOTIFICATIONS_TOPIC } from "./topics.js";

const INGRESS_PATH = "/at/webhook/ingress";
const TIMEOUT_MS = 10_000;
/** Events for the same account come in groups; one request then carries them. */
const GATHER_MS = 100;
const RETRY_FIRST_MS = 1_000;
const RETRY_MOST_MS = 30_000;
const MAX_BATCH = 500;
/** Past this the oldest are let go: their apps still read on a timer. */
const MAX_WAITING = 10_000;

type AccountChange = "activity" | "chat";
type AccountEvent = { account: string; what: AccountChange };
type Logger = {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
};

export class AccountEventsToMemory {
  private readonly waiting = new Map<string, AccountEvent>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sending: Promise<void> | null = null;
  private failures = 0;
  private stopped = false;

  constructor(
    private readonly url: string,
    private readonly secret: string,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Null when Memory isn't there to tell, or this is turned off. */
  static from(memoryAt: MemoryApWebhookConfig, env: NodeJS.ProcessEnv, logger: Logger, fetchImpl: typeof fetch = fetch): AccountEventsToMemory | null {
    if (!memoryAt.enabled || !memoryAt.url.endsWith(INGRESS_PATH) || env["MEMORY_ACCOUNT_EVENTS"]?.trim() === "false") return null;
    return new AccountEventsToMemory(`${memoryAt.url.slice(0, -INGRESS_PATH.length)}/at/webhook/account-events`, memoryAt.secret, logger, fetchImpl);
  }

  /** Never throws and never waits. */
  note(message: Pick<FepPrivateRealtimeMessage, "topic" | "principal" | "payload">): void {
    if (this.stopped || message.topic !== NOTIFICATIONS_TOPIC) return;
    const event: AccountEvent = { account: message.principal, what: message.payload["type"] === "chat" ? "chat" : "activity" };
    const key = `${event.what} ${event.account}`;
    if (this.waiting.size >= MAX_WAITING && !this.waiting.has(key)) this.waiting.delete(this.waiting.keys().next().value!);
    this.waiting.set(key, event);
    // While Memory is away, the retry's own timer sends it.
    this.schedule(GATHER_MS);
  }

  /** Sends what waits, up to the first batch Memory can't take, and stops. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.sending;
    this.failures = 0;
    while (this.waiting.size && !this.failures) await this.flush();
  }

  private schedule(ms: number): void {
    if (this.timer || this.sending) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.sending = this.flush().finally(() => {
        this.sending = null;
        if (this.waiting.size && !this.stopped) {
          this.schedule(this.failures ? Math.min(RETRY_FIRST_MS * 2 ** (this.failures - 1), RETRY_MOST_MS) : GATHER_MS);
        }
      });
    }, ms);
    this.timer.unref?.();
  }

  private async flush(): Promise<void> {
    const batch = [...this.waiting].slice(0, MAX_BATCH);
    // Taken out first, so that a change that comes in meanwhile is sent after this one.
    for (const [key] of batch) this.waiting.delete(key);
    let status: number | undefined;
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-secret": this.secret },
        body: JSON.stringify({ events: batch.map(([, event]) => event) }),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = response.status;
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) throw new Error(`Memory answered ${status}`);
      if (this.failures) this.logger.info("Memory takes account events again");
      this.failures = 0;
    } catch (error) {
      // Memory can't read these themselves: sending them again won't help.
      const refused = status === 400 || status === 413 || status === 422;
      if (!refused) {
        for (const [key, event] of batch) if (!this.waiting.has(key) && this.waiting.size < MAX_WAITING) this.waiting.set(key, event);
        this.failures++;
      }
      if (refused || this.failures === 1 || this.failures % 20 === 0) {
        this.logger.warn(refused ? "Memory refused account events; they are left out" : "Memory did not take account events; trying again", {
          status, events: batch.length, error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
