/**
 * Collections announced to followers without saying who they are for. Mastodon's Add and Update of a collection carry
 * no audience at all, so they never count as public and never reach the search indexer. What the collection's own
 * server answers, without a signature from anyone in particular, decides: it is public there when it says it is
 * `discoverable`. An activity addressed to someone (followers only, say) is left alone.
 */
import type { ApReader, DiscoveryCache } from "./AccountConsent.js";
import { packChangeFromActivity, packChangeFromDocument, type PackChange } from "./PackIndex.js";

/** Several people here may follow the same curator, and each gets their own copy of the activity. */
const ONCE_SECONDS = 60;

const present = (value: unknown) => value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);

export class UnaddressedPacks {
  constructor(private readonly deps: {
    ap: ApReader;
    index: { apply(change: PackChange): Promise<void> };
    cache: DiscoveryCache;
    now?: () => number;
  }) {}

  /** `activity` is verified: `actor` sent it. */
  async observe(activity: Record<string, unknown>, actor: string): Promise<void> {
    if (["to", "cc", "bto", "bcc", "audience"].some((field) => present(activity[field]))) return;
    const now = (this.deps.now ?? Date.now)();
    const type = activity["type"];
    if (type === "Remove" || type === "Delete") {
      const change = packChangeFromActivity({ ...activity, actor }, now);
      if (change) await this.deps.index.apply(change);
      return;
    }
    if (type !== "Add" && type !== "Create" && type !== "Update") return;
    const object = activity["object"] as Record<string, unknown> | null;
    if (!object || typeof object !== "object" || ![object["type"]].flat().includes("FeaturedCollection")) return;
    const id = object["id"];
    if (typeof id !== "string" || !URL.canParse(id) || new URL(id).origin !== new URL(actor).origin) return;

    const key = `discovery:unaddressedpack:v1:${id}`;
    if (type !== "Update" && await this.deps.cache.get(key).catch(() => null)) return;
    await this.deps.cache.set(key, "1", "EX", ONCE_SECONDS).catch(() => undefined);
    const answer = await this.deps.ap.fetch({ url: id, accept: "application/activity+json", bypassCache: true });
    if (!answer.ok) return;
    const document = answer.body as Record<string, unknown> | null;
    if (document?.["id"] !== id) return;
    const change = document["discoverable"] === true
      ? packChangeFromDocument(document, actor, now)
      : { kind: "remove" as const, uri: id, by: actor };
    if (change) await this.deps.index.apply(change);
  }
}
