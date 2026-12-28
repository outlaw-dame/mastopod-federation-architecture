/**
 * Passes stories from other apps and servers on to the Pod, which keeps each one once for all its accounts while it is
 * up and shows it to those who may see it (its services/stories.service.mts).
 *
 *   ATProto      verified records of the accounts someone here follows come from at.ingress.v1; what our own accounts
 *                post with another app from at.commit.v1; anyone else's are read from their own repo when their
 *                profile is opened.
 *   ActivityPub  a follower's server is sent an `Add` with a key; the story is fetched with it here, once.
 *
 * Off with STORIES_FROM_ELSEWHERE=false.
 */
import type { AtCommitV1 } from "../at-adapter/events/AtRepoEvents.js";
import type { AtIngressEvent } from "../at-adapter/ingress/AtIngressEvents.js";
import type { ForwarderResult } from "../at-adapter/ingress/AtIngressWebhookForwarder.js";
import { isStoryCollection, STORY_COLLECTIONS, storyFromActivityPub, storyFromRecord, storyNoticeOf, type OutsideStory } from "./StoryFormats.js";

const POD_TIMEOUT_MS = 10_000;
const ORIGIN_TIMEOUT_MS = 10_000;
const MAX_STORY_BYTES = 64 * 1024;
/** How many of an account's newest records of each kind are read: far more than are up at once. */
const RECORDS_READ = 30;
const KEPT_MS = 5 * 60_000;
const MAX_KEPT = 5_000;
const RECEIVED_MS = 10 * 60_000;
const GIVE_UP_MS = 10 * 60_000;
const ACCEPT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"';

/** A story as the Pod takes it: its file has an address by now. */
export type PodStory = Omit<OutsideStory, "media"> & { media: string };
export interface PodStories {
  stories: PodStory[];
  /** Stories that are over: one, or all of someone's. */
  gone: { author: string; uri?: string }[];
}

export type ReceiveResult = { success: boolean; permanent?: boolean; error?: string };

export interface StoriesToPodDeps {
  podUrl: string;
  podToken: string;
  /** Null when the account has no server; throws when that can't be told now. */
  resolvePdsEndpoint: (did: string) => Promise<string | null>;
  listOriginRecords: (did: string, collection: string, options: { limit: number }) => Promise<
    { status: "found"; records: { uri: string; value: Record<string, unknown> }[] } | { status: "failed"; reason: string }>;
  /** A GET of a public address, with the egress policy applied and no redirect followed. */
  fetchOrigin: (url: string, headers: Record<string, string>, signal: AbortSignal) => Promise<{ status: number; text: (maxBytes: number) => Promise<string> }>;
  isDomainBlocked: (host: string) => Promise<boolean>;
  checkDomainRateLimit: (host: string) => Promise<boolean>;
  /** Whether the operator's word list refuses the story. */
  isRefused: (story: OutsideStory) => Promise<boolean>;
  onStory?: (network: "activitypub" | "atproto", outcome: "taken" | "gone" | "left-out") => void;
  logger: { warn(message: string, meta?: Record<string, unknown>): void };
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** What a message of at.ingress.v1 says about stories. Most say nothing, and aren't even parsed. */
export function storyEventsOf(raw: Buffer | null): AtIngressEvent[] {
  if (!raw || (!raw.includes("story") && !raw.includes("#account"))) return [];
  try {
    const event = JSON.parse(raw.toString("utf8")) as AtIngressEvent;
    if (event.eventType === "#account") return event.account && event.account.active === false ? [event] : [];
    return event.eventType === "#commit" && isStoryCollection(event.commit?.collection) ? [event] : [];
  } catch {
    return [];
  }
}

/** The stories in a commit of one of our own accounts, from at.commit.v1. The Pod knows which it posted itself. */
export function ownStoryEventsOf(raw: Buffer | null): AtIngressEvent[] {
  if (!raw || !raw.includes("story")) return [];
  try {
    const commit = JSON.parse(raw.toString("utf8")) as AtCommitV1;
    if (typeof commit.did !== "string" || !Array.isArray(commit.ops)) return [];
    return commit.ops.filter((op) => isStoryCollection(op.collection)).map((op) => ({
      seq: 0, did: commit.did, eventType: "#commit" as const, verifiedAt: commit.emittedAt, source: "own-repository",
      commit: {
        rev: commit.rev, operation: op.action, collection: op.collection, rkey: op.rkey, cid: op.cid ?? null,
        record: op.action === "delete" ? null : op.record ?? null, signatureValid: true,
      },
    }));
  } catch {
    return [];
  }
}

export class StoriesToPod {
  private readonly read = new Map<string, { until: number; stories: Promise<PodStory[] | null> }>();
  /** What was announced lately: a server can send it to each follower's inbox, and one of them is enough. */
  private readonly received = new Map<string, { until: number; answer: Promise<ReceiveResult> }>();
  private readonly now: () => number;

  constructor(private readonly deps: StoriesToPodDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** For the consumer of at.ingress.v1: an answer that isn't a success makes it try the same events again. */
  async forwardBatch(events: AtIngressEvent[]): Promise<ForwarderResult[]> {
    const stories = new Map<string, PodStory>();
    const gone = new Map<string, PodStories["gone"][number]>();
    try {
      for (const { did, commit, eventType, verifiedAt } of events) {
        // What was read from their repo before this is out of date.
        this.read.delete(did);
        if (eventType === "#account") {
          for (const [uri, story] of stories) if (story.author === did) stories.delete(uri);
          gone.set(did, { author: did });
        } else if (commit) {
          const uri = `at://${did}/${commit.collection}/${commit.rkey}`;
          const story = commit.operation === "delete" ? null : storyFromRecord(did, commit.collection, commit.rkey, commit.record, this.now());
          const taken = story && (await this.forPod(story).catch((error) => {
            // Tried again for a while, but one account's lost server doesn't hold up everyone else's stories.
            if (!(this.now() - Date.parse(verifiedAt) > GIVE_UP_MS)) throw error;
            this.deps.logger.warn("A story was left out: its author's server could not be found", { did, error: messageOf(error) });
            return null;
          }));
          stories.delete(uri);
          if (taken) stories.set(uri, taken);
          // An edit can also turn it into something that isn't shown.
          else if (commit.operation !== "create") gone.set(uri, { author: did, uri });
        }
      }
    } catch (error) {
      return [{ endpointId: "pod", success: false, error: messageOf(error), retries: 0 }];
    }
    if (stories.size + gone.size === 0) return [{ endpointId: "pod", success: true, retries: 0 }];
    const { status, error } = await this.tell({ stories: [...stories.values()], gone: [...gone.values()] });
    return [{ endpointId: "pod", success: status >= 200 && status < 300, statusCode: status, ...(error ? { error } : {}), retries: 0 }];
  }

  /** An activity another server sent; null when it isn't about a story, and goes the usual way. */
  async receive(activity: Record<string, unknown>, actorUri: string): Promise<ReceiveResult | null> {
    const notice = storyNoticeOf(activity, actorUri);
    if (!notice) return null;
    if (notice.kind === "none") return this.leftOut();
    const key = JSON.stringify([actorUri, notice]);
    const before = this.received.get(key);
    if (before && before.until > this.now()) return before.answer;
    const answer = this.take(notice, actorUri).catch((error): ReceiveResult => ({ success: false, error: messageOf(error) }));
    if (this.received.size >= MAX_KEPT) this.received.delete(this.received.keys().next().value!);
    this.received.delete(key);
    this.received.set(key, { until: this.now() + RECEIVED_MS, answer });
    // One that failed is tried again by whichever inbox asks next.
    const { success } = await answer;
    if (!success && this.received.get(key)?.answer === answer) this.received.delete(key);
    return answer;
  }

  private async take(notice: Exclude<NonNullable<ReturnType<typeof storyNoticeOf>>, { kind: "none" }>, actorUri: string): Promise<ReceiveResult> {
    if (notice.kind === "delete") return this.answer(await this.tell({ stories: [], gone: [{ author: actorUri, uri: notice.uri }] }));

    let document: unknown;
    try {
      const { host } = new URL(notice.url);
      if (!(await this.deps.checkDomainRateLimit(host))) return { success: false, error: "rate-limited" };
      const signal = AbortSignal.timeout(ORIGIN_TIMEOUT_MS);
      const answer = await this.deps.fetchOrigin(notice.url, { accept: ACCEPT, authorization: `Bearer ${notice.key}` }, signal);
      const text = await answer.text(MAX_STORY_BYTES);
      if (answer.status === 429 || answer.status >= 500) return { success: false, error: `The story's server answered ${answer.status}` };
      // Taken down meanwhile, or not for us: asking again won't change that.
      if (answer.status !== 200) return this.leftOut();
      document = JSON.parse(text);
    } catch (error) {
      return error instanceof SyntaxError ? this.leftOut() : { success: false, error: messageOf(error) };
    }
    const story = storyFromActivityPub(document, notice, actorUri, this.now());
    const taken = story && (await this.forPod(story));
    // One that is over, or refused here, was still received.
    return taken ? this.answer(await this.tell({ stories: [taken], gone: [] })) : { success: true };
  }

  /** Nothing of it can be shown, and the sender's server has nothing better: it counts as received. */
  private leftOut(): ReceiveResult {
    this.deps.onStory?.("activitypub", "left-out");
    return { success: true };
  }

  /** What an ATProto account has up now, from its own repo; null when that can't be read. Kept for five minutes. */
  async ofAccount(did: string): Promise<PodStory[] | null> {
    const kept = this.read.get(did);
    if (kept && kept.until > this.now()) return kept.stories;
    const stories = this.readRepo(did).catch((error) => {
      this.deps.logger.warn("Someone's stories could not be read", { did, error: messageOf(error) });
      return null;
    });
    if (this.read.size >= MAX_KEPT) this.read.delete(this.read.keys().next().value!);
    this.read.delete(did);
    this.read.set(did, { until: this.now() + KEPT_MS, stories });
    // A failure is asked again sooner than an answer.
    void stories.then((found) => {
      const entry = this.read.get(did);
      if (!found && entry?.stories === stories) entry.until = this.now() + 30_000;
    });
    return stories;
  }

  private async readRepo(did: string): Promise<PodStory[] | null> {
    const pages = await Promise.all(STORY_COLLECTIONS.map(async (collection) =>
      ({ collection, page: await this.deps.listOriginRecords(did, collection, { limit: RECORDS_READ }) })));
    const found: PodStory[] = [];
    for (const { collection, page } of pages) {
      // Part of the answer would take the rest down.
      if (page.status === "failed") return null;
      for (const { uri, value } of page.records) {
        const story = storyFromRecord(did, collection, uri.slice(uri.lastIndexOf("/") + 1), value, this.now());
        const taken = story && (await this.forPod(story));
        if (taken) found.push(taken);
      }
    }
    return found;
  }

  /** The story with its file's address, or null when it isn't taken here. */
  private async forPod(story: OutsideStory): Promise<PodStory | null> {
    const network = story.author.startsWith("did:") ? "atproto" : "activitypub";
    const { media, ...rest } = story;
    let file: string | null = null;
    if ("url" in media) file = media.url;
    else {
      const pds = await this.deps.resolvePdsEndpoint(story.author);
      if (pds) {
        const url = new URL("/xrpc/com.atproto.sync.getBlob", pds);
        url.searchParams.set("did", story.author);
        url.searchParams.set("cid", media.cid);
        file = url.href;
      }
    }
    if (!file || (await this.deps.isDomainBlocked(new URL(file).hostname)) || (await this.deps.isRefused(story))) {
      this.deps.onStory?.(network, "left-out");
      return null;
    }
    return { ...rest, media: file };
  }

  private async tell(body: PodStories): Promise<{ status: number; error?: string }> {
    try {
      const response = await (this.deps.fetchImpl ?? fetch)(`${this.deps.podUrl}/api/internal/stories`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.deps.podToken}` },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(POD_TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (!response.ok) return { status: response.status, error: `The Pod answered ${response.status}` };
      for (const { author } of body.stories) this.deps.onStory?.(author.startsWith("did:") ? "atproto" : "activitypub", "taken");
      for (const { author } of body.gone) this.deps.onStory?.(author.startsWith("did:") ? "atproto" : "activitypub", "gone");
      return { status: response.status };
    } catch (error) {
      return { status: 0, error: messageOf(error) };
    }
  }

  private answer({ status, error }: { status: number; error?: string }): ReceiveResult {
    if (!error) return { success: true };
    return { success: false, permanent: status >= 400 && status < 500 && status !== 429, error };
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
