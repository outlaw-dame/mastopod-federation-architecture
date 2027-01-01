/**
 * Mastodon collections, found on the servers that hold them. Mastodon has no list of all its collections and announces
 * one only to the servers that follow its maker, so the few that reach this server are a small part. What it does have
 * is public: its directory of people who agreed to be discovered (GET /api/v1/directory) and each person's discoverable
 * collections (GET /api/v1/accounts/:id/collections, Mastodon 4.6 and later).
 *
 * DISCOVERY_COLLECTION_SERVERS names the servers (hosts, comma separated); none is asked until it is set. Each is asked
 * about a few people every ten minutes, most recently active first, and after everyone who posted in the last
 * ACTIVE_DAYS days (or MAX_PEOPLE of them) from the start again. A server without a directory or collections, or that
 * asks for fewer requests, is left alone for a day. Nothing about anyone here is sent.
 *
 * A collection counts when it is discoverable, made on that server, and mostly of people who still post: at least
 * MIN_ACTIVE members, and half of them, posted in the last ACTIVE_DAYS days. One that no longer does is taken out of the
 * index. Whether it may be shown at all is decided where every pack is: PackLinks reads it at its own address, and
 * PackSuggestions checks its maker, this server's blocks and whether it is for adults.
 */
import { asArray, record, type DiscoveryCache } from "./AccountConsent.js";
import { hostsNamed } from "./FediverseTrends.js";

const ROUND_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const PEOPLE_A_ROUND = 13;
const MAX_PEOPLE = 2000;
const MAX_SERVERS = 60;
const AT_ONCE = 4;
/** Answers without collections, before any with, that say a server doesn't have them. */
const WITHOUT = 3;
export const ACTIVE_DAYS = 45;
export const MIN_ACTIVE = 3;
const PLACE_SECONDS = 7 * 24 * 60 * 60;
const REST_SECONDS = 24 * 60 * 60;
const ID = /^\d{1,24}$/u;

export function collectionServers(env: NodeJS.ProcessEnv): string[] {
  return hostsNamed("DISCOVERY_COLLECTION_SERVERS", env["DISCOVERY_COLLECTION_SERVERS"], MAX_SERVERS);
}

const text = (value: unknown): string | null => (typeof value === "string" && value.length <= 2048 ? value : null);
const statusOf = (error: unknown): number => Number(/^HTTP (\d{3}) /u.exec(error instanceof Error ? error.message : "")?.[1] ?? 0);

/** Whether an account, as Mastodon's API gives it, posted in the last ACTIVE_DAYS days. */
export function postedLately(account: unknown, now: number): boolean {
  const last = Date.parse(text(record(account)?.["last_status_at"]) ?? "");
  // Mastodon gives the day alone, so the whole of the last day counts.
  return Number.isFinite(last) && now - last < (ACTIVE_DAYS + 1) * DAY_MS;
}

/** Whether enough of a collection's members still post. Its maker is given with them, and doesn't count. Exported for tests. */
export function mostlyActive(accounts: unknown, maker: string, now: number): boolean {
  const members = asArray(accounts).filter((account) => record(account) && record(account)!["id"] !== maker);
  const active = members.filter((account) => postedLately(account, now)).length;
  return active >= MIN_ACTIVE && active * 2 >= members.length;
}

const restKey = (host: string) => `discovery:collections:rest:v1:${host}`;

export class ServerCollections {
  private timers: ReturnType<typeof setInterval>[] = [];
  private working: Promise<void> | null = null;
  private seen = { people: 0, collections: 0, kept: 0, quiet: 0, failed: 0 };

  constructor(private readonly deps: {
    servers: string[];
    getJson: (url: string) => Promise<unknown>;
    cache: DiscoveryCache;
    isDomainBlocked?: (host: string) => Promise<boolean>;
    /** Has a collection read at its own address and put in the index. */
    offer: (page: string) => void;
    /** Takes one out of the index. */
    remove: (uri: string, maker: string) => Promise<void>;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void; info?(message: string, meta?: Record<string, unknown>): void };
  }) {}

  start(): void {
    if (this.timers.length || !this.deps.servers.length) return;
    const every = (ms: number, run: () => void) => {
      const timer = setInterval(run, ms);
      timer.unref?.();
      this.timers.push(timer);
    };
    every(ROUND_MS, () => void this.round());
    every(HOUR_MS, () => this.report());
    void this.round();
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  /** Logs the counts since the last time. Called by start(); public for tests. */
  report(): void {
    this.deps.logger?.info?.("discovery: collections on servers", { ...this.seen });
    this.seen = { people: 0, collections: 0, kept: 0, quiet: 0, failed: 0 };
  }

  /** Asks every server about its next few people. A round still under way is the one waited for. Never throws. */
  round(): Promise<void> {
    this.working ??= this.ask().finally(() => {
      this.working = null;
    });
    return this.working;
  }

  private async ask(): Promise<void> {
    const waiting = [...this.deps.servers];
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let host = waiting.shift(); host; host = waiting.shift()) {
        try {
          await this.server(host);
        } catch (error) {
          this.seen.failed += 1;
          // Whatever was asked, a server that wants fewer requests gets none for a day.
          if (statusOf(error) === 429) await this.rest(host).catch(() => undefined);
          // The server and what went wrong, not who was asked about.
          this.deps.logger?.warn("discovery: a server's collections could not be read", { server: host, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }));
  }

  private async rest(host: string): Promise<void> {
    await this.deps.cache.set(restKey(host), "1", "EX", REST_SECONDS);
  }

  private async server(host: string): Promise<void> {
    const { cache } = this.deps;
    if (await cache.get(restKey(host))) return;
    if (await this.deps.isDomainBlocked?.(host)) return;
    const place = `discovery:collections:place:v1:${host}`;
    const from = Number(await cache.get(place)) || 0;
    const now = (this.deps.now ?? Date.now)();

    let people: unknown[];
    try {
      people = asArray(await this.deps.getJson(`https://${host}/api/v1/directory?local=true&order=active&limit=${PEOPLE_A_ROUND}&offset=${from}`));
    } catch (error) {
      await this.rest(host);
      throw error;
    }
    const active = people.filter((account) => postedLately(account, now));
    // Most recent first: where people stopped posting, the list is over.
    const next = active.length < PEOPLE_A_ROUND || from + PEOPLE_A_ROUND >= MAX_PEOPLE ? 0 : from + PEOPLE_A_ROUND;
    await cache.set(place, String(next), "EX", PLACE_SECONDS);

    let without = 0;
    for (const account of active) {
      const person = record(account)!;
      const id = text(person["id"]);
      if (!id || !ID.test(id) || person["noindex"] === true) continue;
      let answer: unknown;
      try {
        answer = await this.deps.getJson(`https://${host}/api/v1/accounts/${id}/collections`);
      } catch (error) {
        // Someone who just left, or a server from before collections.
        if (statusOf(error) === 404 && (without += 1) < WITHOUT) continue;
        await this.rest(host);
        if (statusOf(error) === 404) return;
        throw error;
      }
      without = Number.NEGATIVE_INFINITY;
      this.seen.people += 1;
      for (const collection of asArray(record(answer)?.["collections"])) await this.collection(host, collection, person, now);
    }
  }

  private async collection(host: string, raw: unknown, maker: Record<string, unknown>, now: number): Promise<void> {
    const collection = record(raw);
    const id = text(collection?.["id"]);
    const page = text(collection?.["url"]);
    const uri = text(collection?.["uri"]);
    if (!collection || !id || !ID.test(id) || !page || !uri || collection["local"] !== true) return;
    const here = (address: string) => URL.canParse(address) && new URL(address).origin === `https://${host}`;
    if (!here(page) || !here(uri)) return;
    this.seen.collections += 1;
    // It may have been offered before, and since been hidden, emptied or gone quiet.
    const takeOut = async () => {
      const actor = text(maker["uri"]);
      if (actor) await this.deps.remove(uri, actor);
    };
    if (collection["discoverable"] !== true || !(Number(collection["item_count"]) >= MIN_ACTIVE)) return takeOut();
    const { accounts } = record(await this.deps.getJson(`https://${host}/api/v1/collections/${id}`)) ?? {};
    if (mostlyActive(accounts, String(maker["id"]), now)) {
      this.seen.kept += 1;
      this.deps.offer(page);
      return;
    }
    this.seen.quiet += 1;
    await takeOut();
  }
}
