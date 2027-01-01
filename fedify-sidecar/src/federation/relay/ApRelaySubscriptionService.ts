/**
 * ApRelaySubscriptionService
 *
 * Manages ActivityPub relay subscriptions using the ActivityRelay / LitePub
 * relay protocol:
 *
 *   1. On startup (and every resubscribeIntervalMs), send a signed Follow
 *      activity to each configured relay actor.
 *   2. The relay responds with Accept{Follow} (handled by the normal inbound
 *      pipeline — no special Accept wiring required here).
 *   3. The relay then delivers Announce{object} activities to the sidecar's
 *      shared inbox.  Fedify's inbox listener verifies the HTTP signature and
 *      routes the Announce into the Redis Streams inbound queue, where the
 *      inbound worker forwards it to ActivityPods and publishes it to Stream2
 *      for search indexing.  No additional inbound plumbing is needed.
 *
 * Relay actor URL format (ActivityRelay / LitePub standard):
 *   https://relay.example.com/actor
 *
 * Configured via the AP_RELAY_ACTOR_URLS environment variable
 * (comma-separated list of relay actor URLs).
 *
 * Security notes:
 *   - Relay actor URLs are validated: must be https, no credentials, no
 *     private-IP hosts.
 *   - The Follow activity JSON never embeds secrets; it is signed downstream
 *     by ActivityPods via the outbound queue.
 *   - Fetch errors, actor-document parse failures, and queue errors are all
 *     non-fatal — relay subscription must never block or crash the sidecar.
 */

import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { Redis } from "ioredis";
import {
  createOutboxIntent,
  type RedisStreamsQueue,
} from "../../queue/sidecar-redis-queue.js";
import { metrics } from "../../metrics/index.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ApRelaySubscriptionConfig {
  /** Validated relay actor URLs to follow. */
  relayActorUrls: string[];
  /**
   * More relays to follow, asked again on every pass: the fedi.buzz tag relays
   * for the hashtags people follow. A relay that drops out of this list is
   * unfollowed like one removed from the configuration.
   */
  dynamicRelayActorUrls?: () => Promise<string[]>;
  /**
   * Accounts (not relays) to follow, asked again on every pass, for their own new posts: Loops creators. They are followed
   * like anyone follows an account, once: never again after a Reject, a few times at most without an answer. Our posts are
   * never sent to them. One that drops out of the list is unfollowed.
   */
  followedAccounts?: () => Promise<{ uri: string; inbox: string }[]>;
  /**
   * The local ActivityPub actor URI used as the Follow sender.
   * Must be an actor whose private key is held by ActivityPods so the
   * outbound worker can sign the delivery.
   */
  localActorUri: string;
  /** Public domain of this sidecar (used to mint activity IDs). */
  domain: string;
  /**
   * How often (ms) to re-check and re-send Follow activities to relays
   * that haven't been followed recently.
   * Default: 24 hours.
   */
  resubscribeIntervalMs?: number;
  /**
   * How long (ms) after a Follow is sent before the relay is considered
   * stale and should be re-followed.
   * Default: 23 hours (slightly less than resubscribeInterval so there is
   * always a re-follow window).
   */
  followStalenessMs?: number;
  /**
   * Maximum number of actor-document fetch attempts before a relay is
   * placed in exponential-backoff hold.
   * Default: 5.
   */
  maxFetchAttempts?: number;
  /**
   * Relay actor URLs to follow the LitePub way (Follow{object: relay actor}).
   * All others are followed the Mastodon way (Follow{object: as:Public}).
   */
  litePubRelayActorUrls?: string[];
  /**
   * Relays that Akkoma and Pleroma servers run for their own posts (serverRelayActorUrls), followed as well, the LitePub
   * way. Our posts are never sent to them. One that says no isn't asked again, nor is one that never answers.
   */
  serverRelayActorUrls?: string[];
  /** Whether our block lists block or limit this server. Its relay is then not followed, or unfollowed. */
  isServerBlocked?: (relayActorUrl: string) => boolean;
  /** User-Agent for outbound HTTP requests to fetch relay actor documents. */
  userAgent?: string;
  /** Timeout (ms) for fetching a relay actor document. Default: 10 000. */
  actorFetchTimeoutMs?: number;
  /**
   * Once a relay has Accepted our Follow, how long before we re-send it.
   * Default: 7 days (never shorter than followStalenessMs).
   */
  acceptedRefollowMs?: number;
}

export interface ApRelaySubscriptionLogger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

interface RelayState {
  lastFollowAt: number;
  errorCount: number;
  lastErrorAt: number;
  nextRetryAt: number;
  /** Inbox URL learned from the relay actor document. */
  inboxUrl?: string;
  /** id of the most recent Follow we sent to this relay. */
  followId?: string;
  /** When the relay last answered our Follow with Accept. */
  acceptedAt?: number;
  /** When the relay last answered our Follow with Reject. */
  rejectedAt?: number;
  /**
   * The Follow form we sent: "litepub" (object: relay actor) or "mastodon" (object: Public).
   * The Undo must repeat it, even after the relay's `litepub:` prefix is removed from the list.
   */
  dialect?: RelayDialect;
  /** An account from followedAccounts, not a relay. */
  account?: boolean;
  /** A server's own relay (serverRelayActorUrls). */
  server?: boolean;
  /** Follows sent to an account, or a server's own relay, that hasn't answered. */
  unanswered?: number;
}

type RelayDialect = "litepub" | "mastodon";

/** A relay inbox our local public activities may be published to. */
export interface AcceptedRelayTarget {
  relayActorUrl: string;
  inboxUrl: string;
  deliveryUrl: string;
  targetDomain: string;
}

export interface RelayStatus {
  relayActorUrl: string;
  state: "accepted" | "rejected" | "pending" | "never_followed";
  lastFollowAt: number;
  acceptedAt: number;
  rejectedAt: number;
  errorCount: number;
  nextRetryAt: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_RESUBSCRIBE_INTERVAL_MS = 24 * 60 * 60 * 1_000; // 24 h
const DEFAULT_FOLLOW_STALENESS_MS = 23 * 60 * 60 * 1_000;     // 23 h
const DEFAULT_MAX_FETCH_ATTEMPTS = 5;
const DEFAULT_ACTOR_FETCH_TIMEOUT_MS = 10_000;
/** Accepted relays are re-followed weekly rather than daily. */
const DEFAULT_ACCEPTED_REFOLLOW_MS = 7 * 24 * 60 * 60 * 1_000;
/** An account, or a server's own relay, that never answers a Follow is asked this many times, a week apart. */
const MAX_UNANSWERED_FOLLOWS = 3;
/** How long the accepted-relay target list may be served from memory. */
const ACCEPTED_TARGETS_CACHE_MS = 30_000;

/**
 * relay.fedi.buzz instance feeds: follow-only, so they bring posts in but
 * never pass ours on (see isFollowOnlyRelay).
 */
export const DEFAULT_FEED_RELAY_ACTOR_URLS: readonly string[] = [
  "mastodon.social", "mastodon.online", "flipboard.social", "cosocial.ca",
  "web.brid.gy", "twit.social", "blacktwitter.io",
  "social.coop", "mstdn.games", "werd.social", "beige.party", "glammr.us",
  "dmv.community", "mastodon.mit.edu", "c.im", "channel.org",
  "dair-community.social", "macaw.social", "ursal.zone", "geekdom.social",
  "blorbo.social", "sunny.garden",
  // Added Dec 12, 2026.
  "inkwell.social", "pixelfed.social", "social.vivaldi.net", "fedizen.net",
  "mastodon.world", "app.wafrn.net", "texasobserver.social", "expressional.social",
  "social.lol", "mstdn.social", "iosdev.space", "mastodon.gamedev.place",
  "indieweb.social", "masto.art", "catodon.rocks", "ani.work", "masto.ai",
].map((host) => `https://relay.fedi.buzz/instance/${host}`);

/** Servers made for short videos (Loops), whose posts Clips is made of. */
export const DEFAULT_VIDEO_SERVERS = "loops.video";

/**
 * Loops' own relay: every public video of loops.video as it is posted, for any server that follows its actor. The
 * fedi.buzz feed has only those that reached a Mastodon server it reads.
 */
export const LOOPS_RELAY_ACTOR_URL = "https://relay.loopsplatform.com/actor";

/**
 * The feeds of the servers named in AP_VIDEO_RELAY_HOSTS (comma separated; "none" for no server): the fedi.buzz one of
 * each, and Loops' own relay with loops.video.
 */
export function videoServerRelays(hosts: string | undefined, base = "https://relay.fedi.buzz"): string[] {
  const named = hosts?.trim() || DEFAULT_VIDEO_SERVERS;
  return [...new Set(named.split(",").map((host) => host.trim().toLowerCase()))]
    .filter((host) => host !== "none" && HOSTNAME.test(host))
    .flatMap((host) => [`${base.replace(/\/+$/u, "")}/instance/${host}`, ...(host === "loops.video" ? [LOOPS_RELAY_ACTOR_URL] : [])]);
}

/**
 * Akkoma and Pleroma servers followed through the relay each one runs itself (https://<host>/relay), which carries every
 * public post written there. Only servers whose own nodeinfo lists the "relay" feature belong here: Akkoma leaves it off
 * unless the admin turns it on. Checked Jan 1, 2027: in use, and on none of the block lists this sidecar reads or keeps.
 */
export const DEFAULT_SERVER_RELAY_HOSTS: readonly string[] = [
  "fe.disroot.org", // Disroot's community server
  "genserver.social", // Erlang and Elixir
  "infosec.place", // security
  "bdx.town", // Bordeaux, in French
  "akkoma.noellabo.jp", // in Japanese
  "pleroma.debian.social", // Debian (Pleroma)
];

const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/u;

/**
 * The relays of the servers named in AP_SERVER_RELAY_HOSTS (comma separated; empty for the list above, "none" for no
 * server). They come on top of AP_RELAY_ACTOR_URLS, except one named there too; that set to "none" means none of these.
 */
export function serverRelayActorUrls(hosts: string | undefined, relayList?: string): string[] {
  if (isRelayListOff(relayList)) return [];
  const named = hosts?.trim() ? hosts.split(",") : DEFAULT_SERVER_RELAY_HOSTS;
  const listed = new Set(parseRelayActorUrls(relayList));
  return [...new Set(named.map((host) => host.trim().toLowerCase()))]
    .filter((host) => host !== "none" && HOSTNAME.test(host))
    .map((host) => `https://${host}/relay`)
    .filter((url) => !listed.has(url));
}

/**
 * Open relays that pass our public posts on to their subscribers.
 * relay.toot.io runs yukimochi Activity-Relay (the relay software our Tier 2/3
 * CI lane runs), auto-accepts subscriptions and is followed the Mastodon way.
 * Added Dec 13, 2026.
 */
export const DEFAULT_PUBLISHING_RELAY_ACTOR_URLS: readonly string[] = [
  "https://relay.toot.io/actor",
];

/**
 * Default relay set used when AP_RELAY_ACTOR_URLS is unset or blank.
 * Set AP_RELAY_ACTOR_URLS=none to subscribe to no relays.
 */
export const DEFAULT_RELAY_ACTOR_URLS: readonly string[] = [
  ...DEFAULT_FEED_RELAY_ACTOR_URLS,
  ...DEFAULT_PUBLISHING_RELAY_ACTOR_URLS,
];

const REDIS_KEY_PREFIX = "ap:relay:state:";
/** Set of every relay actor URL we have sent a Follow to. */
const KNOWN_RELAYS_KEY = "ap:relay:known";
const REDIS_STATE_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
/** What an account answered is kept longer, also once it is no longer on the list. */
const ACCOUNT_STATE_TTL_SECONDS = 60 * 60 * 24 * 365;

/** Base delay for backoff: 5 min → 10 → 20 → 40 → 80 → max 4 h */
const BACKOFF_BASE_MS = 5 * 60 * 1_000;
/** Largest relay actor document read. */
const MAX_RELAY_ACTOR_DOCUMENT_BYTES = 256 * 1024;
const BACKOFF_MAX_MS = 4 * 60 * 60 * 1_000;

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

function isPrivateLiteralIp(rawHostname: string): boolean {
  // URL.hostname keeps the brackets of an IPv6 literal ("[::1]").
  const hostname = rawHostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const version = isIP(hostname);
  if (version === 4) return isPrivateIpv4(hostname);
  if (version === 6) {
    // An IPv4-mapped or -compatible address is the IPv4 address it carries.
    const mapped = /^(?:0*:)*(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(hostname);
    if (mapped?.[1]) return isPrivateIpv4(mapped[1]);
    return (
      hostname === "::" ||
      hostname === "::1" ||
      hostname.startsWith("fc") ||
      hostname.startsWith("fd") ||
      /^fe[89ab]/.test(hostname) ||
      hostname.startsWith("::ffff:")
    );
  }
  return false;
}

function isPrivateIpv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const a = octets[0] as number;
  const b = octets[1] as number;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

/**
 * Relays that only send. buzzrelay (relay.fedi.buzz) describes itself as "a follow-only ActivityPub
 * relay that connects to Mastodon's Streaming API": it streams the instances and hashtags it is
 * asked for and does not pass on posts its subscribers send it. Loops' relay carries loops.video's videos only.
 */
const FOLLOW_ONLY_RELAY_HOSTS: ReadonlySet<string> = new Set(["relay.fedi.buzz", new URL(LOOPS_RELAY_ACTOR_URL).hostname]);

export function isFollowOnlyRelay(relayActorUrl: string): boolean {
  try {
    return FOLLOW_ONLY_RELAY_HOSTS.has(new URL(relayActorUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Validate and normalise a relay actor URL.
 * Returns null if the URL is invalid or unsafe.
 */
export function validateRelayActorUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "[::1]") return null;
  if (isPrivateLiteralIp(host)) return null;
  u.hash = "";
  return u;
}

/**
 * Parse AP_RELAY_ACTOR_URLS (comma-separated) and return the deduplicated,
 * validated set of relay actor URLs.
 */
export function parseRelayActorUrls(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0 || isRelayListOff(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const segment of raw.split(",")) {
    const validated = validateRelayActorUrl(stripRelayDialect(segment));
    if (!validated) continue;
    const href = validated.href;
    if (seen.has(href)) continue;
    seen.add(href);
    result.push(href);
  }
  return result;
}

function isRelayListOff(raw: string | undefined): boolean {
  return ["none", "off", "false"].includes(raw?.trim().toLowerCase() ?? "");
}

const LITEPUB_PREFIX = "litepub:";

function stripRelayDialect(segment: string): string {
  const trimmed = segment.trim();
  return trimmed.toLowerCase().startsWith(LITEPUB_PREFIX) ? trimmed.slice(LITEPUB_PREFIX.length) : trimmed;
}

/**
 * Relays listed as `litepub:<actor URL>` are followed the LitePub/Pleroma
 * way (Follow{object: relay actor}). Every other relay gets the Mastodon
 * relay Follow (Follow{object: as:Public}), which Activity-Relay, pub-relay,
 * aode-relay and relay.fedi.buzz all accept; Activity-Relay v2 accepts only
 * that form and answers 400 to a Follow of its actor.
 */
export function parseLitePubRelayActorUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((segment) => segment.trim())
    .filter((segment) => segment.toLowerCase().startsWith(LITEPUB_PREFIX))
    .map((segment) => validateRelayActorUrl(segment.slice(LITEPUB_PREFIX.length))?.href)
    .filter((href): href is string => typeof href === "string");
}

/**
 * Resolve the relay list from the environment value.
 *
 * Unset or blank (Compose passes `${AP_RELAY_ACTOR_URLS:-}` as an empty
 * string) means "use the default relay set" so relays are on by default.
 * `none` / `off` / `false` is the explicit escape hatch for no relays.
 */
export function resolveRelayActorUrls(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) {
    return parseRelayActorUrls(DEFAULT_RELAY_ACTOR_URLS.join(","));
  }
  return parseRelayActorUrls(raw);
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class ApRelaySubscriptionService {
  private readonly staticRelayActorUrls: string[];
  private readonly dynamicRelayActorUrls: (() => Promise<string[]>) | null;
  private readonly followedAccounts: ApRelaySubscriptionConfig["followedAccounts"] | null;
  /** The inbox of each account from the last good read of followedAccounts; null before the first. */
  private accounts: Map<string, string> | null = null;
  /** The configured relays plus the dynamic ones and the accounts from the last pass. */
  private relayActorUrls: string[];
  private passTimer: ReturnType<typeof setTimeout> | null = null;
  private passRunning: Promise<void> | null = null;
  private readonly localActorUri: string;
  private readonly domain: string;
  private readonly resubscribeIntervalMs: number;
  private readonly followStalenessMs: number;
  private readonly maxFetchAttempts: number;
  private readonly userAgent: string;
  private readonly actorFetchTimeoutMs: number;
  private readonly redis: Redis;
  private readonly queue: RedisStreamsQueue;
  private readonly logger: ApRelaySubscriptionLogger;

  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private readonly acceptedRefollowMs: number;
  private readonly litePubRelays: Set<string>;
  private readonly serverRelays: ReadonlySet<string>;
  private readonly isServerBlocked: (relayActorUrl: string) => boolean;
  private acceptedTargetsCache: { at: number; targets: AcceptedRelayTarget[] } | null = null;

  constructor(
    redis: Redis,
    queue: RedisStreamsQueue,
    config: ApRelaySubscriptionConfig,
    logger?: ApRelaySubscriptionLogger,
  ) {
    this.redis = redis;
    this.queue = queue;
    this.localActorUri = config.localActorUri;
    this.domain = config.domain;
    this.staticRelayActorUrls = config.relayActorUrls;
    this.dynamicRelayActorUrls = config.dynamicRelayActorUrls ?? null;
    this.followedAccounts = config.followedAccounts ?? null;
    this.serverRelays = new Set(config.serverRelayActorUrls ?? []);
    this.isServerBlocked = config.isServerBlocked ?? (() => false);
    this.relayActorUrls = [...config.relayActorUrls, ...this.serverRelays];
    this.resubscribeIntervalMs = config.resubscribeIntervalMs ?? DEFAULT_RESUBSCRIBE_INTERVAL_MS;
    this.followStalenessMs = config.followStalenessMs ?? DEFAULT_FOLLOW_STALENESS_MS;
    this.maxFetchAttempts = config.maxFetchAttempts ?? DEFAULT_MAX_FETCH_ATTEMPTS;
    this.userAgent = config.userAgent ?? "Fedify-Sidecar/1.0 (ActivityPods) relay-subscriber";
    this.actorFetchTimeoutMs = config.actorFetchTimeoutMs ?? DEFAULT_ACTOR_FETCH_TIMEOUT_MS;
    this.litePubRelays = new Set([...(config.litePubRelayActorUrls ?? []), ...this.serverRelays]);
    this.acceptedRefollowMs = Math.max(
      this.followStalenessMs,
      config.acceptedRefollowMs ?? DEFAULT_ACCEPTED_REFOLLOW_MS,
    );
    this.logger = logger ?? {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    };
  }

  /**
   * Start the relay subscription service.
   *
   * Sends Follow activities to all configured relays immediately, then
   * schedules a periodic re-subscription check.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    if (this.relayActorUrls.length === 0) {
      // Still run the passes: they unfollow every relay we followed before the list was emptied.
      this.logger.info("[relay] No relays configured; unfollowing any relays followed before");
    }

    this.logger.info("[relay] Starting relay subscription service", {
      relayCount: this.relayActorUrls.length,
      localActorUri: this.localActorUri,
      resubscribeIntervalMs: this.resubscribeIntervalMs,
    });

    // Initial subscription pass — run async so startup is not blocked.
    this.runSubscriptionPass().catch((err) => {
      this.logger.error("[relay] Initial subscription pass error", { err: String(err) });
    });

    // Periodic re-subscription.
    this.timer = setInterval(() => {
      this.runSubscriptionPass().catch((err) => {
        this.logger.error("[relay] Periodic subscription pass error", { err: String(err) });
      });
    }, this.resubscribeIntervalMs);

    // Allow Node to exit even if this timer is still running.
    if (this.timer.unref) {
      this.timer.unref();
    }
  }

  /**
   * Runs a subscription pass soon (once, however often it is asked within the
   * delay), so a newly followed hashtag's relay is followed within a minute
   * rather than at the next daily pass.
   */
  requestPass(delayMs = 30_000): void {
    if (!this.started || this.passTimer) return;
    this.passTimer = setTimeout(() => {
      this.passTimer = null;
      this.runSubscriptionPass().catch((err) => {
        this.logger.error("[relay] Requested subscription pass error", { err: String(err) });
      });
    }, delayMs);
    if (this.passTimer.unref) this.passTimer.unref();
  }

  /** Stop the periodic re-subscription timer. */
  shutdown(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.passTimer) {
      clearTimeout(this.passTimer);
      this.passTimer = null;
    }
    this.started = false;
  }

  // --------------------------------------------------------------------------
  // Internal: subscription pass
  // --------------------------------------------------------------------------

  /**
   * For each configured relay actor URL, check if a Follow should be sent
   * (either first-time or stale) and, if so, send it.
   */
  private async runSubscriptionPass(): Promise<void> {
    // One pass at a time: a requested pass that lands during the daily one waits for it.
    while (this.passRunning) await this.passRunning.catch(() => undefined);
    this.passRunning = this.subscriptionPass();
    try {
      await this.passRunning;
    } finally {
      this.passRunning = null;
    }
  }

  private async subscriptionPass(): Promise<void> {
    const now = Date.now();
    let relays = this.relayActorUrls.filter((url) => !this.accounts?.has(url) && !this.serverRelays.has(url));
    if (this.dynamicRelayActorUrls) {
      try {
        const dynamic = await this.dynamicRelayActorUrls();
        relays = [...new Set([...this.staticRelayActorUrls, ...dynamic])];
      } catch (err) {
        // Keep the last list: unfollowing every tag relay because Valkey was slow would lose posts.
        this.logger.warn("[relay] Could not read the tag relays; keeping the last list", { err: String(err) });
      }
    }
    relays = [...new Set([...relays, ...[...this.serverRelays].filter((url) => !this.isServerBlocked(url))])];
    if (this.followedAccounts) {
      try {
        const found = await this.followedAccounts();
        this.accounts = new Map(found.filter(({ uri }) => !relays.includes(uri)).map(({ uri, inbox }) => [uri, inbox]));
      } catch (err) {
        // As for the tag relays: a list that can't be read is not an empty one.
        this.logger.warn("[relay] Could not read the accounts to follow; keeping the last list", { err: String(err) });
      }
    }
    this.relayActorUrls = [...relays, ...(this.accounts?.keys() ?? [])];
    this.acceptedTargetsCache = null;
    await this.unsubscribeRemovedRelays();
    for (const relayActorUrl of this.relayActorUrls) {
      try {
        await this.maybeSubscribe(relayActorUrl, now);
      } catch (err) {
        // Per-relay errors must never abort the pass.
        this.logger.error("[relay] Unexpected error for relay in subscription pass", {
          relayActorUrl,
          err: String(err),
        });
      }
    }
  }

  private async maybeSubscribe(relayActorUrl: string, now: number): Promise<void> {
    const state = await this.loadState(relayActorUrl);
    const accountInbox = this.accounts?.get(relayActorUrl);
    if (accountInbox !== undefined) return this.maybeFollowAccount(relayActorUrl, accountInbox, state, now);

    // Backoff: relay has errored too many times recently — skip until nextRetryAt.
    if (state.nextRetryAt > now) {
      metrics.apRelaySubscriptionAttempts.inc({ relay: relayActorUrl, status: "backoff_skip" });
      this.logger.info("[relay] Relay in backoff window, skipping", {
        relayActorUrl,
        retryAt: new Date(state.nextRetryAt).toISOString(),
      });
      return;
    }

    // Already followed recently and not stale — skip. An Accepted relay only
    // needs an occasional refresh; one that has not answered is retried on
    // the shorter staleness window.
    const accepted = isAccepted(state);
    const unanswered = state.unanswered ?? 0;
    const serverRelay = this.serverRelays.has(relayActorUrl);
    if (serverRelay && !accepted && ((state.rejectedAt ?? 0) > 0 || unanswered >= MAX_UNANSWERED_FOLLOWS)) {
      // Written again so that its no, or its silence, doesn't expire.
      await this.saveState(relayActorUrl, state);
      return;
    }
    const staleAfter = accepted || serverRelay ? this.acceptedRefollowMs : this.followStalenessMs;
    if (state.lastFollowAt > 0 && now - state.lastFollowAt < staleAfter) {
      metrics.apRelaySubscriptionAttempts.inc({ relay: relayActorUrl, status: "fresh_skip" });
      this.logger.info("[relay] Relay follow is still fresh, skipping", {
        relayActorUrl,
        followAge: now - state.lastFollowAt,
      });
      return;
    }

    // Fetch relay actor document to get inbox URL.
    const inboxUrl = await this.fetchRelayInbox(relayActorUrl, state, now);
    if (!inboxUrl) return; // state already updated by fetchRelayInbox

    // Enqueue Follow activity via the outbound intent queue.
    const followId = await this.enqueueFollow(relayActorUrl, inboxUrl);
    if (!followId) return;

    metrics.apRelaySubscriptionAttempts.inc({ relay: relayActorUrl, status: "follow_enqueued" });

    // Mark follow as sent. Acceptance state is kept: a refresh Follow does not
    // un-accept a relay that already accepted us.
    await this.saveState(relayActorUrl, {
      ...state,
      lastFollowAt: now,
      errorCount: 0,
      lastErrorAt: state.lastErrorAt,
      nextRetryAt: 0,
      inboxUrl,
      followId,
      dialect: this.litePubRelays.has(relayActorUrl) ? "litepub" : "mastodon",
      ...(serverRelay ? { server: true, unanswered: accepted ? 0 : unanswered + 1 } : {}),
    });
    this.acceptedTargetsCache = null;

    this.logger.info("[relay] Enqueued Follow to relay", { relayActorUrl, inboxUrl });
  }

  /** Follows an account once. An answer is kept for good, so a creator is not asked, or told of a follower, again. */
  private async maybeFollowAccount(uri: string, inboxUrl: string, state: RelayState, now: number): Promise<void> {
    const answered = isAccepted(state) || (state.rejectedAt ?? 0) > 0;
    const unanswered = state.unanswered ?? 0;
    if (answered || unanswered >= MAX_UNANSWERED_FOLLOWS) {
      // Written again so that it doesn't expire and have them asked anew.
      await this.saveState(uri, { ...state, account: true });
      return;
    }
    if (state.lastFollowAt > 0 && now - state.lastFollowAt < this.acceptedRefollowMs) return;
    const followId = await this.enqueueFollow(uri, inboxUrl);
    if (!followId) return;
    metrics.apRelaySubscriptionAttempts.inc({ relay: uri, status: "follow_enqueued" });
    await this.saveState(uri, { ...state, account: true, lastFollowAt: now, unanswered: unanswered + 1, inboxUrl, followId, dialect: "litepub" });
    this.logger.info("[relay] Enqueued Follow to account", { uri });
  }

  /** Followed with the account itself as the Follow's object, not Public. */
  private followsActorItself(url: string): boolean {
    return this.litePubRelays.has(url) || this.accounts?.has(url) === true;
  }

  // --------------------------------------------------------------------------
  // Internal: actor document fetch
  // --------------------------------------------------------------------------

  /**
   * Fetch the relay actor document and return its inbox URL.
   * Returns null on any error and updates state accordingly.
   */
  private async fetchRelayInbox(
    relayActorUrl: string,
    state: RelayState,
    now: number,
  ): Promise<string | null> {
    let doc: Record<string, unknown>;
    try {
      const resp = await fetch(relayActorUrl, {
        headers: {
          Accept: 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
          "User-Agent": this.userAgent,
        },
        signal: AbortSignal.timeout(this.actorFetchTimeoutMs),
      });

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }

      // An actor document is a few kilobytes; refuse anything far larger.
      const text = await resp.text();
      if (text.length > MAX_RELAY_ACTOR_DOCUMENT_BYTES) {
        throw new Error(`actor document over ${MAX_RELAY_ACTOR_DOCUMENT_BYTES} bytes`);
      }
      doc = JSON.parse(text) as Record<string, unknown>;
    } catch (err) {
      const newErrorCount = state.errorCount + 1;
      const backoffMs = Math.min(
        BACKOFF_BASE_MS * Math.pow(2, newErrorCount - 1),
        BACKOFF_MAX_MS,
      );
      const nextRetryAt = now + backoffMs;

      this.logger.warn("[relay] Failed to fetch relay actor document", {
        relayActorUrl,
        err: String(err),
        errorCount: newErrorCount,
        nextRetryIn: `${Math.round(backoffMs / 60_000)} min`,
      });

      metrics.apRelaySubscriptionAttempts.inc({ relay: relayActorUrl, status: "fetch_failed" });

      await this.saveState(relayActorUrl, {
        ...state,
        errorCount: newErrorCount,
        lastErrorAt: now,
        nextRetryAt,
      });
      return null;
    }

    // Extract inbox URL. The AP spec puts it at the top-level "inbox" key.
    const inbox = doc["inbox"];
    if (typeof inbox !== "string" || inbox.length === 0) {
      metrics.apRelaySubscriptionAttempts.inc({ relay: relayActorUrl, status: "invalid_inbox" });
      this.logger.warn("[relay] Relay actor document has no inbox URL", {
        relayActorUrl,
        docKeys: Object.keys(doc).slice(0, 10),
      });
      return null;
    }

    // Validate inbox URL: must be https, no credentials, no private IPs.
    let inboxUrl: URL;
    try {
      inboxUrl = new URL(inbox);
    } catch {
      this.logger.warn("[relay] Relay inbox URL is not a valid URL", {
        relayActorUrl,
        inbox,
      });
      return null;
    }
    if (inboxUrl.protocol !== "https:") {
      metrics.apRelaySubscriptionAttempts.inc({ relay: relayActorUrl, status: "invalid_inbox" });
      this.logger.warn("[relay] Relay inbox URL is not https", { relayActorUrl, inbox });
      return null;
    }
    if (inboxUrl.username || inboxUrl.password) {
      metrics.apRelaySubscriptionAttempts.inc({ relay: relayActorUrl, status: "invalid_inbox" });
      this.logger.warn("[relay] Relay inbox URL contains credentials", { relayActorUrl });
      return null;
    }
    if (isPrivateLiteralIp(inboxUrl.hostname.toLowerCase())) {
      metrics.apRelaySubscriptionAttempts.inc({ relay: relayActorUrl, status: "invalid_inbox" });
      this.logger.warn("[relay] Relay inbox URL resolves to private IP", { relayActorUrl });
      return null;
    }

    return inboxUrl.href;
  }

  // --------------------------------------------------------------------------
  // Internal: enqueue Follow
  // --------------------------------------------------------------------------

  private async enqueueFollow(relayActorUrl: string, inboxUrl: string): Promise<string | null> {
    const activityId = `https://${this.domain}/relay-subscriptions/${randomUUID()}`;

    // Mastodon form: object Public and no addressing. A Follow addressed to
    // Public reads to Activity-Relay as a public post to pass on, and it
    // drops it without subscribing us. LitePub form: addressed to the relay.
    const litePub = this.followsActorItself(relayActorUrl);
    const followActivity = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: activityId,
      type: "Follow",
      actor: this.localActorUri,
      object: litePub ? relayActorUrl : "https://www.w3.org/ns/activitystreams#Public",
      ...(litePub ? { to: [relayActorUrl] } : {}),
    };

    const inboxParsed = new URL(inboxUrl);
    const intent = createOutboxIntent({
      activityId,
      actorUri: this.localActorUri,
      activity: JSON.stringify(followActivity),
      targets: [
        {
          inboxUrl,
          deliveryUrl: inboxUrl,
          targetDomain: inboxParsed.hostname,
        },
      ],
      // A subscription is not a post: keep it out of the public event stream.
      meta: {
        visibility: "direct",
        isPublicIndexable: false,
      },
    });

    try {
      await this.queue.enqueueOutboxIntent(intent);
      await this.rememberRelay(relayActorUrl);
      return activityId;
    } catch (err) {
      metrics.apRelaySubscriptionAttempts.inc({ relay: relayActorUrl, status: "enqueue_failed" });
      this.logger.error("[relay] Failed to enqueue Follow activity", {
        relayActorUrl,
        inboxUrl,
        err: String(err),
      });
      return null;
    }
  }

  // --------------------------------------------------------------------------
  // Relay responses (Accept / Reject of our Follow)
  // --------------------------------------------------------------------------

  /**
   * Record a relay's answer to our Follow. Called by the inbound worker for
   * activities delivered to the relay actor's inbox after HTTP-signature
   * verification. Returns true when the activity was a recognised answer from
   * one of our configured relays.
   *
   * Only the configured relay actor itself may answer, and only for a Follow
   * we sent (matched by id, or by actor + object when the relay echoes a
   * Follow without its id).
   */
  async handleRelayResponse(senderActorUri: string, activity: Record<string, unknown>): Promise<boolean> {
    const type = activity["type"];
    if (type !== "Accept" && type !== "Reject") return false;
    const relayActorUrl = this.matchConfiguredRelay(senderActorUri);
    if (!relayActorUrl) return false;

    const state = await this.loadState(relayActorUrl);
    if (!this.answersOurFollow(activity["object"], relayActorUrl, state)) {
      metrics.apRelaySubscriptionAttempts.inc({ relay: relayActorUrl, status: "response_unmatched" });
      this.logger.warn("[relay] Relay answer does not match a Follow we sent", { relayActorUrl, type });
      return false;
    }

    const now = Date.now();
    const next: RelayState = type === "Accept"
      ? { ...state, acceptedAt: now }
      : { ...state, rejectedAt: now };
    await this.saveState(relayActorUrl, next);
    this.acceptedTargetsCache = null;
    metrics.apRelaySubscriptionAttempts.inc({
      relay: relayActorUrl,
      status: type === "Accept" ? "accepted" : "rejected",
    });
    this.logger.info(`[relay] Relay ${type === "Accept" ? "accepted" : "rejected"} our Follow`, { relayActorUrl });
    return true;
  }

  /**
   * Inboxes of relays that have accepted our Follow (and not rejected it
   * since). Local public activities are published to these so the relay can
   * re-share them. Served from a short in-memory cache.
   */
  async getAcceptedRelayTargets(): Promise<AcceptedRelayTarget[]> {
    const cached = this.acceptedTargetsCache;
    if (cached && Date.now() - cached.at < ACCEPTED_TARGETS_CACHE_MS) {
      return cached.targets;
    }
    const targets: AcceptedRelayTarget[] = [];
    for (const relayActorUrl of this.relayActorUrls) {
      // A follow-only relay never passes on what is sent to it: posting there would only cost a
      // signed request per post.
      if (isFollowOnlyRelay(relayActorUrl)) continue;
      // A server's own relay only sends its own posts.
      if (this.serverRelays.has(relayActorUrl)) continue;
      // Nor does a person we follow: our posts are not theirs to receive.
      if (this.accounts?.has(relayActorUrl)) continue;
      const state = await this.loadState(relayActorUrl);
      if (!isAccepted(state) || !state.inboxUrl) continue;
      let inbox: URL;
      try {
        inbox = new URL(state.inboxUrl);
      } catch {
        continue;
      }
      targets.push({
        relayActorUrl,
        inboxUrl: inbox.href,
        deliveryUrl: inbox.href,
        targetDomain: inbox.hostname,
      });
    }
    this.acceptedTargetsCache = { at: Date.now(), targets };
    return targets;
  }

  /** Per-relay subscription status, for operators and integration proofs. */
  async getRelayStatuses(): Promise<RelayStatus[]> {
    const out: RelayStatus[] = [];
    for (const relayActorUrl of this.relayActorUrls) {
      const state = await this.loadState(relayActorUrl);
      out.push({
        relayActorUrl,
        state: isAccepted(state)
          ? "accepted"
          : (state.rejectedAt ?? 0) > 0
            ? "rejected"
            : state.lastFollowAt > 0
              ? "pending"
              : "never_followed",
        lastFollowAt: state.lastFollowAt,
        acceptedAt: state.acceptedAt ?? 0,
        rejectedAt: state.rejectedAt ?? 0,
        errorCount: state.errorCount,
        nextRetryAt: state.nextRetryAt,
      });
    }
    return out;
  }

  /** True when the actor URI is the local relay-following actor. */
  isLocalRelayActor(actorUri: string): boolean {
    return actorUri === this.localActorUri;
  }

  private matchConfiguredRelay(senderActorUri: string): string | null {
    let sender: string;
    try {
      sender = new URL(senderActorUri).href;
    } catch {
      return null;
    }
    return this.relayActorUrls.find((url) => url === sender) ?? null;
  }

  private answersOurFollow(object: unknown, relayActorUrl: string, state: RelayState): boolean {
    if (typeof object === "string") {
      return typeof state.followId === "string" && object === state.followId;
    }
    if (!object || typeof object !== "object" || Array.isArray(object)) return false;
    const follow = object as Record<string, unknown>;
    if (typeof follow["id"] === "string" && typeof state.followId === "string" && follow["id"] === state.followId) {
      return true;
    }
    const followObject = follow["object"];
    const followObjectId = typeof followObject === "string"
      ? followObject
      : followObject && typeof followObject === "object"
        ? (followObject as Record<string, unknown>)["id"]
        : undefined;
    const followActor = follow["actor"];
    const followActorId = typeof followActor === "string"
      ? followActor
      : followActor && typeof followActor === "object"
        ? (followActor as Record<string, unknown>)["id"]
        : undefined;
    const isOurFollowId = typeof follow["id"] === "string"
      && (follow["id"] as string).startsWith(`https://${this.domain}/relay-subscriptions/`);
    return (
      (follow["type"] === undefined || follow["type"] === "Follow") &&
      followActorId === this.localActorUri &&
      (followObjectId === relayActorUrl || followObjectId === "https://www.w3.org/ns/activitystreams#Public") &&
      (follow["id"] === undefined || isOurFollowId)
    );
  }

  // --------------------------------------------------------------------------
  // Internal: Redis state
  // --------------------------------------------------------------------------

  private redisKey(relayActorUrl: string): string {
    return `${REDIS_KEY_PREFIX}${Buffer.from(relayActorUrl).toString("base64url")}`;
  }

  /** Remember every relay we followed, so one later dropped from the config can be unfollowed. */
  private async rememberRelay(relayActorUrl: string): Promise<void> {
    try {
      await this.redis.sadd(KNOWN_RELAYS_KEY, relayActorUrl);
    } catch (err) {
      this.logger.warn("[relay] Failed to record followed relay", { relayActorUrl, err: String(err) });
    }
  }

  /**
   * Send Undo{Follow} to each relay we once followed that is no longer configured, so it stops
   * sending to us, then forget it. Without this a removed relay keeps delivering.
   */
  private async unsubscribeRemovedRelays(): Promise<void> {
    let known: string[];
    try {
      known = await this.redis.smembers(KNOWN_RELAYS_KEY);
    } catch (err) {
      this.logger.warn("[relay] Failed to read followed relays", { err: String(err) });
      return;
    }
    const configured = new Set(this.relayActorUrls);
    for (const relayActorUrl of known) {
      if (configured.has(relayActorUrl)) continue;
      try {
        const state = await this.loadState(relayActorUrl);
        // An account stays while the list of accounts hasn't been read since the start.
        if (state.account && this.followedAccounts && !this.accounts) continue;
        // An account, or a server's own relay, that said no has nothing to undo.
        const askedSparingly = state.account === true || state.server === true;
        const refused = askedSparingly && (state.rejectedAt ?? 0) > 0 && !isAccepted(state);
        if (!refused && state.inboxUrl && state.followId && (state.lastFollowAt > 0 || isAccepted(state))) {
          const undone = await this.enqueueUndoFollow(
            relayActorUrl,
            state.inboxUrl,
            state.followId,
            state.dialect,
          );
          if (!undone) continue; // try again on the next pass
        }
        if (askedSparingly && !isAccepted(state)) {
          // Its no, or how often it was asked, still counts if it comes back on the list.
          const { lastFollowAt, rejectedAt, unanswered } = state;
          await this.writeState(relayActorUrl, {
            ...(state.account ? { account: true } : { server: true }), lastFollowAt, errorCount: 0, lastErrorAt: 0, nextRetryAt: 0,
            ...(rejectedAt === undefined ? {} : { rejectedAt }),
            ...(unanswered === undefined ? {} : { unanswered }),
          });
        } else {
          await this.redis.del(this.redisKey(relayActorUrl));
        }
        await this.redis.srem(KNOWN_RELAYS_KEY, relayActorUrl);
        this.acceptedTargetsCache = null;
        metrics.apRelaySubscriptionAttempts.inc({ relay: relayActorUrl, status: "unsubscribed" });
        this.logger.info("[relay] Unfollowed relay removed from configuration", { relayActorUrl });
      } catch (err) {
        this.logger.error("[relay] Failed to unfollow removed relay", { relayActorUrl, err: String(err) });
      }
    }
  }

  private async enqueueUndoFollow(
    relayActorUrl: string,
    inboxUrl: string,
    followId: string,
    dialect?: RelayDialect,
  ): Promise<boolean> {
    // Repeat the form of the Follow we sent. State saved before the dialect was recorded falls back
    // to the current list.
    const litePub = dialect ? dialect === "litepub" : this.litePubRelays.has(relayActorUrl);
    const activityId = `https://${this.domain}/relay-subscriptions/${randomUUID()}`;
    const undo = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: activityId,
      type: "Undo",
      actor: this.localActorUri,
      object: {
        id: followId,
        type: "Follow",
        actor: this.localActorUri,
        object: litePub ? relayActorUrl : "https://www.w3.org/ns/activitystreams#Public",
      },
      ...(litePub ? { to: [relayActorUrl] } : {}),
    };
    try {
      await this.queue.enqueueOutboxIntent(
        createOutboxIntent({
          activityId,
          actorUri: this.localActorUri,
          activity: JSON.stringify(undo),
          targets: [{ inboxUrl, deliveryUrl: inboxUrl, targetDomain: new URL(inboxUrl).hostname }],
          meta: { visibility: "direct", isPublicIndexable: false },
        }),
      );
      return true;
    } catch (err) {
      this.logger.error("[relay] Failed to enqueue Undo Follow", { relayActorUrl, err: String(err) });
      return false;
    }
  }

  private async loadState(relayActorUrl: string): Promise<RelayState> {
    const blank: RelayState = { lastFollowAt: 0, errorCount: 0, lastErrorAt: 0, nextRetryAt: 0 };
    try {
      const raw = await this.redis.get(this.redisKey(relayActorUrl));
      if (!raw) return blank;
      const parsed = JSON.parse(raw) as Partial<RelayState>;
      return {
        lastFollowAt: parsed.lastFollowAt ?? 0,
        errorCount: parsed.errorCount ?? 0,
        lastErrorAt: parsed.lastErrorAt ?? 0,
        nextRetryAt: parsed.nextRetryAt ?? 0,
        ...(typeof parsed.inboxUrl === "string" ? { inboxUrl: parsed.inboxUrl } : {}),
        ...(typeof parsed.followId === "string" ? { followId: parsed.followId } : {}),
        ...(typeof parsed.acceptedAt === "number" ? { acceptedAt: parsed.acceptedAt } : {}),
        ...(typeof parsed.rejectedAt === "number" ? { rejectedAt: parsed.rejectedAt } : {}),
        ...(parsed.dialect === "litepub" || parsed.dialect === "mastodon" ? { dialect: parsed.dialect } : {}),
        ...(parsed.account === true ? { account: true } : {}),
        ...(parsed.server === true ? { server: true } : {}),
        ...(typeof parsed.unanswered === "number" ? { unanswered: parsed.unanswered } : {}),
      };
    } catch {
      return blank;
    }
  }

  private async saveState(relayActorUrl: string, state: RelayState): Promise<void> {
    try {
      await this.writeState(relayActorUrl, state);
    } catch (err) {
      this.logger.error("[relay] Failed to persist relay state", {
        relayActorUrl,
        err: String(err),
      });
    }
  }

  private async writeState(relayActorUrl: string, state: RelayState): Promise<void> {
    await this.redis.set(
      this.redisKey(relayActorUrl),
      JSON.stringify(state),
      "EX",
      state.account || state.server ? ACCOUNT_STATE_TTL_SECONDS : REDIS_STATE_TTL_SECONDS,
    );
  }
}

function isAccepted(state: RelayState): boolean {
  const acceptedAt = state.acceptedAt ?? 0;
  return acceptedAt > 0 && acceptedAt >= (state.rejectedAt ?? 0);
}
