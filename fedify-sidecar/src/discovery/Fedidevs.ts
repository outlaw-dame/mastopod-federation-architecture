/**
 * Starter packs made on Fedidevs (https://fedidevs.com/starter-packs/, open source), which aren't on any fediverse
 * server and which nobody announces.
 *
 * Its robots.txt asks automated readers to stay out of addresses with a question mark. So only the first page of its
 * list is read, once a day, which has the 30 newest packs, and each pack at its own address. Packs found before are
 * read again in turn, AGAIN a day, so that one whose members left or went quiet doesn't stay in PackIndex.
 *
 * A pack there is an ActivityStreams Collection whose maker is an account on another server: Fedidevs knows it because
 * the maker signed in with it. That is believed of fedidevs.com alone, and only of what it answers itself
 * (FedidevsPack), never of an activity that names one of its packs.
 *
 * Its members were never asked, and can't be: Fedidevs has no approvals. So each is looked at on their own server
 * (ListedMembers) and only shown when they want to be found, don't turn away being put in collections, and posted in
 * the last ACTIVE_DAYS days. A pack counts with MIN_MEMBERS of those.
 */
import { createHash } from "node:crypto";
import { type AccountConsentChecker, type ApReader, type AppViewGet, asArray, type DiscoveryCache, readCollectionItems, record, sameOrigin } from "./AccountConsent.js";
import { didOfBridgedActor } from "./CrossNetwork.js";
import { FEDIDEVS as ORIGIN, isFedidevsPack, isListed } from "./FedidevsPack.js";
import { packChangeFromDocument, type PackChange } from "./PackIndex.js";
import { ACTIVE_DAYS, postedLately } from "./ServerCollections.js";
import { audienceIncludesPublic, hasPublicSearchOptOut } from "../utils/searchConsent.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A wish not to be found is heard within a day, as everywhere (AccountConsent). */
const MEMBER_SECONDS = 24 * 60 * 60;
/** One member at a time, so that a large server isn't asked more than once a second. */
const PAUSE_MS = 2000;
const MAX_MEMBERS = 150;
const MIN_MEMBERS = 3;
const AGAIN = 60;
const MAX_KNOWN = 600;
const KNOWN_KEY = "discovery:fedidevs:known:v1";
const KNOWN_SECONDS = 90 * 24 * 60 * 60;
// Someone whose server couldn't say isn't asked again for a while, so that a slow server doesn't use up the time for the
// rest of a pack each time it's opened.
const UNSURE_SECONDS = 60 * 60;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;

/** The packs a page of the list links to. Exported for tests. */
export function packsInPage(html: string): string[] {
  return [...new Set([...html.matchAll(/href="(\/s\/[^"?#]{1,300})"/gu)].map(([, path]) => `${ORIGIN}${path}`).filter(isFedidevsPack))];
}

function newest(times: unknown[]): string | null {
  const known = times.map((at) => (typeof at === "string" ? Date.parse(at) : NaN)).filter(Number.isFinite);
  return known.length ? new Date(Math.max(...known)).toISOString() : null;
}

/** Whether people a list names without asking them may be shown in it. */
export class ListedMembers {
  constructor(private readonly deps: {
    ap: ApReader;
    cache: DiscoveryCache;
    /** For bridged Bluesky accounts, whose bridge doesn't say when they last posted. Without it they stay unknown. */
    bluesky?: { consent: Pick<AccountConsentChecker, "checkDid">; appView: AppViewGet };
    now?: () => number;
  }) {}

  /** "unknown": their server couldn't say just now. */
  async check(uri: string): Promise<"ok" | "no" | "unknown"> {
    const key = `discovery:listedmember:v1:${createHash("sha256").update(uri).digest("hex")}`;
    const kept = await this.deps.cache.get(key).catch(() => null);
    if (kept === "ok" || kept === "no" || kept === "unknown") return kept;
    const verdict = await this.look(uri).catch(() => "unknown" as const);
    await this.deps.cache.set(key, verdict, "EX", verdict === "unknown" ? UNSURE_SECONDS : MEMBER_SECONDS).catch(() => undefined);
    return verdict;
  }

  /** Whether the answer is already known, so that asking costs nothing. */
  async known(uri: string): Promise<boolean> {
    return Boolean(await this.deps.cache.get(`discovery:listedmember:v1:${createHash("sha256").update(uri).digest("hex")}`).catch(() => null));
  }

  private async look(uri: string): Promise<"ok" | "no" | "unknown"> {
    if (!URL.canParse(uri) || new URL(uri).protocol !== "https:") return "no";
    const read = await this.deps.ap.fetch({ url: uri, accept: "application/activity+json" });
    if (!read.ok) return read.status === 404 || read.status === 410 ? "no" : "unknown";
    const actor = record(read.body);
    if (!actor || actor["id"] !== uri) return "no";
    // `indexable` is about finding someone's posts, and says nothing about being listed.
    if (actor["discoverable"] !== true || hasPublicSearchOptOut(actor, { ignoreIndexable: true })) return "no";
    // Mastodon 4.6: who may feature them without asking.
    const policy = record(record(actor["interactionPolicy"])?.["canFeature"]);
    if (policy && !audienceIncludesPublic(policy["automaticApproval"])) return "no";

    const did = didOfBridgedActor(uri);
    if (did) return this.lookOnBluesky(did);

    const name = actor["preferredUsername"];
    if (typeof name !== "string" || !name) return "no";
    // The actor doesn't say when someone last posted. Mastodon's API does, and most other servers have it too.
    const found = await this.deps.ap.fetch({ url: `${new URL(uri).origin}/api/v1/accounts/lookup?acct=${encodeURIComponent(name)}`, accept: "application/json" });
    const account = found.ok ? record(found.body) : null;
    if (account?.["uri"] !== undefined && account["uri"] !== uri) return "unknown";
    if (account?.["last_status_at"]) return this.lately(account["last_status_at"]);
    if (account?.["statuses_count"] === 0) return "no";
    // Pixelfed has the field and never fills it, and some servers have no such API: their newest public posts say it.
    if (typeof actor["outbox"] !== "string" || !sameOrigin(actor["outbox"], uri)) return "unknown";
    const outbox = await this.deps.ap.fetch({ url: actor["outbox"], accept: "application/activity+json" });
    if (!outbox.ok) return "unknown";
    const { items, complete } = await readCollectionItems(this.deps.ap, uri, outbox.body);
    const last = newest(items.map((item) => record(item)?.["published"] ?? record(record(item)?.["object"])?.["published"]));
    return last ? this.lately(last) : complete && !items.length ? "no" : "unknown";
  }

  private async lookOnBluesky(did: string): Promise<"ok" | "no" | "unknown"> {
    if (!this.deps.bluesky) return "unknown";
    const { consent, appView } = this.deps.bluesky;
    // Also says no for someone who hides from people who aren't signed in.
    const answer = await consent.checkDid(did);
    if (!answer.ok) return answer.reason === "unreadable" ? "unknown" : "no";
    const feed = record(await appView("app.bsky.feed.getAuthorFeed", { actor: did, limit: "5" }))?.["feed"];
    if (!Array.isArray(feed)) return "unknown";
    // A pinned post comes first whatever its age, so the newest of a few.
    const last = newest(feed.map((entry) => record(record(entry)?.["reason"])?.["indexedAt"] ?? record(record(entry)?.["post"])?.["indexedAt"]));
    return last ? this.lately(last) : "no";
  }

  private lately(at: unknown): "ok" | "no" {
    return postedLately({ last_status_at: at }, (this.deps.now ?? Date.now)()) ? "ok" : "no";
  }
}

/** Puts Fedidevs' newest packs in the index once a day, each after its members were looked at. */
export class FedidevsPacks {
  private timer: ReturnType<typeof setInterval> | null = null;
  private working: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly deps: {
    ap: ApReader;
    members: Pick<ListedMembers, "check" | "known">;
    index: { apply(change: PackChange): Promise<void> };
    cache: DiscoveryCache;
    isDomainBlocked?: (host: string) => Promise<boolean>;
    readPage?: (url: string) => Promise<string>;
    userAgent?: string;
    pauseMs?: number;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void; info?(message: string, meta?: Record<string, unknown>): void };
  }) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.round(), DAY_MS);
    this.timer.unref?.();
    void this.round();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopped = true;
  }

  /** Reads the list and its packs. A round still under way is the one waited for. Never throws. */
  round(): Promise<void> {
    this.working ??= this.read()
      .catch((error: unknown) => this.warn(error))
      .finally(() => {
        this.working = null;
      });
    return this.working;
  }

  private async read(): Promise<void> {
    if (await this.deps.isDomainBlocked?.(new URL(ORIGIN).host)) return;
    // The packs in the index with their makers, the longest unread first.
    const known = await this.known();
    let newest: string[] = [];
    try {
      newest = packsInPage(await (this.deps.readPage ?? ((url) => this.page(url)))(`${ORIGIN}/starter-packs/`));
    } catch (error) {
      this.warn(error);
    }
    const again = [...known.keys()].filter((uri) => !newest.includes(uri)).slice(0, AGAIN);
    const seen = { packs: newest.length, again: again.length, kept: 0, few: 0, gone: 0, failed: 0, members: 0, shown: 0 };
    for (const uri of [...newest, ...again]) {
      if (this.stopped) return;
      try {
        await this.pack(uri, known, !newest.includes(uri), seen);
      } catch (error) {
        seen.failed += 1;
        this.warn(error);
      }
      await this.deps.cache.set(KNOWN_KEY, JSON.stringify([...known].slice(-MAX_KNOWN)), "EX", KNOWN_SECONDS);
    }
    // Counts only, so that the list changing its form shows as no packs.
    this.deps.logger?.info?.("discovery: packs on Fedidevs", { ...seen, activeDays: ACTIVE_DAYS });
  }

  private async known(): Promise<Map<string, string>> {
    try {
      return new Map(JSON.parse((await this.deps.cache.get(KNOWN_KEY)) ?? "[]") as [string, string][]);
    } catch {
      return new Map();
    }
  }

  private async pack(uri: string, known: Map<string, string>, offPage: boolean, seen: { kept: number; few: number; gone: number; failed: number; members: number; shown: number }): Promise<void> {
    const before = known.get(uri);
    const takeOut = async (maker: string | undefined) => {
      known.delete(uri);
      if (maker) await this.deps.index.apply({ kind: "remove", uri, by: maker });
    };
    const answer = await this.deps.ap.fetch({ url: uri, accept: "application/activity+json" });
    const gone = !answer.ok && (answer.status === 404 || answer.status === 410);
    if (gone || (offPage && (await isListed(this.deps.ap, uri)) === false)) {
      seen.gone += 1;
      return takeOut(before);
    }
    const document = answer.ok ? record(answer.body) : null;
    const maker = document?.["attributedTo"];
    const change = document && document["id"] === uri && typeof maker === "string" ? packChangeFromDocument(document, maker, (this.deps.now ?? Date.now)()) : null;
    if (change?.kind !== "upsert") {
      seen.failed += 1;
      // Its turn is over all the same.
      if (before && known.delete(uri)) known.set(uri, before);
      return;
    }
    const people = [...new Set(asArray(document!["items"]).filter((item): item is string => typeof item === "string"))].slice(0, MAX_MEMBERS);
    let [shown, unsure] = [0, 0];
    for (const person of people) {
      if (this.stopped) return;
      const pause = !(await this.deps.members.known(person));
      const verdict = await this.deps.members.check(person);
      if (verdict === "ok") shown += 1;
      else if (verdict === "unknown") unsure += 1;
      if (pause) await new Promise((done) => setTimeout(done, this.deps.pauseMs ?? PAUSE_MS));
    }
    seen.members += people.length;
    seen.shown += shown;
    // Servers that were down for a moment are no reason to drop a pack that was fine: it waits for its next turn.
    if (shown < MIN_MEMBERS && shown + unsure >= MIN_MEMBERS && before) {
      known.delete(uri);
      known.set(uri, before);
      return;
    }
    if (shown < MIN_MEMBERS) {
      seen.few += 1;
      return takeOut(change.pack.curator);
    }
    seen.kept += 1;
    known.delete(uri);
    known.set(uri, change.pack.curator);
    await this.deps.index.apply({ kind: "upsert", pack: { ...change.pack, members: shown } });
  }

  private async page(url: string): Promise<string> {
    const response = await fetch(url, {
      headers: { accept: "text/html", "user-agent": this.deps.userAgent ?? "Fedify-Sidecar/5.0 (ActivityPods)" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
    const html = await response.text();
    if (html.length > MAX_PAGE_BYTES) throw new Error("answer too large");
    return html;
  }

  private warn(error: unknown): void {
    this.deps.logger?.warn("discovery: Fedidevs' packs could not be read", { error: error instanceof Error ? error.message : String(error) });
  }
}
