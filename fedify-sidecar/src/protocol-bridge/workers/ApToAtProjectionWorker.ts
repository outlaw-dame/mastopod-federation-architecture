import type { CanonicalIntent } from "../canonical/CanonicalIntent.js";
import type { CanonicalIntentPublisher } from "../canonical/CanonicalIntentPublisher.js";
import type {
  AtProjectionCommand,
  AtprotoWritePort,
  PolicyPort,
  ProjectionContext,
  ProjectionLedgerPort,
  RetryPolicy,
  TranslationContext,
} from "../ports/ProtocolBridgePorts.js";
import { ProjectorRegistry } from "../registry/ProjectorRegistry.js";
import { TranslatorRegistry } from "../registry/TranslatorRegistry.js";
import { DefaultRetryClassifier, withRetry } from "./Retry.js";
import type { ProtocolBridgeLogger } from "../runtime/ProtocolBridgeRuntime.js";

const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 5,
  baseDelayMs: 250,
  maxDelayMs: 5_000,
  jitter: "full",
};

export class ApToAtProjectionWorker {
  private readonly retryClassifier = new DefaultRetryClassifier();

  public constructor(
    private readonly translators: TranslatorRegistry<unknown>,
    private readonly projectors: ProjectorRegistry<AtProjectionCommand>,
    private readonly policy: PolicyPort,
    private readonly ledger: ProjectionLedgerPort,
    private readonly writePort: AtprotoWritePort,
    private readonly projectionContext: ProjectionContext,
    private readonly retryPolicy: RetryPolicy = DEFAULT_RETRY_POLICY,
    private readonly canonicalPublisher?: CanonicalIntentPublisher,
    private readonly logger?: ProtocolBridgeLogger,
  ) {}

  public async process(event: unknown, translationContext: TranslationContext): Promise<CanonicalIntent | null> {
    try {
      return await this.processInner(event, translationContext);
    } catch (error) {
      this.report("failed", event, undefined, { error: error instanceof Error ? error.message.slice(0, 300) : String(error) });
      throw error;
    }
  }

  /**
   * One line per activity the bridge looks at, saying what became of it. Ids
   * and types only, never content, so a skipped activity can be traced.
   */
  private report(
    outcome: string,
    event: unknown,
    intent?: CanonicalIntent,
    extra: Record<string, unknown> = {},
  ): void {
    if (!this.logger) return;
    const activity = event && typeof event === "object" && !Array.isArray(event) ? (event as Record<string, unknown>) : {};
    const object = activity["object"];
    const typeOf = (value: unknown): unknown =>
      typeof value === "string" || Array.isArray(value) ? value : undefined;
    this.logger.info("AP to ATProto projection outcome", {
      outcome,
      activityId: typeof activity["id"] === "string" ? activity["id"] : undefined,
      activityType: typeOf(activity["type"]),
      objectType: object && typeof object === "object" && !Array.isArray(object)
        ? typeOf((object as Record<string, unknown>)["type"]) ?? "untyped"
        : typeof object === "string" ? "uri" : undefined,
      intentKind: intent?.kind,
      ...extra,
    });
  }

  private async processInner(event: unknown, translationContext: TranslationContext): Promise<CanonicalIntent | null> {
    const intent = await this.translators.translate(event, translationContext);
    if (!intent) {
      this.report("not-translated", event);
      return null;
    }

    if (intent.provenance.projectionMode === "mirrored" && intent.provenance.originProtocol === "atproto") {
      this.report("skipped-mirrored-from-atproto", event, intent);
      return intent;
    }

    // Publish to canonical.v1 before projection — captures intent even if
    // projection fails. Fault-isolated: errors are logged but not rethrown.
    if (this.canonicalPublisher) {
      await this.canonicalPublisher.publish(intent).catch(() => undefined);
    }

    const record = await this.ledger.get(intent.canonicalIntentId);
    if (record?.projectedToAtproto) {
      this.report("already-projected", event, intent);
      return intent;
    }

    const policyResult = await this.policy.evaluate(intent);
    if (!policyResult.allowed) {
      this.report("policy-denied", event, intent, { reason: policyResult.reason });
      return intent;
    }

    const effectiveIntent = mergePolicyWarnings(intent, policyResult.warnings);
    const projection = await this.projectors.project(effectiveIntent, this.projectionContext);
    if (projection.kind === "unsupported") {
      this.report("unsupported", event, effectiveIntent, { reason: projection.reason });
      return effectiveIntent;
    }
    if (projection.kind === "error") {
      throw new Error(`${projection.code}: ${projection.message}`);
    }

    await withRetry(() => this.writePort.apply(projection.commands), this.retryPolicy, this.retryClassifier);
    await this.ledger.markProjected(intent.canonicalIntentId, intent.sourceProtocol, "atproto");
    this.report("projected", event, effectiveIntent, { commands: projection.commands.length });
    return effectiveIntent;
  }
}

function mergePolicyWarnings(intent: CanonicalIntent, warnings: CanonicalIntent["warnings"] | undefined): CanonicalIntent {
  if (!warnings || warnings.length === 0) {
    return intent;
  }
  return {
    ...intent,
    warnings: [...intent.warnings, ...warnings],
  };
}
