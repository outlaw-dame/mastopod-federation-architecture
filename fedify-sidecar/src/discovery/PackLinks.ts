/**
 * Starter kits and collections found by the links people share, so that every network's packs reach the same index
 * (PackIndex) and with it the same search and suggestions. Loops announces its kits to nobody, and a Mastodon or
 * Pixelfed server announces its own only to followers.
 *
 * Public posts of both networks are looked at for the web address of a pack:
 *  - Loops `/starter-kits/<id>/<name>`, Pixelfed `/kits/<number>`, Mastodon `/collections/<number>`.
 * (A Bluesky pack arrives from the relays itself.) The address is read once a day at most, and MAX_READS an hour over
 * all, through the signed fetch service, which applies the domain blocks and each server's own allowance. What the
 * pack's own server answers decides: it is indexed only when it says `discoverable: true`, and is public and not
 * sensitive (packChangeFromDocument); one that no longer is, is taken out. Loops' robots.txt keeps automated readers
 * out of its /api/, not out of these addresses.
 *
 * Only the pack is kept. Neither the post nor who shared the link is stored or sent anywhere.
 *
 * `kits` is Loops' own list, for a server that Loops has given permission (DISCOVERY_LOOPS_KITS=true, LoopsKits): its
 * kits go through the same read into the same index.
 */
import { createHash } from "node:crypto";
import { asArray, record, type ApReader, type DiscoveryCache } from "./AccountConsent.js";
import { packChangeFromDocument, type PackChange } from "./PackIndex.js";
import { pagesInHtml } from "./OwnLinks.js";
import { pagesInBlocks } from "./SharedLinks.js";
import { audienceIncludesPublic, hasPublicSearchOptOut } from "../utils/searchConsent.js";

const ONCE_SECONDS = 24 * 60 * 60;
/** One that couldn't be read just now is tried again sooner. */
const RETRY_SECONDS = 60 * 60;
const HOUR_MS = 60 * 60 * 1000;
const KITS_EVERY_MS = 24 * HOUR_MS;
const MAX_READS = 120;
const MAX_WAITING = 200;
const NEEDLES = ["/starter-kits/", "/kits/", "/collections/"].map((part) => Buffer.from(part));
/** Snowflake ids on Mastodon and Pixelfed: a shop's /collections/42 is no pack. */
const PACK_PATHS = [/^\/starter-kits\/[A-Za-z0-9_-]{4,64}\/[^/]{1,200}$/u, /^\/kits\/\d{15,24}$/u, /^\/collections\/\d{15,24}$/u, /^\/ap\/kit\/\d{1,24}$/u];

/** Whether a page may be a pack, by the shape of its address. Exported for tests. */
export function mayBePack(page: string): boolean {
  if (!URL.canParse(page)) return false;
  const url = new URL(page);
  return url.protocol === "https:" && !url.search && PACK_PATHS.some((path) => path.test(url.pathname));
}

const originOf = (value: unknown): string | null => (typeof value === "string" && URL.canParse(value) ? new URL(value).origin : null);

export class PackLinks {
  private readonly waiting = new Set<string>();
  private working: Promise<void> | null = null;
  private hour = 0;
  private reads = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: {
    ap: ApReader;
    index: { apply(change: PackChange): Promise<void> };
    cache: DiscoveryCache;
    kits?: { list(limit: number): Promise<{ uri: string }[]> } | null;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void; info?(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /** Puts Loops' list in the index now and once a day, where it may be read. */
  start(): void {
    const { kits } = this.deps;
    if (!kits || this.timer) return;
    const read = () => void kits.list(MAX_READS)
      .then((list) => list.forEach(({ uri }) => this.note(uri)))
      .catch((error: unknown) => this.warn(error));
    read();
    this.timer = setInterval(read, KITS_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.waiting.clear();
  }

  /** A post as the ATProto relays send it. Never throws. */
  observeBlocks(blocks: unknown): void {
    try {
      if (!(blocks instanceof Uint8Array)) return;
      const bytes = Buffer.from(blocks.buffer, blocks.byteOffset, blocks.byteLength);
      // Nearly every post stops here.
      if (!NEEDLES.some((part) => bytes.includes(part))) return;
      for (const page of pagesInBlocks(blocks)) this.note(page);
    } catch (error) {
      this.warn(error);
    }
  }

  /** An ActivityPub activity. Only a public Create or Update of a post counts. Never throws. */
  observeActivity(raw: unknown): void {
    try {
      const activity = record(raw);
      if (!asArray(activity?.["type"]).some((type) => type === "Create" || type === "Update")) return;
      const post = record(asArray(activity!["object"])[0]);
      const content = post?.["content"];
      if (!post || typeof content !== "string" || !NEEDLES.some((part) => content.includes(part.toString()))) return;
      if (!audienceIncludesPublic(post["to"]) || hasPublicSearchOptOut(post)) return;
      for (const page of pagesInHtml(content)) this.note(page);
    } catch (error) {
      this.warn(error);
    }
  }

  /** Resolves when nothing is waiting to be read (for tests and shutdown). */
  async settled(): Promise<void> {
    while (this.working) await this.working;
  }

  private note(page: string): void {
    if (!mayBePack(page) || this.waiting.size >= MAX_WAITING) return;
    this.waiting.add(page);
    this.working ??= this.work().catch((error: unknown) => this.warn(error)).finally(() => {
      this.working = null;
    });
  }

  private async work(): Promise<void> {
    for (const page of this.waiting) {
      this.waiting.delete(page);
      await this.read(page).catch((error: unknown) => this.warn(error));
    }
  }

  private async read(page: string): Promise<void> {
    const key = `discovery:packlink:v1:${createHash("sha256").update(page).digest("hex")}`;
    if (await this.deps.cache.get(key)) return;
    const now = (this.deps.now ?? Date.now)();
    const hour = Math.floor(now / HOUR_MS);
    if (hour !== this.hour) [this.hour, this.reads] = [hour, 0];
    if (this.reads >= MAX_READS) return;
    this.reads += 1;
    // Kept before the read, so that a link many people share at once is read once.
    await this.deps.cache.set(key, "1", "EX", RETRY_SECONDS);

    let answer = await this.deps.ap.fetch({ url: page, accept: "application/activity+json" });
    let document = answer.ok ? record(answer.body) : null;
    const id = document?.["id"];
    if (answer.ok && typeof id === "string" && id !== answer.finalUrl) {
      // The page names the pack: only what the pack's own address answers counts, on the same server.
      if (originOf(id) !== originOf(answer.finalUrl)) document = null;
      else {
        answer = await this.deps.ap.fetch({ url: id, accept: "application/activity+json" });
        document = answer.ok ? record(answer.body) : null;
        if (document?.["id"] !== id) document = null;
      }
    }
    // Not an answer about the page: a refusal of the moment.
    if (!answer.ok && answer.status !== 404 && answer.status !== 410) return;
    await this.deps.cache.set(key, "1", "EX", ONCE_SECONDS);
    if (!document) return;
    const curator = document["attributedTo"];
    const named = typeof curator === "string" ? curator : record(curator)?.["id"];
    if (typeof named !== "string" || originOf(named) !== originOf(document["id"])) return;
    const change = document["discoverable"] === true
      ? packChangeFromDocument(document, named, now)
      : { kind: "remove" as const, uri: String(document["id"]), by: named };
    if (!change) return;
    await this.deps.index.apply(change);
    // The server only: enough to see that packs are found, without naming who made one.
    this.deps.logger?.info?.("discovery: a shared pack was read", { server: new URL(String(document["id"])).host, kept: change.kind === "upsert" });
  }

  private warn(error: unknown): void {
    this.deps.logger?.warn("discovery: a shared pack could not be looked at", { error: error instanceof Error ? error.message : String(error) });
  }
}
