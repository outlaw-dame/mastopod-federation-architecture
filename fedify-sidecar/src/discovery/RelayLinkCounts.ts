/**
 * How many different people share which web page on ATProto, counted from everything the relays send (PeopleCounts:
 * numbers only, nothing about who shared what). Bridged copies are left out: their originals count on the fediverse.
 *
 * AT_INGRESS_LINK_COUNTS=false turns it, and remembering where those posts are, off.
 */
import { PeopleCounts, type PeopleCountsRedis } from "./PeopleCounts.js";
import { isBridgedCopy, languagesInBlocks } from "./RelayTagCounts.js";
import { pagesInBlocks } from "./SharedLinks.js";

const WINDOW_MS = 2 * 60 * 60 * 1000;
/** The window under way and the eleven before it: the last 22 to 24 hours. */
const RECENT_WINDOWS = 12;
const TTL_SECONDS = 26 * 60 * 60;

export interface RelayLinkCount {
  page: string;
  /** Different people who shared it in the last day. */
  people: number;
  /** The language most of them wrote in. */
  language: string | null;
}

export class RelayLinkCounts {
  private readonly counts: PeopleCounts;

  constructor(redis: PeopleCountsRedis, options: {
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  } = {}) {
    this.counts = new PeopleCounts(redis, {
      prefix: "discovery:relay-links:v1",
      windowMs: WINDOW_MS,
      minPeople: 5,
      maxKeys: 1000,
      maxWaiting: 30_000,
      peopleTtlSeconds: TTL_SECONDS,
      countsTtlSeconds: TTL_SECONDS,
      flushMs: 30_000,
      label: "relay link counts",
    }, options);
  }

  start(): void {
    this.counts.start();
  }

  stop(): void {
    this.counts.stop();
  }

  flush(): Promise<void> {
    return this.counts.flush();
  }

  /** Counts who links to what in a new post. Memory only; never throws. */
  observe(did: string, blocks: unknown): void {
    if (!(blocks instanceof Uint8Array)) return;
    const pages = pagesInBlocks(blocks);
    if (!pages.length || isBridgedCopy(blocks)) return;
    const language = languagesInBlocks(blocks)[0] ?? "";
    for (const page of pages) this.counts.add(`${language} ${page}`, did);
  }

  /** The pages most people shared in the last day. Empty before any relay is read. */
  async top(limit: number): Promise<RelayLinkCount[]> {
    const current = this.counts.window();
    const windows = Array.from({ length: RECENT_WINDOWS }, (_, i) => current - i);
    const seen = new Map<string, { sum: number; windows: number[] }>();
    for (const [index, counts] of (await Promise.all(windows.map((window) => this.counts.read(window)))).entries()) {
      for (const [key, people] of counts) {
        const entry = seen.get(key) ?? { sum: 0, windows: [] };
        entry.sum += people;
        entry.windows.push(windows[index]!);
        seen.set(key, entry);
      }
    }
    const chosen = [...seen].sort((a, b) => b[1].sum - a[1].sum).slice(0, limit * 2);
    const pages = new Map<string, { page: string; language: string | null; most: number; keys: string[]; windows: Set<number> }>();
    for (const [key, people] of await Promise.all(chosen.map(async ([key, entry]) => [key, await this.counts.people(key, entry.windows)] as const))) {
      const space = key.indexOf(" ");
      const [language, page] = [key.slice(0, space) || null, key.slice(space + 1)];
      const known = pages.get(page) ?? { page, language: null, most: 0, keys: [], windows: new Set<number>() };
      known.keys.push(key);
      for (const window of seen.get(key)!.windows) known.windows.add(window);
      if (people > known.most) Object.assign(known, { most: people, language });
      pages.set(page, known);
    }
    // Someone who shared it in two languages is still one person.
    const counted = await Promise.all([...pages.values()].map(async ({ page, language, most, keys, windows }): Promise<RelayLinkCount> =>
      ({ page, people: keys.length > 1 ? await this.counts.people(keys, [...windows]) : most, language })));
    return counted.sort((a, b) => b.people - a.people).slice(0, limit);
  }
}
