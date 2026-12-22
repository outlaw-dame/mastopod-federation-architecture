import type { CanonicalIntent } from "../../canonical/CanonicalIntent.js";
import type { TranslationContext } from "../../ports/ProtocolBridgePorts.js";
import type { ProtocolTranslator } from "../../registry/TranslatorRegistry.js";
import { supportsPinActivity, translatePinActivity } from "./social.js";

/** Add/Remove on the actor's own featured collection (Mastodon-style pins). */
export class PinTranslator implements ProtocolTranslator<unknown> {
  public supports(input: unknown): boolean {
    return supportsPinActivity(input);
  }

  public async translate(input: unknown, ctx: TranslationContext): Promise<CanonicalIntent | null> {
    return translatePinActivity(input, ctx);
  }
}
