/**
 * What an app shows for an account it lists (a starter pack's people): its
 * handle, name, avatar and bio. Unlike suggestions this is no consent check:
 * a pack already names these accounts, the way Bluesky and Mastodon show a
 * pack's people whatever their search settings.
 *
 *  - ActivityPub: the actor document, read through the sidecar's remote fetch
 *    (signed as the instance actor, with domain blocks and rate limits).
 *  - ATProto: app.bsky.actor.getProfiles from the AppView, 25 at a time.
 *
 * A profile read is kept for six hours (a missing account for one), so
 * opening a pack again costs nothing; a read that failed is not kept.
 */
import { createHash } from "node:crypto";
import { accountAddress } from "./AccountAddress.js";
import {
  ACTOR_TYPES,
  DID_PATTERN,
  asArray,
  httpsUrl,
  plainText,
  record,
  sameOrigin,
  type ApReader,
  type AppViewGet,
  type DiscoveryCache,
} from "./AccountConsent.js";
import { bridgedHandleHost } from "../federation-blocks/bridged.js";

export interface AccountProfile {
  protocol: "ap" | "at";
  /** The actor URI or the DID that was asked for. */
  id: string;
  handle: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  summary: string | null;
  /** A group or community: an actor of type Group. */
  group?: true;
  /** On a server this one limits: shown to whoever asks for the account itself, never suggested. */
  limited?: true;
}

export type ProfileAnswer =
  | { ok: true; profile: AccountProfile }
  /** gone: the account no longer exists; unreadable: it could not be read just now; refused: blocked here. */
  | { ok: false; id: string; reason: "gone" | "unreadable" | "invalid" | "refused" };

/** This server's moderation as it stands now (domain blocks, subject rules), applied to every answer. */
export interface ProfileScreen {
  /** Left out of discovery: blocked, or limited (found only by those who already know the account). */
  isDomainBlocked(host: string): Promise<boolean>;
  /** Blocked outright. Without it, limited servers count as blocked everywhere. */
  isDomainSuspended?(host: string): Promise<boolean>;
  isSubjectRefused?(input: { url: string; actorUri: string; originHost: string }): Promise<boolean>;
}

const FOUND_TTL_SECONDS = 6 * 60 * 60;
const GONE_TTL_SECONDS = 60 * 60;
const APPVIEW_BATCH = 25;
const AP_CONCURRENCY = 6;
const SUMMARY_MAX = 300;
const HTTP_ACTOR = /^https?:\/\/[^\s#]{1,2040}$/u;

const cacheKey = (id: string) => `discovery:profile:v1:${createHash("sha256").update(id).digest("hex")}`;

export class AccountProfiles {
  constructor(private readonly deps: {
    ap: ApReader;
    appView: AppViewGet;
    cache: DiscoveryCache;
    screen?: ProfileScreen;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /** One answer per id, in the order asked (ids that are neither an http(s) actor URI nor a DID: invalid). */
  async read(ids: string[]): Promise<ProfileAnswer[]> {
    const answers = new Map<string, ProfileAnswer>();
    const wanted = [...new Set(ids)];
    await Promise.all(wanted.map(async (id) => {
      const hit = await this.cached(id);
      if (hit) answers.set(id, hit);
    }));
    const missing = wanted.filter((id) => !answers.has(id));
    const dids = missing.filter((id) => DID_PATTERN.test(id));
    const actors = missing.filter((id) => !DID_PATTERN.test(id));

    for (let start = 0; start < dids.length; start += APPVIEW_BATCH) {
      const batch = dids.slice(start, start + APPVIEW_BATCH);
      let found: Map<string, Record<string, unknown>>;
      try {
        const body = record(await this.deps.appView("app.bsky.actor.getProfiles", { actors: batch }));
        found = new Map();
        for (const entry of asArray(body?.["profiles"])) {
          const profile = record(entry);
          const did = profile?.["did"];
          if (profile && typeof did === "string" && batch.includes(did)) found.set(did, profile);
        }
      } catch (error) {
        this.deps.logger?.warn("discovery: profiles could not be read", { error: error instanceof Error ? error.message : String(error) });
        for (const did of batch) answers.set(did, { ok: false, id: did, reason: "unreadable" });
        continue;
      }
      for (const did of batch) {
        const profile = found.get(did);
        // The AppView leaves out accounts it does not have (deleted, taken down, never seen).
        const answer: ProfileAnswer = profile ? { ok: true, profile: atProfile(did, profile) } : { ok: false, id: did, reason: "gone" };
        answers.set(did, answer);
        await this.keep(did, answer);
      }
    }

    for (let start = 0; start < actors.length; start += AP_CONCURRENCY) {
      await Promise.all(actors.slice(start, start + AP_CONCURRENCY).map(async (id) => {
        const answer = await this.readActor(id);
        answers.set(id, answer);
        await this.keep(id, answer);
      }));
    }
    // Moderation is checked on every answer, a kept one included, so a block made since applies at once.
    await Promise.all(wanted.map(async (id) => {
      const answer = answers.get(id);
      if (answer && !answer.ok && answer.reason === "invalid") return;
      const handle = answer?.ok ? answer.profile.handle : null;
      // Someone asked for this very account, so a limited server's may be shown, as on Mastodon.
      if (await screenRefuses(this.deps.screen, id, this.deps.logger, { handle, askedFor: true })) {
        answers.set(id, { ok: false, id, reason: "refused" });
      } else if (answer?.ok && (await screenRefuses(this.deps.screen, id, this.deps.logger, { handle }))) {
        answers.set(id, { ok: true, profile: { ...answer.profile, limited: true } });
      }
    }));
    return ids.map((id) => answers.get(id) ?? { ok: false, id, reason: "invalid" });
  }


  private async cached(id: string): Promise<ProfileAnswer | null> {
    try {
      const hit = await this.deps.cache.get(cacheKey(id));
      if (!hit) return null;
      const answer = JSON.parse(hit) as ProfileAnswer;
      return (answer.ok ? answer.profile.id : answer.id) === id ? answer : null;
    } catch {
      return null;
    }
  }

  private async keep(id: string, answer: ProfileAnswer): Promise<void> {
    if (!answer.ok && answer.reason !== "gone") return;
    const ttl = answer.ok ? FOUND_TTL_SECONDS : GONE_TTL_SECONDS;
    await this.deps.cache.set(cacheKey(id), JSON.stringify(answer), "EX", ttl).catch(() => undefined);
  }

  private async readActor(id: string): Promise<ProfileAnswer> {
    if (!HTTP_ACTOR.test(id)) return { ok: false, id, reason: "invalid" };
    let fetched: Awaited<ReturnType<ApReader["fetch"]>>;
    try {
      fetched = await this.deps.ap.fetch({ url: id });
    } catch (error) {
      this.deps.logger?.warn("discovery: actor could not be read", { error: error instanceof Error ? error.message : String(error) });
      return { ok: false, id, reason: "unreadable" };
    }
    if (!fetched.ok) return { ok: false, id, reason: fetched.status === 404 || fetched.status === 410 ? "gone" : "unreadable" };
    const actor = record(fetched.body);
    const actorId = typeof actor?.["id"] === "string" ? actor["id"] : null;
    // The document must be the very actor asked for (not another account on its server), served by its own server.
    if (!actor || !actorId || !sameActor(actorId, id) || !sameOrigin(actorId, fetched.finalUrl)) {
      return { ok: false, id, reason: "unreadable" };
    }
    const types = asArray(actor["type"]).filter((t): t is string => typeof t === "string");
    if (!types.some((t) => ACTOR_TYPES.has(t))) return { ok: false, id, reason: "unreadable" };
    return {
      ok: true,
      profile: {
        protocol: "ap",
        id,
        handle: await accountAddress(actor, actorId, this.deps.ap),
        displayName: plainText(actor["name"], 200),
        avatarUrl: httpsUrl(asArray(actor["icon"])[0]),
        summary: plainText(actor["summary"], SUMMARY_MAX),
        ...(types.includes("Group") ? { group: true as const } : {}),
      },
    };
  }
}

function atProfile(did: string, profile: Record<string, unknown>): AccountProfile {
  const handle = typeof profile["handle"] === "string" && profile["handle"] !== "handle.invalid" && profile["handle"].length <= 253
    ? profile["handle"]
    : null;
  return {
    protocol: "at",
    id: did,
    handle,
    displayName: atText(profile["displayName"], 200),
    avatarUrl: httpsUrl(profile["avatar"]),
    summary: atText(profile["description"], SUMMARY_MAX),
  };
}

/** ATProto text is plain text (no HTML to strip): whitespace collapsed and cut, nothing else. */
function atText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/gu, " ").trim();
  return text ? text.slice(0, max) : null;
}

/** The same actor URI, once both are normalised (host case, default port); never a prefix or another path. */
function sameActor(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    x.hash = "";
    y.hash = "";
    return x.href === y.href;
  } catch {
    return false;
  }
}

/**
 * Whether this server's moderation refuses an account now: its domain is blocked, or a subject rule rejects or
 * filters it. A check that cannot run refuses it too; an id whose host cannot be read is refused on its own.
 * `handle`: an ATProto account's, which names the fediverse server of a bridged copy. `askedFor`: someone named this
 * account themselves, so one on a limited server passes.
 */
export async function screenRefuses(
  screen: ProfileScreen | undefined,
  id: string,
  logger?: { warn(message: string, meta?: Record<string, unknown>): void },
  about: { handle?: string | null; askedFor?: boolean } = {},
): Promise<boolean> {
  if (!screen) return false;
  const domainRefused = (name: string) => about.askedFor && screen.isDomainSuspended
    ? screen.isDomainSuspended(name) : screen.isDomainBlocked(name);
  let host: string | null = null;
  try {
    if (id.startsWith("did:web:")) host = decodeURIComponent(id.slice("did:web:".length)).split(":")[0] ?? null;
    else if (!id.startsWith("did:")) host = new URL(id).hostname; // as the remote fetch service screens it
  } catch {
    return true;
  }
  try {
    if (host && (await domainRefused(host.toLowerCase()))) return true;
    const copiedFrom = id.startsWith("did:") ? bridgedHandleHost(about.handle) : null;
    if (copiedFrom && (await domainRefused(copiedFrom))) return true;
    if (host && !id.startsWith("did:") && screen.isSubjectRefused) {
      return await screen.isSubjectRefused({ url: id, actorUri: id, originHost: host.toLowerCase() });
    }
    return false;
  } catch (error) {
    logger?.warn("discovery: moderation check failed for an account", { error: error instanceof Error ? error.message : String(error) });
    return true;
  }
}
