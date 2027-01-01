/**
 * Search for people across every network an app can follow into.
 *
 * Relays send events and can't be searched, so names and handles are looked up
 * where someone keeps an index:
 *  - ATProto: outside indexes of the whole network, asked together so no single
 *    company decides who can be found. By default the community typeahead index
 *    (typeahead.waow.tech, open source, built from the relay firehose and the
 *    PLC directory, so it holds accounts on every PDS) and Bluesky's AppView.
 *  - The fediverse: the public account search of a large Mastodon server
 *    (mastodon.social by default), our own author index, which holds only authors
 *    whose server sent us a profile change, and FediDB's popular accounts. A full
 *    @user@host address is looked up on its host.
 *
 * The two networks are ranked apart and then alternated, so the larger one does
 * not push the other out. Accounts found by a word pass the same consent check
 * as suggestions. An account asked for by its exact address does not: typing
 * the address is not discovery, and its profile opens that way anyway. This
 * server's moderation applies to both.
 *
 * Outside indexes see the search words and this server's address, never who asks.
 */
import { createHash } from "node:crypto";
import {
  asArray,
  DID_PATTERN,
  httpsUrl,
  networkTotals,
  record,
  shownByNetwork,
  type AccountConsentChecker,
  type ApReader,
  type AppViewGet,
  type ConsentAnswer,
  type DiscoveryCache,
} from "./AccountConsent.js";
import { onePerPerson } from "./CrossNetwork.js";
import { screenRefuses, type AccountProfile, type AccountProfiles, type ProfileScreen } from "./AccountProfiles.js";
import { selfLink } from "./AccountAddress.js";
import { actorFromWebfinger, type PopularAccounts } from "./PopularAccounts.js";
import type { ContentSearch } from "./SuggestionService.js";

export const MAX_PEOPLE_LIMIT = 25;
export const MAX_QUERY_LENGTH = 100;
const RESULT_TTL_SECONDS = 10 * 60;
const CHECK_CONCURRENCY = 8;
const MAX_JSON_BYTES = 1024 * 1024;
const SOURCE_TIMEOUT_MS = 2500;
/** After this long, this many accounts are enough to answer with. The rest of the search goes on. */
const SOON_MS = 700;
/** After this long, the accounts found by then are checked without waiting for the other sources. */
const FIRST_LOOK_MS = 350;
const ENOUGH = 5;
const POPULAR_MATCHES = 3;
const ACCT = /^@?([a-zA-Z0-9_.-]{1,100})@([a-zA-Z0-9.-]{1,253}\.[a-zA-Z]{2,63})$/u;
const AT_HANDLE = /^@?((?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)$/u;
/** Accounts carrying one of these moderation labels are left out of results found by a word. */
const HIDDEN_LABELS = new Set(["!hide", "!takedown", "!suspend", "spam", "impersonation", "scam"]);

export interface FoundPerson {
  protocol: "ap" | "at";
  actorUri: string | null;
  did: string | null;
  handle: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  summary: string | null;
  /** A group or community rather than a person. */
  group?: true;
  /** The account whose full address was typed. */
  exact: boolean;
}

export interface PeopleSearchResult {
  accounts: FoundPerson[];
  /** True when a source didn't answer, so there may be more people than these. */
  partial: boolean;
}

export class PeopleSearchUnavailableError extends Error {
  constructor() {
    super("No people search source answered");
    this.name = "PeopleSearchUnavailableError";
  }
}

export interface AtActorLead { did: string; labels: string[] }

/** An index of ATProto accounts that answers searchActors. */
export interface AtActorSource {
  readonly name: string;
  search(query: string, limit: number): Promise<AtActorLead[]>;
}

/** A fediverse server that can be asked for accounts by name; it answers with actor addresses. */
export interface ApActorSource {
  readonly name: string;
  search(query: string, limit: number): Promise<string[]>;
}

/** The search words as sent and cached: one line, trimmed, at most 100 characters. Null when too short to search. */
export function normalizePeopleQuery(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const query = value.normalize("NFKC").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  const length = [...query].length;
  return length >= 2 && length <= MAX_QUERY_LENGTH ? query : null;
}

/** searchActors output to leads, in the order given. Exported for tests. */
export function parseActors(body: unknown): AtActorLead[] {
  const leads: AtActorLead[] = [];
  const seen = new Set<string>();
  for (const raw of asArray(record(body)?.["actors"])) {
    const actor = record(raw);
    const did = actor?.["did"];
    if (typeof did !== "string" || !DID_PATTERN.test(did) || seen.has(did)) continue;
    seen.add(did);
    // A label with neg set takes an earlier one back.
    const labels = asArray(actor!["labels"]).map(record)
      .filter((label) => label && label["neg"] !== true && typeof label["val"] === "string")
      .map((label) => label!["val"] as string);
    leads.push({ did, labels });
  }
  return leads;
}

/**
 * Mastodon's account search output to actor addresses, in the order given.
 * Accounts whose server says they don't want to be found are dropped here, which
 * saves reading them; the consent check still decides on the rest. Exported for tests.
 */
export function parseMastodonAccounts(body: unknown): string[] {
  const actors = asArray(record(body)?.["accounts"]).flatMap((raw) => {
    const account = record(raw);
    const uri = httpsUrl(account?.["uri"]);
    if (!account || !uri || account["moved"]) return [];
    if (account["discoverable"] === false || account["indexable"] === false) return [];
    return account["limited"] === true || account["suspended"] === true ? [] : [uri];
  });
  return [...new Set(actors)];
}

interface HttpSourceOptions {
  name: string;
  /** The full method address, e.g. https://public.api.bsky.app/xrpc/app.bsky.actor.searchActors */
  url: string;
  perMinute: number;
  userAgent: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * A people search address over HTTPS. It keeps under the service's own rate
 * limit and, when told to slow down or when it fails, is left alone for a while
 * instead of holding up every search.
 */
abstract class HttpActorSource<Lead> {
  /** What is asked for besides the words and the limit. */
  protected readonly extraParams: Record<string, string> = {};
  protected abstract parse(body: unknown): Lead[];

  readonly name: string;
  private readonly url: URL;
  private pausedUntil = 0;
  private windowStart = 0;
  private used = 0;

  constructor(private readonly options: HttpSourceOptions) {
    this.name = options.name;
    this.url = new URL(options.url);
    if (this.url.protocol !== "https:" || this.url.username || this.url.password || this.url.search || this.url.hash) {
      throw new Error(`People search source ${options.name} must be a plain https address`);
    }
  }

  async search(query: string, limit: number): Promise<Lead[]> {
    const now = (this.options.now ?? Date.now)();
    if (now < this.pausedUntil) throw new Error("paused");
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now;
      this.used = 0;
    }
    if (this.used >= this.options.perMinute) throw new Error("over our own rate limit");
    this.used += 1;

    const url = new URL(this.url);
    url.searchParams.set("q", query);
    url.searchParams.set("limit", String(limit));
    for (const [key, value] of Object.entries(this.extraParams)) url.searchParams.set(key, value);
    let response: Response;
    try {
      response = await (this.options.fetchImpl ?? fetch)(url, {
        headers: { accept: "application/json", "user-agent": this.options.userAgent },
        redirect: "error",
        signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
      });
    } catch (error) {
      this.pausedUntil = now + 10_000;
      throw error;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 429 || response.status >= 500 || response.status === 401 || response.status === 403) {
        const asked = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
        const seconds = Number.isFinite(asked) && asked > 0 ? asked : response.status === 429 ? 60 : 30;
        this.pausedUntil = now + Math.min(seconds, 600) * 1000;
      }
      throw new Error(`HTTP ${response.status}`);
    }
    return this.parse(JSON.parse(await readCapped(response)));
  }
}

/** An index of ATProto accounts, over searchActors. */
export class HttpAtActorSource extends HttpActorSource<AtActorLead> implements AtActorSource {
  protected parse(body: unknown): AtActorLead[] {
    return parseActors(body);
  }
}

/** A Mastodon server's public account search, which needs no token since Mastodon 4.0. */
export class MastodonActorSource extends HttpActorSource<string> implements ApActorSource {
  protected override readonly extraParams = { type: "accounts" };
  protected parse(body: unknown): string[] {
    return parseMastodonAccounts(body);
  }
}

async function readCapped(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  const reader = response.body?.getReader();
  let size = 0;
  for (let part = await reader?.read(); reader && part && !part.done; part = await reader.read()) {
    size += part.value.byteLength;
    if (size > MAX_JSON_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("answer too large");
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * One list from several rankings (reciprocal rank fusion): an account several
 * sources rank highly comes first. Exported for tests.
 */
export function fuseRankings(rankings: string[][]): string[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((id, index) => scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + index)));
  }
  return [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

/** Takes from each list in turn until all are used up. */
export function alternate<T>(...lists: T[][]): T[] {
  const out: T[] = [];
  for (let i = 0; i < Math.max(0, ...lists.map((list) => list.length)); i++) {
    for (const list of lists) if (i < list.length) out.push(list[i]!);
  }
  return out;
}

/** A full fediverse address, an ATProto handle or a DID, rather than words. */
const typesAddress = (query: string) => ACCT.test(query) || AT_HANDLE.test(query) || DID_PATTERN.test(query);

/** Whom to check, best first: the networks in turn, without accounts under a hiding label. */
function rank(atLeads: AtActorLead[][], fediverse: string[][], popular: string[] = []): string[] {
  const hidden = new Set(atLeads.flat().filter((lead) => lead.labels.some((label) => HIDDEN_LABELS.has(label))).map((lead) => lead.did));
  return alternate(
    fuseRankings(atLeads.map((leads) => leads.map((lead) => lead.did))).filter((did) => !hidden.has(did)),
    [...new Set([...popular, ...fuseRankings(fediverse)])],
  );
}

export class PeopleSearch {
  /** Searches under way, by key. */
  private readonly running = new Map<string, Promise<PeopleSearchResult>>();

  constructor(private readonly deps: {
    sources: AtActorSource[];
    /** Fediverse servers asked for accounts by name. */
    apSources?: ApActorSource[];
    content: ContentSearch;
    authorIndex?: string;
    consent: Pick<AccountConsentChecker, "checkActor" | "checkDid">;
    profiles: Pick<AccountProfiles, "read">;
    ap: ApReader;
    appView: AppViewGet;
    popular?: Pick<PopularAccounts, "leads" | "actorFor"> | null;
    screen?: ProfileScreen;
    cache: DiscoveryCache;
    budgetMs?: number;
    now?: () => number;
    logger?: { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  async search(rawQuery: unknown, limit: number): Promise<PeopleSearchResult> {
    const query = normalizePeopleQuery(rawQuery);
    if (!query) return { accounts: [], partial: false };
    const size = Math.max(1, Math.min(MAX_PEOPLE_LIMIT, Math.floor(limit) || 20));
    const key = `discovery:people:v3:${createHash("sha256").update(`${size}\n${query.toLowerCase()}`).digest("hex")}`;
    const kept = await this.deps.cache.get(key).catch(() => null);
    if (kept) {
      try {
        const result = JSON.parse(kept) as PeopleSearchResult;
        // Moderation is checked again, so a block made since applies at once.
        return { ...result, accounts: await this.screened(result.accounts) };
      } catch { /* search again */ }
    }
    // The same search asked again before all of it was done: it gets the whole answer.
    const known = this.running.get(key);
    if (known) return known;
    return new Promise((resolve, reject) => {
      const whole = this.find(query, size, key, resolve).finally(() => this.running.delete(key));
      this.running.set(key, whole);
      whole.then(resolve, reject);
    });
  }

  /**
   * The whole answer. A few servers can take seconds to say whether an account may be shown, so `soon` gets the
   * accounts known by then, marked partial.
   */
  private async find(query: string, size: number, key: string, soon: (result: PeopleSearchResult) => void): Promise<PeopleSearchResult> {
    const now = this.deps.now ?? Date.now;
    const deadline = now() + (this.deps.budgetMs ?? 6000);
    const wanted = size * 2;
    // Both looks below share these, so nobody is checked twice.
    const asked = new Map<string, Promise<ConsentAnswer>>();
    const check = (id: string) => {
      const known = asked.get(id);
      if (known) return known;
      const answer = id.startsWith("did:") ? this.deps.consent.checkDid(id) : this.deps.consent.checkActor(id);
      asked.set(id, answer);
      return answer;
    };
    const found = new Map<string, FoundPerson>();
    const inOrder = async (ids: string[], first: FoundPerson[]): Promise<FoundPerson[]> => {
      const people = [...first];
      const seen = new Set(people.map(identityOf));
      for (const id of ids) {
        const person = found.get(id);
        if (!person || seen.has(identityOf(person))) continue;
        seen.add(identityOf(person));
        people.push(person);
      }
      return (await this.screened(onePerPerson(people))).slice(0, size);
    };
    let candidates: string[] = [];
    let exact: AccountProfile | null = null;
    let due = false;
    let answeredSoon = false;
    const answerSoon = () => {
      if (!due || answeredSoon || candidates.filter((id) => found.has(id)).length < ENOUGH) return;
      answeredSoon = true;
      // When this fails the whole answer still comes.
      inOrder(candidates, exact ? [fromProfile(exact)] : []).then((accounts) => soon({ accounts, partial: true }), () => undefined);
    };
    const look = async (id: string): Promise<ConsentAnswer> => {
      const answer = await check(id);
      if (answer.ok) {
        const { featuredTags: _featured, ...account } = answer.account;
        found.set(id, { ...account, exact: false });
        answerSoon();
      }
      return answer;
    };
    const soonTimer = setTimeout(() => { due = true; answerSoon(); }, SOON_MS);

    const atLeads: AtActorLead[][] = this.deps.sources.map(() => []);
    const apLeads: string[][] = (this.deps.apSources ?? []).map(() => []);
    let allIn = false;
    // One slow server holds nobody up: who the others found is checked meanwhile. Not for a typed address, whose
    // account belongs first.
    const firstLook = setTimeout(() => {
      if (allIn || typesAddress(query)) return;
      candidates = rank(atLeads, apLeads).slice(0, CHECK_CONCURRENCY);
      for (const id of candidates) void look(id).catch(() => undefined);
    }, FIRST_LOOK_MS);
    try {
      const [exactAnswer, at, servers, authors, popular] = await Promise.all([
        // A failed look-up of a typed address (a host or the AppView not answering) is not "no such account": the
        // result is then partial and not kept, so the same search a moment later can find them.
        this.exact(query).then(
          (profile) => ({ ok: true, profile }),
          (error) => {
            this.warn("address look-up", error);
            return { ok: false, profile: null as AccountProfile | null };
          },
        ),
        Promise.allSettled(this.deps.sources.map((source, index) => source.search(query, Math.min(wanted, 50))
          .then((leads) => { atLeads[index] = leads; }))),
        Promise.allSettled((this.deps.apSources ?? []).map((source, index) => this.askServer(source, query, Math.min(wanted, 40))
          .then((leads) => { apLeads[index] = leads; }))),
        this.indexedAuthors(query, wanted).then((ids) => ({ ok: true, ids }), (error) => {
          this.warn("author index", error);
          return { ok: false, ids: [] as string[] };
        }),
        this.popularMatches(query).catch(() => [] as string[]),
      ]);

      allIn = true;
      at.forEach((answer, index) => { if (answer.status === "rejected") this.warn(this.deps.sources[index]!.name, answer.reason); });
      servers.forEach((answer, index) => { if (answer.status === "rejected") this.warn(this.deps.apSources![index]!.name, answer.reason); });
      exact = exactAnswer.profile;
      const answered = [...at, ...servers].filter((answer) => answer.status === "fulfilled").length + (authors.ok ? 1 : 0);
      if (!answered && !exact) throw new PeopleSearchUnavailableError();

      candidates = rank(atLeads, [...apLeads, authors.ids], popular).filter((id) => id !== exact?.id).slice(0, wanted);
      const checks: Parameters<typeof networkTotals>[0] = [];
      let next = 0;
      let unread = 0;
      let cutShort = false;
      let accepted = 0;
      // In order, stopping once the page is full: a check can cost a request to the account's own server.
      await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, candidates.length) }, async () => {
        while (next < candidates.length && accepted < size) {
          const index = next++;
          if (now() >= deadline) { cutShort = true; return; }
          const id = candidates[index]!;
          const answer = await look(id);
          checks.push({ protocol: id.startsWith("did:") ? "at" : "ap", answer });
          if (!answer.ok) {
            if (answer.reason === "unreadable") unread += 1;
            continue;
          }
          accepted += 1;
        }
      }));

      const allAnswered = answered === this.deps.sources.length + (this.deps.apSources?.length ?? 0) + 1 && exactAnswer.ok;
      const result: PeopleSearchResult = {
        accounts: await inOrder(candidates, exact ? [fromProfile(exact)] : []),
        partial: !allAnswered || cutShort || unread > 0,
      };
      this.deps.logger?.info?.("discovery: people search answered", { ...networkTotals(checks), shown: shownByNetwork(result.accounts), partial: result.partial });
      // Not kept when a source is missing or time ran out, so the next search can do better.
      if (allAnswered && !cutShort) await this.deps.cache.set(key, JSON.stringify(result), "EX", RESULT_TTL_SECONDS).catch(() => undefined);
      return result;
    } finally {
      clearTimeout(soonTimer);
      clearTimeout(firstLook);
    }
  }

  /** A server this one blocks is never asked, and has nobody to add. */
  private async askServer(source: ApActorSource, query: string, limit: number): Promise<string[]> {
    if (await this.deps.screen?.isDomainBlocked(source.name)) return [];
    return source.search(query, limit);
  }

  private async screened(people: FoundPerson[]): Promise<FoundPerson[]> {
    const refused = await Promise.all(people.map((person) => screenRefuses(this.deps.screen, identityOf(person), this.deps.logger,
      // An account whose address was typed is not being suggested: a limited server's is shown then, a blocked one's never.
      { handle: person.handle, askedFor: person.exact })));
    return people.filter((_, index) => !refused[index]);
  }

  /** The account whose full address was typed: @user@host, or an ATProto handle or DID. */
  private async exact(query: string): Promise<AccountProfile | null> {
    let id: string | null = null;
    const acct = ACCT.exec(query);
    if (acct) {
      const host = acct[2]!.toLowerCase();
      const fetched = await this.deps.ap.fetch({
        url: `https://${host}/.well-known/webfinger?resource=${encodeURIComponent(`acct:${acct[1]}@${host}`)}`,
        accept: "application/jrd+json, application/json;q=0.5",
      });
      id = fetched.ok ? actorFromWebfinger(fetched.body, host) : null;
      const elsewhere = fetched.ok && !id ? selfLink(fetched.body) : null;
      if (elsewhere) {
        // A domain of the person's own, with the account on another server: right when that account says so too.
        const [answer] = await this.deps.profiles.read([elsewhere]);
        return answer?.ok && answer.profile.handle?.toLowerCase() === `@${acct[1]}@${host}`.toLowerCase() ? answer.profile : null;
      }
    } else if (DID_PATTERN.test(query)) {
      id = query;
    } else {
      const handle = AT_HANDLE.exec(query)?.[1]?.toLowerCase();
      if (!handle) return null;
      let profile: unknown;
      try {
        profile = await this.deps.appView("app.bsky.actor.getProfile", { actor: handle });
      } catch (error) {
        // The AppView answers 400 for a handle it doesn't know: that is "no such account", not a failure.
        if (error instanceof Error && /^HTTP 4\d\d\b/u.test(error.message)) return null;
        throw error;
      }
      const did = record(profile)?.["did"];
      id = typeof did === "string" && DID_PATTERN.test(did) ? did : null;
    }
    if (!id) return null;
    const [answer] = await this.deps.profiles.read([id]);
    return answer?.ok ? answer.profile : null;
  }

  /** Fediverse actors in our own author index whose name, username or bio matches. */
  private async indexedAuthors(query: string, size: number): Promise<string[]> {
    const word = query.replace(/^@/u, "");
    const response = await this.deps.content.search({
      index: this.deps.authorIndex ?? "public-author-v1",
      body: {
        size,
        timeout: "2s",
        _source: ["apUri"],
        query: {
          bool: {
            filter: [{ exists: { field: "apUri" } }],
            must_not: [{ term: { searchConsentPublic: false } }, { term: { indexable: false } }],
            should: [
              { term: { handle: { value: word, case_insensitive: true, boost: 6 } } },
              { prefix: { handle: { value: word, case_insensitive: true, boost: 3 } } },
              { match_phrase_prefix: { displayName: { query: word, boost: 3 } } },
              { match: { displayName: { query: word, operator: "and", boost: 2 } } },
              { match: { summaryText: { query: word, operator: "and" } } },
            ],
            minimum_should_match: 1,
          },
        },
      },
    });
    const ids: string[] = [];
    for (const hit of asArray(response.body?.hits?.hits)) {
      const uri = record(record(hit)?.["_source"])?.["apUri"];
      if (typeof uri === "string" && uri.startsWith("https://")) ids.push(uri);
    }
    return ids;
  }

  private async popularMatches(query: string): Promise<string[]> {
    if (!this.deps.popular) return [];
    const word = query.replace(/^@/u, "").toLowerCase();
    const leads = (await this.deps.popular.leads()).filter((lead) => lead.acct.toLowerCase().split("@")[0]!.includes(word));
    const actors = await Promise.all(leads.slice(0, POPULAR_MATCHES).map((lead) => this.deps.popular!.actorFor(lead).catch(() => null)));
    return actors.filter((actor): actor is string => actor !== null);
  }

  /** The search words stay out of the log. */
  private warn(source: string, error: unknown): void {
    this.deps.logger?.warn("discovery: a people search source did not answer", {
      source, error: error instanceof Error ? error.message : String(error),
    });
  }
}

function identityOf(person: Pick<FoundPerson, "actorUri" | "did">): string {
  return person.actorUri ?? person.did ?? "";
}

function fromProfile(profile: AccountProfile): FoundPerson {
  const { protocol, id, handle, displayName, avatarUrl, summary, group } = profile;
  return {
    protocol, actorUri: protocol === "ap" ? id : null, did: protocol === "at" ? id : null,
    handle, displayName, avatarUrl, summary, ...(group ? { group } : {}), exact: true,
  };
}

const TYPEAHEAD_URL = "https://typeahead.waow.tech/xrpc/tech.waow.typeahead.searchActors";
const BLUESKY_URL = "https://public.api.bsky.app/xrpc/app.bsky.actor.searchActors";

/**
 * The ATProto indexes to ask. DISCOVERY_ACTOR_SEARCH_URLS replaces the default
 * two with a comma separated list of searchActors addresses; "off" asks none.
 */
export function atActorSources(env: NodeJS.ProcessEnv, userAgent: string, fetchImpl?: typeof fetch): AtActorSource[] {
  const raw = (env["DISCOVERY_ACTOR_SEARCH_URLS"] ?? "").trim();
  if (/^(off|false|0|no|none)$/iu.test(raw)) return [];
  const urls = raw ? raw.split(",").map((url) => url.trim()).filter(Boolean) : [TYPEAHEAD_URL, BLUESKY_URL];
  return [...new Set(urls)].slice(0, 5).map((url) => new HttpAtActorSource({
    name: new URL(url).host,
    url,
    // The typeahead service allows 60 a minute per address; Bluesky publishes no number for its public API.
    perMinute: new URL(url).host === "typeahead.waow.tech" ? 50 : 200,
    userAgent,
    ...(fetchImpl ? { fetchImpl } : {}),
  }));
}

const SERVER_HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/u;

/**
 * The Mastodon servers whose public account search is asked.
 * DISCOVERY_FEDIVERSE_SEARCH_SERVERS replaces the default with a comma
 * separated list of hosts; "off" asks none.
 */
export function apActorSources(env: NodeJS.ProcessEnv, userAgent: string, fetchImpl?: typeof fetch): ApActorSource[] {
  const raw = (env["DISCOVERY_FEDIVERSE_SEARCH_SERVERS"] ?? "").trim().toLowerCase();
  if (/^(off|false|0|no|none)$/u.test(raw)) return [];
  const hosts = raw ? raw.split(",").map((host) => host.trim()).filter(Boolean) : ["mastodon.social"];
  for (const host of hosts) if (!SERVER_HOST.test(host)) throw new Error("DISCOVERY_FEDIVERSE_SEARCH_SERVERS must be host names, comma separated");
  return [...new Set(hosts)].slice(0, 3).map((host) => new MastodonActorSource({
    name: host,
    url: `https://${host}/api/v2/search`,
    // Mastodon allows 300 requests in five minutes per address.
    perMinute: 50,
    userAgent,
    ...(fetchImpl ? { fetchImpl } : {}),
  }));
}
