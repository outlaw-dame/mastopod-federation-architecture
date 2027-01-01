/**
 * Starter packs and collections that match a set of interest hashtags, on both protocols.
 *
 * Candidates come from PackIndex (the words each public pack is about). They are ranked by how well they match (a
 * pack's topic counts most, then its hashtags, then words of its name and description), then by size and, on ATProto,
 * by how many people joined through it. Before a pack is suggested:
 *  - ATProto packs are read from the AppView (app.bsky.graph.getStarterPacks), which gives their current size and
 *    labels; a pack the AppView no longer has, or one labelled hidden, is left out;
 *  - the curator passes AccountConsentChecker (indexable on ActivityPub, or silent about it when the pack itself says
 *    it is discoverable, not hidden from logged-out viewers on
 *    ATProto, no no-indexing tag in their bio or pinned posts) and this server's moderation (domain blocks, subject
 *    rules). A curator who can't be checked in time is left out, not suggested unchecked.
 *  - ActivityPub packs are read again from their own server (at most once an hour each): a pack that has gone,
 *    turned private or undiscoverable, or changed curator is left out and taken out of the index, since a
 *    private Update or a followers-only Delete never reaches the firehose that fills it.
 *  - a pack for adults (labelled so, marked sensitive, or saying so itself) is given only when the caller asks for
 *    them, which it does for people who turned adult content on.
 * A cached answer is screened against this server's moderation again before it is returned.
 * The caller sends only words and whether adult packs may be among them: nothing about who asks. Members are not checked here: a pack is opened through its
 * origin with the viewer's blocks applied (the Pod's starter-pack view).
 */
import { isFedidevsPack, isListed } from "./FedidevsPack.js";
import { createHash } from "node:crypto";
import type { AccountConsentChecker, ApReader, AppViewGet, DiscoveryCache } from "./AccountConsent.js";
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import { saysAdult } from "./FeedDirectory.js";
import { packChangeFromDocument, packKey, packSearchTerms, type IndexedPack, type PackIndex } from "./PackIndex.js";
import { normalizeTags } from "./SuggestionService.js";

export const MAX_PACK_LIMIT = 30;
/** Packs read from the index for each tag. */
const PER_TERM = 60;
/** Packs read from the index at most, and checked at most. */
const MAX_CANDIDATES = 400;
const MAX_CHECKS = 60;
const MIN_MEMBERS = 3;
const APPVIEW_BATCH = 25;
const CONCURRENCY = 6;
const RESULT_TTL_SECONDS = 10 * 60;
const ORIGIN_CHECK_TTL_SECONDS = 60 * 60;
const ORIGIN_GONE_STATUSES = new Set([404, 410]);
/** Labels that keep a pack, or its curator, out of suggestions for everyone. */
const HIDDEN_LABELS = new Set(["!hide", "!takedown", "!warn", "graphic-media", "gore", "spam"]);
/** Labels that keep it from everyone who hasn't turned adult content on. */
const ADULT_LABELS = new Set(["porn", "sexual", "nudity"]);

export interface PackSuggestion {
  uri: string;
  protocol: "ap" | "at";
  curator: string;
  curatorHandle: string | null;
  name: string;
  description: string;
  members: number | null;
  joined: number | null;
  tags: string[];
}

interface Ranked {
  pack: IndexedPack;
  match: number;
  tags: string[];
  members: number | null;
  joined: number | null;
  handle: string | null;
  /** The pack's own server says `discoverable: true`. */
  stated: boolean;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** What a search found, and whether packs for adults matched it and were left out. */
export interface FoundPacks { packs: PackSuggestion[]; adultLeftOut: boolean }

function labelled(value: unknown, adult: boolean): boolean {
  if (!Array.isArray(value)) return false;
  return value.some((label) => {
    const val = record(label)?.["val"];
    return typeof val === "string" && (HIDDEN_LABELS.has(val) || (!adult && ADULT_LABELS.has(val)));
  });
}

/** Marked sensitive by its maker, or saying so itself: Bluesky has no way to mark a pack, so the words count, as for feeds. */
const forAdults = (pack: IndexedPack): boolean => pack.sensitive === true || saysAdult(`${pack.name}\n${pack.description}`);

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

export class PackSuggestions {
  constructor(private readonly deps: {
    index: PackIndex;
    appView: AppViewGet;
    /** The sidecar's remote fetch service (signed, domain blocks applied), to read ActivityPub packs again. */
    ap: ApReader;
    consent: AccountConsentChecker;
    cache: DiscoveryCache;
    screen?: ProfileScreen;
    budgetMs?: number;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /** `adult`: packs for adults may be among them. */
  async suggest(tags: string[], limit: number, adult = false): Promise<PackSuggestion[]> {
    return (await this.find(normalizeTags(tags), limit, false, adult)).packs;
  }

  /** Packs of every network that have all the words someone typed, best first, and whether packs for adults were left out. */
  search(query: string, limit: number, adult = false): Promise<FoundPacks> {
    return this.find(packSearchTerms(query), limit, true, adult);
  }

  private async find(wanted: string[], limit: number, every: boolean, adult: boolean): Promise<FoundPacks> {
    const size = Math.max(1, Math.min(MAX_PACK_LIMIT, Math.floor(limit) || 10));
    if (!wanted.length) return { packs: [], adultLeftOut: false };

    const key = `discovery:packs:v4:${createHash("sha256").update(`${size}${every ? " all" : ""}${adult ? " adult" : ""}\n${[...wanted].sort().join("\n")}`).digest("hex")}`;
    const hit = await this.deps.cache.get(key).catch(() => null);
    if (hit) {
      try {
        const cached = JSON.parse(hit) as FoundPacks;
        // Moderation as it stands now applies to a kept answer too.
        const refused = await Promise.all(cached.packs.map((pack) => screenRefuses(this.deps.screen, pack.curator, this.deps.logger)));
        return { ...cached, packs: cached.packs.filter((_pack, index) => !refused[index]) };
      } catch { /* rebuild */ }
    }
    const now = this.deps.now ?? Date.now;
    const deadline = now() + (this.deps.budgetMs ?? 6000);

    let adultLeftOut = false;
    const ranked: Ranked[] = [];
    for (const pack of await this.deps.index.candidates(wanted, PER_TERM, MAX_CANDIDATES)) {
      const matched = wanted.filter((tag) => (pack.terms[tag] ?? 0) > 0);
      if (!matched.length || (every && matched.length < wanted.length)) continue;
      // An ActivityPub pack is judged by what its own server says now (publicState), which may no longer be adult.
      if (!adult && pack.protocol === "at" && forAdults(pack)) {
        adultLeftOut = true;
        continue;
      }
      ranked.push({
        pack,
        match: matched.reduce((sum, tag) => sum + (pack.terms[tag] ?? 0), 0),
        tags: matched.slice(0, 10),
        members: pack.members,
        joined: null,
        handle: null,
        stated: false,
      });
    }
    ranked.sort((a, b) => b.match - a.match || b.pack.updatedAt - a.pack.updatedAt);
    const checked = ranked.slice(0, MAX_CHECKS);

    // ATProto packs as the AppView has them now: size, joins, labels. One that isn't there any more is left out.
    const atPacks = checked.filter((r) => r.pack.protocol === "at");
    const live = new Set<string>();
    for (let i = 0; i < atPacks.length && now() < deadline; i += APPVIEW_BATCH) {
      const batch = atPacks.slice(i, i + APPVIEW_BATCH);
      try {
        const body = record(await this.deps.appView("app.bsky.graph.getStarterPacks", { uris: batch.map((r) => r.pack.uri) }));
        for (const view of Array.isArray(body?.["starterPacks"]) ? body["starterPacks"] : []) {
          const v = record(view);
          const uri = v?.["uri"];
          const entry = batch.find((r) => r.pack.uri === uri);
          const creator = record(v?.["creator"]);
          if (!entry || !v || creator?.["did"] !== entry.pack.curator) continue;
          if (labelled(v["labels"], true) || labelled(creator?.["labels"], true)) continue;
          if (labelled(v["labels"], adult) || labelled(creator?.["labels"], adult)) {
            adultLeftOut = true;
            continue;
          }
          const list = record(v["list"]);
          entry.members = count(v["listItemCount"]) ?? count(list?.["listItemCount"]);
          entry.joined = count(v["joinedAllTimeCount"]);
          entry.handle = typeof creator?.["handle"] === "string" ? creator["handle"] : null;
          live.add(entry.pack.uri);
        }
      } catch (error) {
        this.deps.logger?.warn("discovery: starter packs could not be read from the AppView", { error: error instanceof Error ? error.message : String(error) });
      }
    }
    // ActivityPub packs as their own server has them now.
    const apPacks = checked.filter((r) => r.pack.protocol === "ap");
    let nextAp = 0;
    const apWorker = async () => {
      while (nextAp < apPacks.length && now() < deadline) {
        const entry = apPacks[nextAp++]!;
        const state = await this.publicState(entry);
        if (state === "public" || (state === "adult" && adult)) live.add(entry.pack.uri);
        else if (state === "adult") adultLeftOut = true;
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, apPacks.length) }, apWorker));
    const sized = checked.filter((r) => live.has(r.pack.uri) && (r.members === null || r.members >= MIN_MEMBERS));

    // The curator, checked once however many of their packs match. A pack stated as discoverable is asked about apart,
    // so what it allows never carries over to the curator's other packs.
    const askKey = (r: Ranked) => `${r.stated ? "stated" : "plain"} ${r.pack.curator}`;
    const curators = [...new Map(sized.map((r) => [askKey(r), r] as const)).entries()];
    const allowed = new Map<string, string | null>();
    let next = 0;
    const worker = async () => {
      while (next < curators.length && now() < deadline) {
        const [ask, { stated, pack: { curator, protocol } }] = curators[next++]!;
        try {
          if (await screenRefuses(this.deps.screen, curator, this.deps.logger)) continue;
          const answer = protocol === "ap" ? await this.deps.consent.checkActor(curator, { allowUnstated: stated }) : await this.deps.consent.checkDid(curator);
          if (answer.ok) allowed.set(ask, answer.account.handle);
        } catch {
          // Left out: a curator who can't be checked is not suggested unchecked.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, curators.length) }, worker));

    const result = sized
      .filter((r) => allowed.has(askKey(r)))
      .map((r) => ({ r, score: r.match * 10 + Math.log1p(r.members ?? 0) + 2 * Math.log1p(r.joined ?? 0) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, size)
      .map(({ r }): PackSuggestion => ({
        uri: r.pack.uri,
        protocol: r.pack.protocol,
        curator: r.pack.curator,
        curatorHandle: r.handle ?? allowed.get(askKey(r)) ?? null,
        name: r.pack.name,
        description: r.pack.description,
        members: r.members,
        joined: r.joined,
        tags: r.tags,
      }));
    const found = { packs: result, adultLeftOut };
    // Keep only a complete answer, so a slow first ask doesn't fix a short list for ten minutes.
    if (now() < deadline) await this.deps.cache.set(key, JSON.stringify(found), "EX", RESULT_TTL_SECONDS).catch(() => undefined);
    return found;
  }

  /**
   * Whether an ActivityPub pack is still public at its own server, read at most once an hour, and again once the pack
   * was updated here, so an older read never outweighs a newer change. One that is gone or no
   * longer public is taken out of the index; one that can't be read just now is left out of this answer only. "adult" is one
   * that is public and for adults by now.
   */
  private async publicState(entry: Ranked): Promise<"public" | "adult" | null> {
    const { pack } = entry;
    const key = `discovery:packcheck:v3:${packKey(pack.uri).slice("disc:pack:v1:".length)}:${pack.updatedAt}`;
    const kept = await this.deps.cache.get(key).catch(() => null);
    if (kept === "no") return null;
    if (kept) {
      const members = Number.parseInt(kept, 10);
      entry.stated = kept.includes("d");
      if (Number.isFinite(members) && members >= 0) entry.members = members;
      return kept.includes("s") ? "adult" : "public";
    }
    let answer: Awaited<ReturnType<ApReader["fetch"]>>;
    try {
      answer = await this.deps.ap.fetch({ url: pack.uri, accept: "application/activity+json" });
    } catch {
      return null;
    }
    if (!answer.ok) {
      if (ORIGIN_GONE_STATUSES.has(answer.status)) {
        await this.deps.index.remove(pack.uri, pack.curator).catch(() => undefined);
        await this.deps.cache.set(key, "no", "EX", ORIGIN_CHECK_TTL_SECONDS).catch(() => undefined);
      }
      return null;
    }
    let sameDocument = false;
    try {
      sameDocument = new URL(answer.finalUrl).href === new URL(pack.uri).href;
    } catch {
      sameDocument = false;
    }
    const listed = isFedidevsPack(pack.uri);
    // Fedidevs answers for a pack its maker took off the list, too.
    const still = listed && sameDocument ? await isListed(this.deps.ap, pack.uri).catch(() => null) : true;
    if (still === null) return null;
    const change = sameDocument && still ? packChangeFromDocument(answer.body, pack.curator, pack.updatedAt) : null;
    if (change?.kind !== "upsert" || change.pack.uri !== pack.uri) {
      await this.deps.index.remove(pack.uri, pack.curator).catch(() => undefined);
      await this.deps.cache.set(key, "no", "EX", ORIGIN_CHECK_TTL_SECONDS).catch(() => undefined);
      return null;
    }
    // There it counts everyone, here only who may be shown.
    if (listed) change.pack.members = pack.members;
    entry.members = change.pack.members;
    entry.stated = listed || record(answer.body)?.["discoverable"] === true;
    const now = change.pack;
    const adults = forAdults(now);
    entry.pack = now;
    // Its server need not have told us of a change.
    if (now.sensitive !== pack.sensitive || now.name !== pack.name || now.description !== pack.description) await this.deps.index.correct(now).catch(() => undefined);
    const found = `${change.pack.members ?? "-"}${entry.stated ? "d" : ""}${adults ? "s" : ""}`;
    await this.deps.cache.set(key, found, "EX", ORIGIN_CHECK_TTL_SECONDS).catch(() => undefined);
    return adults ? "adult" : "public";
  }
}
