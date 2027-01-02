/**
 * Loops' popular starter kits (https://joinloops.org/starter-kits), from its public list, which needs no account. Loops
 * doesn't announce kits to other servers, so they never reach PackIndex.
 *
 * Loops' robots.txt disallows /api/ to automated readers, and this list is there. So it isn't read unless
 * DISCOVERY_LOOPS_KITS=true, which is for a server that Loops has given permission.
 *
 * Only kits made on that server that it lists itself, active, discoverable and not sensitive, are kept. Loops accounts
 * don't say whether they want to be indexed, so `indexable` isn't asked of their makers; a no-indexing tag in a maker's
 * bio still leaves the kit out, as does this server's moderation. The list is read at most once an hour, and nothing
 * about who looks is sent.
 */
import type { ApReader, DiscoveryCache } from "./AccountConsent.js";
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import { hasPublicSearchOptOut } from "../utils/searchConsent.js";
import { KeptList } from "./KeptList.js";
import type { PackSuggestion } from "./PackSuggestions.js";

export const MAX_POPULAR_KITS = 24;
/** Loops gives 12 at most in one answer. */
const PAGE = 12;
const PAGES = 2;
const FRESH_MS = 60 * 60 * 1000;
const KEEP_SECONDS = 24 * 60 * 60;
const CONCURRENCY = 4;
const ACTIVE = 10;
const MIN_MEMBERS = 2;

export interface PopularKit extends PackSuggestion {
  avatar: string | null;
  banner: string | null;
}

type Row = Record<string, unknown>;

const text = (value: unknown, max: number) => (typeof value === "string" ? [...value.replace(/\s+/gu, " ").trim()].slice(0, max).join("") : "");
const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
const ID = /^[0-9]{1,24}$/;

function picture(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048 || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
}

/** One entry of the list, or null when it isn't one to show. Exported for tests. */
export function kitOf(raw: unknown, origin: string): PopularKit | null {
  const row = (raw && typeof raw === "object" ? raw : {}) as Row;
  const creator = (row["creator"] && typeof row["creator"] === "object" ? row["creator"] : {}) as Row;
  const id = String(row["id"] ?? "");
  const maker = String(creator["id"] ?? "");
  const name = text(row["title"], 100);
  if (!ID.test(id) || !ID.test(maker) || maker === "0" || !name) return null;
  if (row["is_local"] !== true || row["is_discoverable"] !== true || row["is_sensitive"] !== false || row["status"] !== ACTIVE) return null;
  const members = count(row["approved_accounts"]);
  if (members === null || members < MIN_MEMBERS) return null;
  const username = text(creator["username"], 100);
  return {
    uri: `${origin}/ap/kit/${id}`,
    protocol: "ap",
    curator: `${origin}/ap/users/${maker}`,
    curatorHandle: username ? `${username}@${new URL(origin).host}` : null,
    name,
    description: text(row["description"], 500),
    members,
    joined: count(row["uses"]),
    tags: (Array.isArray(row["hashtags"]) ? row["hashtags"] : []).filter((tag): tag is string => typeof tag === "string")
      .map((tag) => tag.replace(/^#/u, "").toLowerCase()).filter(Boolean).slice(0, 10),
    avatar: picture(row["icon_url"]),
    banner: picture(row["header_url"]),
  };
}

export class LoopsKits {
  private readonly kept: KeptList<PopularKit[]>;

  constructor(private readonly deps: {
    /** Reads the public list. */
    getJson: (url: string) => Promise<unknown>;
    /** Reads a maker's profile. */
    ap: ApReader;
    cache: DiscoveryCache;
    screen?: ProfileScreen;
    origin?: string;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {
    this.kept = new KeptList({
      cache: deps.cache,
      key: "discovery:loopskits:v1",
      freshMs: FRESH_MS,
      keepSeconds: KEEP_SECONDS,
      build: () => this.build(),
      keepPart: (kits) => kits.length > 0,
      onError: (error) => this.warn(error),
    });
  }

  async list(limit: number): Promise<PopularKit[]> {
    const kits = await this.kept.get();
    // Moderation as it stands now applies to a kept answer too.
    const refused = await Promise.all(kits.map((kit) => screenRefuses(this.deps.screen, kit.curator, this.deps.logger)));
    return kits.filter((_kit, index) => !refused[index]).slice(0, limit);
  }

  private async build(): Promise<{ value: PopularKit[]; complete: boolean }> {
    const origin = this.deps.origin ?? "https://loops.video";
    if (await screenRefuses(this.deps.screen, `${origin}/`, this.deps.logger)) return { value: [], complete: false };
    const kits = new Map<string, PopularKit>();
    let complete = true;
    let cursor: string | null = null;
    for (let page = 0; page < PAGES; page += 1) {
      const url = new URL("/api/v1/starter-kits/browse", origin);
      url.searchParams.set("sort", "popular");
      url.searchParams.set("limit", String(PAGE));
      if (cursor) url.searchParams.set("cursor", cursor);
      try {
        const body = await this.deps.getJson(url.href) as { data?: unknown; meta?: { next_cursor?: unknown } } | null;
        if (!Array.isArray(body?.data)) throw new Error("not a list of starter kits");
        for (const raw of body.data) {
          const kit = kitOf(raw, origin);
          if (kit) kits.set(kit.uri, kit);
        }
        cursor = typeof body.meta?.next_cursor === "string" ? body.meta.next_cursor : null;
      } catch (error) {
        if (page === 0) throw error;
        this.warn(error);
        complete = false;
        break;
      }
      if (!cursor) break;
    }

    const makers = [...new Set([...kits.values()].map((kit) => kit.curator))];
    const allowed = new Set<string>();
    let next = 0;
    const worker = async () => {
      while (next < makers.length) {
        const maker = makers[next++]!;
        const answer = await this.deps.ap.fetch({ url: maker, accept: "application/activity+json" }).catch(() => null);
        if (!answer?.ok) {
          // Left out unchecked, and looked at again soon unless the account is gone.
          if (!answer || (answer.status !== 404 && answer.status !== 410)) complete = false;
        } else if ((answer.body as Row | null)?.["id"] === maker && !hasPublicSearchOptOut(answer.body)) allowed.add(maker);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, makers.length) }, worker));
    return { value: [...kits.values()].filter((kit) => allowed.has(kit.curator)).slice(0, MAX_POPULAR_KITS), complete };
  }

  private warn(error: unknown): void {
    this.deps.logger?.warn("discovery: Loops' starter kits could not be read", { error: error instanceof Error ? error.message : String(error) });
  }
}
