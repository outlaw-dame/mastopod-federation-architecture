/**
 * Loops creators this server follows, so their new videos come straight to it for Clips.
 *
 * Loops' relay feed only carries posts that reached a Mastodon server the relay reads, and Loops gives other servers no
 * list of an account's older videos. Following is how a server gets new ones.
 *
 * Who: those already on the list. New ones are found only where Loops' starter kits may be read (LoopsKits, off by
 * default): members of its popular kits, who agreed to be in them; those in most kits first. Never one
 * whose profile has a no-indexing tag, that approves its followers by hand, or that moderation here refuses. Loops tells a
 * creator about each new follower, so the list is steady: whoever is on it stays until they opt out, are gone or are
 * blocked, and only free places are filled.
 */
import { asArray, httpsUrl, record, sameOrigin, type ApReader, type DiscoveryCache } from "./AccountConsent.js";
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import type { LoopsKits } from "./LoopsKits.js";
import { MAX_POPULAR_KITS } from "./LoopsKits.js";
import { hasPublicSearchOptOut } from "../utils/searchConsent.js";

export const DEFAULT_MAX_CREATORS = 40;
/** The most that can be set: a day's reads (24 kits and two profiles for each place) stay well within a minute's allowance. */
export const MAX_CREATORS = 80;
const KEY = "discovery:loops-creators:v1";
const KEEP_SECONDS = 365 * 24 * 60 * 60;
/** Shorter than the day between two follow passes. */
const FRESH_MS = 20 * 60 * 60 * 1000;
/** New accounts looked at in one go: this many for each free place, and never fewer than MIN_CHECKED. */
const CHECKED_PER_PLACE = 2;
const MIN_CHECKED = 20;
/** One that isn't to be followed is looked at again after this long, so that it doesn't keep those after it waiting. */
const PASSED_OVER_MS = 30 * 24 * 60 * 60 * 1000;
const CONCURRENCY = 4;

export interface FollowedAccount {
  uri: string;
  inbox: string;
}

interface Kept {
  at: number;
  accounts: FollowedAccount[];
  /** Accounts found not to be followed, and when. */
  passedOver?: Record<string, number>;
}

/** The members a starter kit lists on its own server. Exported for tests. */
export function membersOf(kit: unknown, kitUri: string): string[] {
  const body = record(kit);
  if (body?.["id"] !== kitUri) return [];
  return asArray(body["orderedItems"] ?? body["items"]).flatMap((item) => {
    const uri = httpsUrl(record(item)?.["featuredObject"]);
    return uri && sameOrigin(uri, kitUri) ? [uri] : [];
  });
}

export class LoopsCreators {
  constructor(private readonly deps: {
    /** Null when Loops' list of kits isn't to be read: nobody new is looked for, and whoever is on the list stays. */
    kits: Pick<LoopsKits, "list"> | null;
    ap: ApReader;
    cache: DiscoveryCache;
    screen?: ProfileScreen;
    max?: number;
    now?: () => number;
    logger?: { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /** The accounts to follow now. Throws when the kept list can't be read: that must not look like an empty one. */
  async list(): Promise<FollowedAccount[]> {
    const raw = await this.deps.cache.get(KEY);
    const kept: Kept = raw ? JSON.parse(raw) as Kept : { at: 0, accounts: [] };
    let accounts = kept.accounts;
    if (this.now() - kept.at >= FRESH_MS) {
      const next = await this.refreshed(kept);
      accounts = next.accounts;
      await this.deps.cache.set(KEY, JSON.stringify(next), "EX", KEEP_SECONDS);
    }
    // Moderation as it stands now.
    const refused = await Promise.all(accounts.map(({ uri }) => screenRefuses(this.deps.screen, uri, this.deps.logger)));
    return accounts.filter((_, index) => !refused[index]);
  }

  private async refreshed(kept: Kept): Promise<Kept> {
    const at = this.now();
    const passedOver = Object.fromEntries(Object.entries(kept.passedOver ?? {}).filter(([, since]) => at - since < PASSED_OVER_MS));
    const max = this.deps.max ?? DEFAULT_MAX_CREATORS;
    const again = await this.each(kept.accounts.slice(0, max), async (account) => {
      // One that moderation refuses now gives up its place.
      if (await screenRefuses(this.deps.screen, account.uri, this.deps.logger)) return null;
      const read = await this.read(account.uri);
      return read === "unreadable" ? account : read;
    });
    const staying = again.filter((account): account is FollowedAccount => account !== null);
    const free = max - staying.length;
    if (free <= 0) return { at, accounts: staying, passedOver };
    const known = new Set([...kept.accounts.map(({ uri }) => uri), ...Object.keys(passedOver)]);
    const candidates = (await this.candidates()).filter((uri) => !known.has(uri)).slice(0, Math.max(MIN_CHECKED, free * CHECKED_PER_PLACE));
    const read = await this.each(candidates, async (uri) =>
      await screenRefuses(this.deps.screen, uri, this.deps.logger) ? null : this.read(uri));
    read.forEach((account, index) => { if (account === null) passedOver[candidates[index]!] = at; });
    const added = read.filter((account): account is FollowedAccount => account !== null && account !== "unreadable").slice(0, free);
    this.deps.logger?.info?.("discovery: Loops creators to follow read", { staying: staying.length, candidates: candidates.length, added: added.length });
    return { at, accounts: [...staying, ...added], passedOver };
  }

  /** Kit members, those in most kits first, then in the kits' own order. */
  private async candidates(): Promise<string[]> {
    if (!this.deps.kits) return [];
    try {
      const kits = await this.deps.kits.list(MAX_POPULAR_KITS);
      const members = await this.each(kits, async ({ uri }) => {
        const answer = await this.deps.ap.fetch({ url: uri, accept: "application/activity+json" }).catch(() => null);
        return answer?.ok ? membersOf(answer.body, uri) : [];
      });
      const times = new Map<string, number>();
      for (const kit of members) for (const uri of new Set(kit)) times.set(uri, (times.get(uri) ?? 0) + 1);
      return [...times].sort((a, b) => b[1] - a[1]).map(([uri]) => uri);
    } catch (error) {
      this.deps.logger?.warn("discovery: Loops creators could not be read", { error: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }

  /** An account as it stands: null when it isn't one to follow. */
  private async read(uri: string): Promise<FollowedAccount | null | "unreadable"> {
    const answer = await this.deps.ap.fetch({ url: uri, accept: "application/activity+json" }).catch(() => null);
    if (!answer) return "unreadable";
    if (!answer.ok) return answer.status === 404 || answer.status === 410 ? null : "unreadable";
    const actor = record(answer.body);
    const inbox = httpsUrl(actor?.["inbox"]);
    if (!actor || actor["id"] !== uri || actor["type"] !== "Person" || !inbox || !sameOrigin(inbox, uri)) return null;
    if (actor["manuallyApprovesFollowers"] === true || actor["movedTo"] || hasPublicSearchOptOut(actor)) return null;
    return { uri, inbox };
  }

  private async each<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]!);
      }
    }));
    return results;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
