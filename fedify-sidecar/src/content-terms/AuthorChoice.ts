/**
 * Whether a post's author lets an outside AI service read it. No one is asked for a public post of someone who says
 * no to that anywhere we can read it: #NoAI, #NoBots and the like (SEARCH_OPTOUT_TAGS) in their name or profile text,
 * noindex on an ActivityPub profile, or, on ATProto, hiding from people who aren't signed in.
 */
import type { ApReader, AppViewGet } from "../discovery/AccountConsent.js";
import { hasPublicSearchOptOut, textHasSearchOptOutTag } from "../utils/searchConsent.js";

const KEPT = 5000;
const KEPT_MS = 24 * 60 * 60 * 1000;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * An ActivityPub profile's answer: false when it carries one of the signs. Null when this isn't the author's whole
 * profile, such as the part some servers give out to anyone for the key in it, which has no inbox and no text.
 */
export function actorAllows(actor: unknown, author: string): boolean | null {
  const profile = record(actor);
  if (profile?.["id"] !== author || typeof profile["inbox"] !== "string") return null;
  // "indexable: false", which is Mastodon's default, is about search and not about this.
  return !hasPublicSearchOptOut(profile, { ignoreIndexable: true });
}

export class AuthorChoice {
  private readonly kept = new Map<string, { allows: boolean; until: number }>();

  constructor(private readonly deps: {
    ap: ApReader;
    appView: AppViewGet;
    /** The other addresses of one of our own users, who has one on each network. */
    alsoKnownAs?: (author: string) => Promise<string[]>;
    now?: () => number;
  }) {}

  /**
   * By actor URI or DID: a yes takes every profile the author has. Null when one can't be read, which is no yes.
   * `own`: what the author's own profile says, when it is known already. Never throws.
   */
  async allows(author: string, own: boolean | null = null): Promise<boolean | null> {
    const others = await Promise.resolve(this.deps.alsoKnownAs?.(author) ?? []).catch(() => null);
    if (!others) return null;
    const answers = await Promise.all([...new Set([author, ...others])].map((id) => (id === author && own !== null ? own : this.read(id))));
    return answers.includes(false) ? false : answers.includes(null) ? null : true;
  }

  private async read(author: string): Promise<boolean | null> {
    const now = (this.deps.now ?? Date.now)();
    const known = this.kept.get(author);
    if (known && known.until > now) return known.allows;
    const allows = await (author.startsWith("did:") ? this.readDid(author) : this.readActor(author)).catch(() => null);
    if (allows === null) return null;
    this.kept.delete(author);
    if (this.kept.size >= KEPT) this.kept.delete(this.kept.keys().next().value!);
    this.kept.set(author, { allows, until: now + KEPT_MS });
    return allows;
  }

  private async readDid(did: string): Promise<boolean | null> {
    const profile = record(await this.deps.appView("app.bsky.actor.getProfile", { actor: did }));
    if (profile?.["did"] !== did) return null;
    const labels = Array.isArray(profile["labels"]) ? profile["labels"].map((label) => record(label)?.["val"]) : [];
    return !labels.includes("!no-unauthenticated") &&
      !textHasSearchOptOutTag(profile["displayName"]) && !textHasSearchOptOutTag(profile["description"]);
  }

  private async readActor(uri: string): Promise<boolean | null> {
    const fetched = await this.deps.ap.fetch({ url: uri });
    return fetched.ok ? actorAllows(fetched.body, uri) : null;
  }
}
