import { createHash } from "node:crypto";
import type { Dispatcher } from "undici";
import { Parser as RdfParser } from "n3";
import { secureActivityPubRequest, isUnsafeActivityPubTargetError } from "../security/activitypub-egress-policy.js";
import {
  sendWithSignatureFormatFallback,
  type HttpSignatureFormat,
  type SignatureFormatAttempt,
  type SignatureFormatMemory,
} from "../signing/signature-format-memory.js";

/** A signing answer for one read: draft-cavage, or RFC 9421 when it carries signatureInput. */
export interface RemoteFetchSignature {
  date: string;
  signature: string;
  signatureInput?: string;
}

/**
 * Remote reads for ActivityPods (Tier 1) through the sidecar (Tier 2).
 *
 * The pod used to dereference remote actors, objects and collections itself
 * (SemApps `signature.proxy.query` and `ldp.remote.get`): a plain fetch with
 * no SSRF guard, size cap, timeout, blocks or rate limit. Here every read:
 *
 *   1. is refused for blocked domains and subject-policy matches, before any
 *      network call and again for every redirect hop;
 *   2. is rate limited per remote domain (the limiter delivery uses);
 *   3. is signed by ActivityPods (keys never leave Tier 1): as the pod user
 *      when the pod asks for it, otherwise as the instance actor;
 *   4. goes through the egress policy: validated, DNS-pinned connection,
 *      no automatic redirects (each hop is re-checked here, at most 3);
 *   5. is read with a size cap and an overall deadline, and must be JSON
 *      (ActivityStreams, JSON-LD) or an RDF text type (Turtle, N-Triples,
 *      N-Quads, TriG), which pods read from other pods;
 *   6. must come from the origin it claims: an object whose `id` is on
 *      another origin is fetched again from that `id`, as Mastodon does. RDF
 *      text has no `id` to check, so it must come from the origin asked for;
 *   7. is refused when it is a post with words this server keeps out (left out, in
 *      a collection page), as it would be if its server had sent it here;
 *   8. is refused when the object's author (the actor itself, or its
 *      `attributedTo`/`actor`) is blocked or matched by a subject rule, so a
 *      suspended account's posts can't be read by URL either.
 *
 * Unsigned reads (instance actor) are cached briefly; reads signed as a user
 * never are, since the remote server may answer per reader. A cached answer
 * is screened again (blocks, subject rules) every time it is served.
 */

export type RemoteFetchRefusal =
  | "invalid-url"
  | "invalid-request"
  | "unsafe-target"
  | "domain-blocked"
  | "policy"
  | "rate-limited"
  | "signing-failed"
  | "remote-status"
  | "too-many-redirects"
  | "insecure-redirect"
  | "unsupported-type"
  | "too-large"
  | "invalid-json"
  | "invalid-rdf"
  | "origin-mismatch"
  | "too-many-authors"
  | "timeout"
  | "network";

export type RemoteFetchResult =
  | {
      ok: true;
      status: 200;
      contentType: string;
      /** Parsed JSON, for JSON types. */
      body?: unknown;
      /** The document as text, for RDF text types (Turtle and the like). */
      text?: string;
      finalUrl: string;
      cached: boolean;
    }
  | {
      ok: false;
      status: number;
      reason: RemoteFetchRefusal;
      /** What the remote server itself answered, where `status` can't say: a 429 or 503 becomes a 502. */
      remoteStatus?: number;
    };

export interface RemoteFetchRequest {
  url: string;
  /** A local actor to sign as (the pod user). Omitted: the instance actor signs. */
  signAs?: string | null;
  accept?: string;
  /** Internal callers requiring current visibility/consent can bypass the shared cache. */
  bypassCache?: boolean;
  /** SemApps' `JsonLdContext` request header (a JSON-LD context to compact with), passed through. */
  jsonLdContext?: string;
}

/** Narrow internal authority reader, not a caller-selected general bypass. */
export interface ManagedAssertionRead {
  actorUri: string;
  verificationMethodUri?: string | null;
}
export type ManagedAssertionFetchResult =
  | { ok: true; status: 200; contentType: string; body: Record<string, unknown>; finalUrl: string; cached: false }
  | Extract<RemoteFetchResult, { ok: false }>;

export interface RemoteFetchRequestOptions {
  method: "GET";
  headers: Record<string, string>;
  headersTimeout: number;
  bodyTimeout: number;
  /** Aborts the request, body included, at the read's overall deadline. */
  signal: AbortSignal;
}

export interface RemoteFetchCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export interface RemoteFetchDeps {
  /** format is passed only when signatureFormats is set; without it the read is signed draft-cavage. */
  sign(actorUri: string, url: string, format?: HttpSignatureFormat): Promise<RemoteFetchSignature | null>;
  /**
   * Per-host signature format memory. When set, each read is signed RFC 9421
   * first and, on 400/401/403 from a host not known to take it, once more
   * draft-cavage (see signing/signature-format-memory.ts).
   */
  signatureFormats?: { memory: SignatureFormatMemory; enabled: boolean };
  isDomainBlocked(domain: string): Promise<boolean>;
  checkDomainRateLimit(domain: string): Promise<boolean>;
  /**
   * Provider-managed subject rules (moderation blocks and suspensions land
   * here); "filter" and "reject" both refuse the read. Called for every URL
   * fetched (actorUri = that URL) and for the author of what came back.
   */
  subjectPolicy?(input: { url: string; actorUri: string; originHost: string }): Promise<"accept" | "filter" | "reject">;
  /**
   * Whether to screen who a document speaks for (its authors, and the items
   * of an embedded collection page). Default true. A caller that screens
   * every post itself before using it, and needs to read a blocked
   * account's post only for where it points (conversation backfill follows
   * its `replies` so other people's answers still come in), turns this off.
   * Blocked domains and URL subject rules are still refused before any
   * request either way.
   */
  screenAuthors?: boolean;
  /**
   * Whether a post this service read holds something this server keeps out (its listed words). Asked about a post
   * that is the document itself, which then is refused, and about each post embedded in a collection page, which
   * then is left out. Not asked with screenAuthors off: that caller screens every post itself.
   */
  refusesPost?(post: Record<string, unknown>): Promise<boolean>;
  cache?: RemoteFetchCache;
  instanceActorUri: string;
  userAgent: string;
  /** Defaults to the sidecar's egress policy; injectable for tests. */
  request?: (url: string, options: RemoteFetchRequestOptions) => Promise<Dispatcher.ResponseData>;
  maxBytes?: number;
  timeoutMs?: number;
  cacheTtlSeconds?: number;
}

const ACCEPT_DEFAULT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams", application/json;q=0.5';
const JSON_TYPES = /^(application\/(activity\+json|ld\+json|json)|application\/[a-z0-9.+-]+\+json)$/;
const RDF_TEXT_TYPES = new Set(["text/turtle", "application/n-triples", "application/n-quads", "application/trig"]);
const ACTOR_TYPES = new Set(["Person", "Service", "Application", "Group", "Organization"]);
const MAX_REDIRECTS = 3;
/** Distinct authors and item links screened per document (a page of replies has many authors). */
const MAX_SCREENED = 100;
const AUTHOR_PROPERTY = /(^|[#:/])(attributedTo|actor)$/;
const OBJECT_PROPERTY = /(^|[#:/])object$/;
const ITEMS_PROPERTY = /(^|[#:/])(items|orderedItems)$/;
/** How deep embedded collections are looked for (a post's replies' first page is 3 levels down). */
const MAX_WALK_DEPTH = 8;
const AS_NAMESPACES = ["https://www.w3.org/ns/activitystreams#", "http://www.w3.org/ns/activitystreams#"];
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const RDF_FIRST = "http://www.w3.org/1999/02/22-rdf-syntax-ns#first";
const RDF_REST = "http://www.w3.org/1999/02/22-rdf-syntax-ns#rest";
const RDF_NIL = "http://www.w3.org/1999/02/22-rdf-syntax-ns#nil";
const MAX_JSONLD_CONTEXT = 8192;
const MAX_MANAGED_ASSERTION_BYTES = 240 * 1024;

type Fetched = Extract<RemoteFetchResult, { ok: true }>;

interface HopContext {
  signer: string;
  signedAsUser: boolean;
  accept: string;
  jsonLdContext: string | undefined;
  deadline: number;
  /** Internal managed assertion reads refuse all redirect hops. */
  rejectRedirect?: true;
}

export class RemoteFetchService {
  private readonly maxBytes: number;
  private readonly timeoutMs: number;
  private readonly cacheTtlSeconds: number;

  constructor(private readonly deps: RemoteFetchDeps) {
    this.maxBytes = deps.maxBytes ?? 1024 * 1024;
    this.timeoutMs = deps.timeoutMs ?? 10_000;
    this.cacheTtlSeconds = deps.cacheTtlSeconds ?? 60;
  }

  async fetch(request: RemoteFetchRequest): Promise<RemoteFetchResult> {
    const accept = normalizeAccept(request.accept);
    const jsonLdContext = normalizeJsonLdContext(request.jsonLdContext);
    if (jsonLdContext === false) return { ok: false, status: 400, reason: "invalid-request" };
    const signer = request.signAs || this.deps.instanceActorUri;
    const signedAsUser = Boolean(request.signAs);
    const cacheable = !request.bypassCache && !signedAsUser && Boolean(this.deps.cache);
    const cacheKey = `ap:remote-fetch:${createHash("sha256").update(`${accept}\n${jsonLdContext ?? ""}\n${request.url}`).digest("hex")}`;
    const deadline = Date.now() + this.timeoutMs;

    if (cacheable) {
      const hit = await this.deps.cache!.get(cacheKey).catch(() => null);
      if (hit) {
        let parsed: { contentType: string; body?: unknown; text?: string; finalUrl: string } | null = null;
        try {
          parsed = JSON.parse(hit) as { contentType: string; body?: unknown; text?: string; finalUrl: string };
        } catch {
          parsed = null; // ignore a corrupt entry
        }
        if (parsed && typeof parsed.finalUrl === "string") {
          const cached: Fetched = { ok: true, status: 200, contentType: parsed.contentType, finalUrl: parsed.finalUrl, cached: true };
          if (parsed.text !== undefined) cached.text = parsed.text;
          else cached.body = parsed.body;
          // Blocks and subject rules may have changed since this was cached.
          const refused = (await this.screen(request.url, false)) ?? (await this.screen(cached.finalUrl, false));
          return refused ?? (await this.screenDocument(cached));
        }
      }
    }

    const ctx: HopContext = { signer, signedAsUser, accept, jsonLdContext, deadline };
    const first = await this.fetchFollowingRedirects(request.url, ctx);
    if (!first.ok) return first;

    let result: Fetched = first;
    if (first.text !== undefined) {
      // RDF text carries no `id` to check against: only the origin asked for may answer.
      if (!sameOrigin(request.url, first.finalUrl)) return { ok: false, status: 502, reason: "origin-mismatch" };
    } else {
      const graph = graphNodesOf(first.body);
      if (graph) {
        // Expanded JSON-LD or a @graph container: every top-level node must
        // belong to the origin that served it.
        if (graph.some((node) => { const id = idOf(node); return id !== null && !sameOrigin(id, first.finalUrl); })) {
          return { ok: false, status: 502, reason: "origin-mismatch" };
        }
      }
      const claimedId = idOf(first.body);
      if (claimedId && !sameOrigin(claimedId, first.finalUrl)) {
        // The object says it lives elsewhere: only believe its home server.
        const fromHome = await this.fetchFollowingRedirects(claimedId, ctx);
        if (!fromHome.ok) {
          // A home server that is only busy (a 5xx or 429, passed on as a 502) is a passing failure,
          // not proof of anything: say so, so a caller can try again. A refusal or a missing object
          // there (401, 403, 404, 410) leaves the claim unproven.
          if (fromHome.reason !== "remote-status") return fromHome;
          if (fromHome.status === 502) return fromHome;
          return { ok: false, status: 502, reason: "origin-mismatch" };
        }
        const homeId = idOf(fromHome.body);
        if (fromHome.text !== undefined || homeId !== claimedId || !sameOrigin(homeId, fromHome.finalUrl)) {
          return { ok: false, status: 502, reason: "origin-mismatch" };
        }
        result = fromHome;
      }
    }

    const screened = await this.screenDocument(result);
    if (!screened.ok) return screened;

    if (cacheable) {
      // The unfiltered document is cached; it is screened again each time it is served.
      const entry = result.text !== undefined
        ? { contentType: result.contentType, text: result.text, finalUrl: result.finalUrl }
        : { contentType: result.contentType, body: result.body, finalUrl: result.finalUrl };
      await this.deps.cache!.set(cacheKey, JSON.stringify(entry), this.cacheTtlSeconds).catch(() => undefined);
    }
    return screened;
  }

  /**
   * Inactive managed authority reader. Reuse the exact ordinary egress
   * policy, deadline, rate limit and instance signer, but never read/write
   * shared cache, follow any redirect or fetch a claimed object's home.
   * This returns only current document material, not JCS authorization.
   */
  async fetchManagedAssertionDocument(input: ManagedAssertionRead): Promise<ManagedAssertionFetchResult> {
    const selected = parseManagedAssertionSelector(input);
    if (!selected) return { ok: false, status: 400, reason: "invalid-request" };
    const { actor, method, document, expectedId } = selected;
    const deadline = Date.now() + this.timeoutMs;
    const timedOut = { ok: false as const, status: 504, reason: "timeout" as const };
    // Explicitly screen the selected actor for a separately located key and
    // the exact key fragment, independently of ordinary screenAuthors config.
    // The document itself is already screened by the guarded hop.
    if (actor.href !== document.href) {
      const denied = await withDeadline(this.screen(actor.href, false), deadline - Date.now());
      if (denied === DEADLINE) return timedOut;
      if (denied) return denied;
    }
    if (method && method.href !== document.href) {
      const deniedKey = await withDeadline(this.screen(method.href, false), deadline - Date.now());
      if (deniedKey === DEADLINE) return timedOut;
      if (deniedKey) return deniedKey;
    }
    const result = await this.fetchFollowingRedirects(document.href, {
      signer: this.deps.instanceActorUri, signedAsUser: false,
      accept: "application/activity+json", jsonLdContext: undefined,
      deadline, rejectRedirect: true
    });
    if (!result.ok) return result;
    const body = result.body;
    if (!body || typeof body !== "object" || Array.isArray(body) || result.text !== undefined ||
        result.cached || result.finalUrl !== document.href ||
        !["application/activity+json", "application/ld+json"].includes(result.contentType))
      return { ok: false, status: 502, reason: "origin-mismatch" };
    const node = body as Record<string, unknown>;
    if (node["id"] !== expectedId || Object.hasOwn(node, "@id") || Object.hasOwn(node, "@graph"))
      return { ok: false, status: 502, reason: "origin-mismatch" };
    const screened = await withDeadline(this.screenDocument(result), deadline - Date.now());
    if (screened === DEADLINE) return timedOut;
    // No policy-filtered projection can become current signed authority.
    if (!screened.ok) return screened;
    if (screened.body !== body) return { ok: false, status: 403, reason: "policy" };
    return { ok: true, status: 200, contentType: screened.contentType, body: node,
      finalUrl: screened.finalUrl, cached: false };
  }

  private async fetchFollowingRedirects(startUrl: string, ctx: HopContext): Promise<RemoteFetchResult> {
    let current: URL;
    try {
      current = new URL(startUrl);
    } catch {
      return { ok: false, status: 400, reason: "invalid-url" };
    }
    if (current.hash) current.hash = "";

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const refused = ctx.rejectRedirect
        ? await withDeadline(this.screen(current.href, true), ctx.deadline - Date.now())
        : await this.screen(current.href, true);
      if (refused === DEADLINE) return { ok: false, status: 504, reason: "timeout" };
      if (refused) return refused;

      const remaining = ctx.deadline - Date.now();
      if (remaining <= 0) return { ok: false, status: 504, reason: "timeout" };

      const hopUrl = current.href;
      type HopOutcome = { done: RemoteFetchResult } | { response: Dispatcher.ResponseData; signal: AbortSignal };
      const knock = async (format?: HttpSignatureFormat): Promise<SignatureFormatAttempt<HopOutcome>> => {
        const left = ctx.deadline - Date.now();
        if (left <= 0) return { result: { done: { ok: false, status: 504, reason: "timeout" } }, usedFormat: "cavage" };
        const signCall = format === undefined
          ? this.deps.sign(ctx.signer, hopUrl)
          : this.deps.sign(ctx.signer, hopUrl, format);
        const signing = await withDeadline(signCall.catch(() => null), left);
        if (signing === DEADLINE) return { result: { done: { ok: false, status: 504, reason: "timeout" } }, usedFormat: "cavage" };
        const signed = signing;
        // A read for a pod user must carry that user's signature. A system read
        // the instance actor can't sign goes out unsigned, as the pod's own
        // direct fetch always did.
        if (!signed && ctx.signedAsUser) {
          return { result: { done: { ok: false, status: 502, reason: "signing-failed" } }, usedFormat: "cavage" };
        }
        const usedFormat: HttpSignatureFormat = signed?.signatureInput ? "rfc9421" : "cavage";

        const headers: Record<string, string> = { accept: ctx.accept, "user-agent": this.deps.userAgent };
        if (signed) {
          headers["date"] = signed.date;
          headers["signature"] = signed.signature;
          if (signed.signatureInput) headers["signature-input"] = signed.signatureInput;
        }
        if (ctx.jsonLdContext) headers["jsonldcontext"] = ctx.jsonLdContext;

        const sendLeft = ctx.deadline - Date.now();
        if (sendLeft <= 0) return { result: { done: { ok: false, status: 504, reason: "timeout" } }, usedFormat };
        // undici's timeouts measure inactivity; this signal ends the whole hop
        // (connect, headers and a slowly trickled body) at the deadline.
        const signal = AbortSignal.timeout(sendLeft);
        try {
          const hopTimeout = Math.max(1, Math.min(this.timeoutMs, sendLeft));
          const pending = (this.deps.request ?? defaultRequest)(hopUrl, {
            method: "GET",
            headers,
            headersTimeout: hopTimeout,
            bodyTimeout: hopTimeout,
            signal,
          });
          // The target check resolves DNS before the signal is in play: bound it too.
          const settled = await withDeadline(pending, sendLeft);
          if (settled === DEADLINE) {
            void pending.then((late) => late.body.dump().catch(() => undefined), () => undefined);
            return { result: { done: { ok: false, status: 504, reason: "timeout" } }, usedFormat };
          }
          return {
            result: { response: settled, signal },
            status: settled.statusCode,
            usedFormat,
            discard: async () => {
              await settled.body.dump().catch(() => undefined);
            },
          };
        } catch (error) {
          if (isUnsafeActivityPubTargetError(error)) {
            return { result: { done: { ok: false, status: 403, reason: "unsafe-target" } }, usedFormat };
          }
          if (isTimeout(error)) return { result: { done: { ok: false, status: 504, reason: "timeout" } }, usedFormat };
          return { result: { done: { ok: false, status: 502, reason: "network" } }, usedFormat };
        }
      };

      const formats = this.deps.signatureFormats;
      const outcome = formats
        ? await sendWithSignatureFormatFallback({
            url: hopUrl,
            memory: formats.memory,
            enabled: formats.enabled,
            send: (format) => knock(format),
          })
        : (await knock()).result;
      if ("done" in outcome) return outcome.done;
      const { response, signal } = outcome;

      if (response.statusCode >= 300 && response.statusCode < 400 && response.statusCode !== 304) {
        await response.body.dump().catch(() => undefined);
        if (ctx.rejectRedirect) return { ok: false, status: 502, reason: "origin-mismatch" };
        const location = headerValue(response.headers["location"]);
        if (!location) return { ok: false, status: 502, reason: "remote-status" };
        if (hop === MAX_REDIRECTS) return { ok: false, status: 502, reason: "too-many-redirects" };
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          return { ok: false, status: 502, reason: "remote-status" };
        }
        if (current.protocol === "https:" && next.protocol !== "https:") {
          return { ok: false, status: 502, reason: "insecure-redirect" };
        }
        next.hash = "";
        current = next;
        continue;
      }

      if (response.statusCode !== 200) {
        await response.body.dump().catch(() => undefined);
        // Pass through what the app can act on; anything else is a bad gateway.
        const status = [401, 403, 404, 410].includes(response.statusCode) ? response.statusCode : 502;
        return { ok: false, status, reason: "remote-status", remoteStatus: response.statusCode };
      }

      const contentType = (headerValue(response.headers["content-type"]) ?? "").split(";")[0]!.trim().toLowerCase();
      const isRdfText = RDF_TEXT_TYPES.has(contentType);
      if (!isRdfText && !JSON_TYPES.test(contentType)) {
        await response.body.dump().catch(() => undefined);
        return { ok: false, status: 415, reason: "unsupported-type" };
      }

      const maxBytes = ctx.rejectRedirect ? Math.min(this.maxBytes, MAX_MANAGED_ASSERTION_BYTES) : this.maxBytes;
      const declared = Number(headerValue(response.headers["content-length"]));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body.dump().catch(() => undefined);
        return { ok: false, status: 413, reason: "too-large" };
      }

      let text: string;
      try {
        text = await readCapped(response.body, maxBytes, signal, ctx.rejectRedirect === true);
      } catch (error) {
        if ((error as Error).message === "too-large") return { ok: false, status: 413, reason: "too-large" };
        if ((error as Error).message === "invalid-utf8") return { ok: false, status: 502, reason: "invalid-json" };
        if (isTimeout(error)) return { ok: false, status: 504, reason: "timeout" };
        return { ok: false, status: 502, reason: "network" };
      }

      if (isRdfText) return { ok: true, status: 200, contentType, text, finalUrl: current.href, cached: false };

      let body: unknown;
      try {
        body = JSON.parse(text);
        if (ctx.rejectRedirect && !unambiguousJsonKeys(text)) return { ok: false, status: 502, reason: "invalid-json" };
      } catch {
        return { ok: false, status: 502, reason: "invalid-json" };
      }
      return { ok: true, status: 200, contentType, body, finalUrl: current.href, cached: false };
    }
    return { ok: false, status: 502, reason: "too-many-redirects" };
  }

  /** Blocks and subject rules for one URL, and the rate limit when it is about to be requested. */
  private async screen(value: string, countRequest: boolean): Promise<Extract<RemoteFetchResult, { ok: false }> | null> {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return { ok: false, status: 400, reason: "invalid-url" };
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, status: 400, reason: "invalid-url" };
    if (url.username || url.password) return { ok: false, status: 400, reason: "invalid-url" };
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (await this.deps.isDomainBlocked(host)) return { ok: false, status: 403, reason: "domain-blocked" };
    if (this.deps.subjectPolicy) {
      const verdict = await this.deps.subjectPolicy({ url: url.href, actorUri: url.href, originHost: host });
      if (verdict !== "accept") return { ok: false, status: 403, reason: "policy" };
    }
    if (countRequest && !(await this.deps.checkDomainRateLimit(host))) return { ok: false, status: 429, reason: "rate-limited" };
    return null;
  }

  /** The object's author (the actor itself, or its attributedTo/actor) must not be blocked either. */
  /**
   * Screens who a document speaks for. The authors of the document itself
   * (each top-level or @graph node and the `object` it embeds) must all pass,
   * or the read is refused. Items of an embedded collection page whose author
   * (or, for a bare link, whose URL) is blocked are left out of the page, as
   * a timeline hides them. Every distinct author is screened; a document
   * naming more than can be screened is refused, not checked in part.
   */
  private async screenDocument(result: Fetched): Promise<Fetched | Extract<RemoteFetchResult, { ok: false }>> {
    if (this.deps.screenAuthors === false) return result;
    const verdicts = new Map<string, Extract<RemoteFetchResult, { ok: false }> | null>();
    const check = async (uri: string): Promise<Extract<RemoteFetchResult, { ok: false }> | null | "too-many"> => {
      if (!verdicts.has(uri)) {
        if (verdicts.size >= MAX_SCREENED) return "too-many";
        const refused = await this.screen(uri, false);
        verdicts.set(uri, refused && refused.reason !== "invalid-url" ? refused : null);
      }
      return verdicts.get(uri)!;
    };
    const tooMany = { ok: false as const, status: 502, reason: "too-many-authors" as const };

    if (result.text !== undefined) {
      // RDF text can't be filtered in place, so it is all or nothing: every
      // author, actor and collection item it names must pass, or the read is refused.
      const read = rdfReferences(result.text, result.contentType, result.finalUrl);
      if (!read) return { ok: false, status: 502, reason: "invalid-rdf" };
      for (const ref of read.refs) {
        const verdict = await check(ref);
        if (verdict === "too-many") return tooMany;
        if (verdict) return verdict;
      }
      for (const post of read.nodes()) {
        if (await this.holdsRefusedPost(post)) return { ok: false, status: 403, reason: "policy" };
      }
      return result;
    }

    const topNodes = graphNodesOf(result.body) ?? [result.body];
    for (const node of topNodes) {
      for (const author of authorsOfNode(node)) {
        const verdict = await check(author);
        if (verdict === "too-many") return tooMany;
        if (verdict) return verdict;
      }
      if (await this.holdsRefusedPost(node)) return { ok: false, status: 403, reason: "policy" };
    }

    // Collection pages, wherever they sit (the document itself, an embedded
    // `first` page, a post's embedded `replies`): drop the items that speak
    // for a blocked account.
    let filtered = false;
    const keepItem = async (item: unknown): Promise<boolean> => {
      // A bare link is screened by its URL; an embedded item by its authors and its own id.
      const id = typeof item === "string" ? (/^https?:\/\//.test(item) ? item : null) : idOf(item);
      const refs = [...(typeof item === "string" ? [] : authorsOfNode(item)), ...(id ? [id] : [])];
      for (const ref of refs) {
        const verdict = await check(ref);
        if (verdict === "too-many") throw TOO_MANY;
        if (verdict) return false;
      }
      return !(await this.holdsRefusedPost(item));
    };
    const filterItems = async (value: unknown): Promise<unknown> => {
      if (Array.isArray(value)) {
        const kept: unknown[] = [];
        for (const item of value) {
          // Expanded JSON-LD wraps an ordered list as [{ "@list": [...] }].
          if (isListObject(item)) kept.push(await filterItems(item));
          else if (await keepItem(item)) kept.push(item);
          else filtered = true;
        }
        return kept;
      }
      if (isListObject(value)) return { ...value, "@list": await filterItems(value["@list"]) };
      if (value === undefined || value === null) return value;
      if (await keepItem(value)) return value;
      filtered = true;
      return [];
    };
    const walk = async (value: unknown, depth: number): Promise<void> => {
      if (depth > MAX_WALK_DEPTH || !value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const entry of value) await walk(entry, depth + 1);
        return;
      }
      const record = value as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        if (ITEMS_PROPERTY.test(key)) record[key] = await filterItems(record[key]);
        await walk(record[key], depth + 1);
      }
    };
    const body = structuredCloneSafe(result.body);
    try {
      await walk(body, 0);
    } catch (error) {
      if (error === TOO_MANY) return tooMany;
      throw error;
    }
    return filtered ? { ...result, body } : result;
  }

  /** The post itself, or the post an activity embeds. A link or a profile holds none. */
  private async holdsRefusedPost(node: unknown): Promise<boolean> {
    if (!this.deps.refusesPost || !node || typeof node !== "object" || Array.isArray(node)) return false;
    return this.deps.refusesPost(node as Record<string, unknown>);
  }

}

function defaultRequest(url: string, options: RemoteFetchRequestOptions): Promise<Dispatcher.ResponseData> {
  return secureActivityPubRequest(url, options);
}

/** Derive the exact document URL from the selector; never accept an arbitrary URL. */
export function parseManagedAssertionSelector(input: unknown): {
  actor: URL; method: URL | null; document: URL; expectedId: string;
} | null {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      !Object.hasOwn(input, "actorUri") ||
      Object.keys(input).some(key => key !== "actorUri" && key !== "verificationMethodUri")) return null;
  const record = input as Record<string, unknown>;
  const actor = exactManagedHttpsIdentity(record["actorUri"]);
  const suppliedMethod = record["verificationMethodUri"];
  const method = suppliedMethod == null ? null : exactManagedHttpsIdentity(suppliedMethod, true);
  if (!actor || (suppliedMethod != null && (!method || method.origin !== actor.origin))) return null;
  const document = new URL(method?.href ?? actor.href);
  document.hash = "";
  const expectedId = document.href === actor.href ? actor.href : method?.href;
  if (!expectedId) return null;
  return { actor, method, document, expectedId };
}

/** JSON.parse establishes grammar first. This bounded lexical pass rejects
 * duplicate decoded object names even in pretty-printed authority documents. */
function unambiguousJsonKeys(text: string): boolean {
  const stack: Array<Set<string> | null> = [];
  const tokens = /"(?:[^"\\]|\\.)*"|[{}\[\]:]/gu;
  let previousString: string | null = null;
  for (const token of text.matchAll(tokens)) {
    const raw = token[0];
    if (raw === "{" || raw === "[") {
      if (stack.length >= 64) return false;
      stack.push(raw === "{" ? new Set() : null);
    } else if (raw === "}" || raw === "]") stack.pop();
    else if (raw === ":") {
      const current = stack.at(-1);
      if (!current || previousString === null || current.has(previousString)) return false;
      current.add(previousString);
    }
    if (raw.startsWith('"')) {
      previousString = JSON.parse(raw) as string;
      if (/[\uD800-\uDFFF]/u.test(previousString)) return false;
    } else previousString = null;
  }
  return stack.length === 0;
}

function exactManagedHttpsIdentity(value: unknown, fragment = false): URL | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.href === value && url.protocol === "https:" &&
      !url.username && !url.password && !url.search && (fragment || !url.hash) ? url : null;
  } catch { return null; }
}

function normalizeAccept(value: string | undefined): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512 || /[\r\n]/.test(value)) return ACCEPT_DEFAULT;
  return value;
}

function normalizeJsonLdContext(value: string | undefined): string | undefined | false {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > MAX_JSONLD_CONTEXT || /[\r\n\0]/.test(value)) return false;
  return value;
}

function refOf(value: unknown): string | null {
  if (typeof value === "string") return /^https?:\/\//.test(value) ? value : null;
  return idOf(value);
}

/** Top-level nodes of expanded JSON-LD (an array) or of a @graph container; null for a single object. */
function graphNodesOf(body: unknown): unknown[] | null {
  if (Array.isArray(body)) {
    return body.flatMap((node) => {
      const inner = node && typeof node === "object" && !Array.isArray(node) ? (node as Record<string, unknown>)["@graph"] : undefined;
      return Array.isArray(inner) ? [node, ...inner] : [node];
    });
  }
  if (body && typeof body === "object") {
    const inner = (body as Record<string, unknown>)["@graph"];
    if (Array.isArray(inner)) return [body, ...inner];
  }
  return null;
}

/** The accounts one node speaks for: itself when it is an actor, else its attributedTo/actor, and those of the `object` it embeds. */
function authorsOfNode(node: unknown): string[] {
  const authors = new Set<string>();
  const nodes: unknown[] = [node];
  if (node && typeof node === "object" && !Array.isArray(node)) {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (OBJECT_PROPERTY.test(key)) nodes.push(...([] as unknown[]).concat(value ?? []));
    }
  }
  for (const entry of nodes) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const types = ([] as unknown[]).concat(record["type"] ?? record["@type"] ?? []);
    if (types.some((type) => typeof type === "string" && ACTOR_TYPES.has(type.replace(/^.*[#/:]/, "")))) {
      const id = idOf(record);
      if (id) authors.add(id);
    }
    // Compact (`attributedTo`), prefixed (`as:attributedTo`) or expanded
    // (`https://www.w3.org/ns/activitystreams#attributedTo`): moderation must
    // not depend on how the remote server serialized the document.
    for (const key of Object.keys(record).filter((name) => AUTHOR_PROPERTY.test(name))) {
      for (const value of ([] as unknown[]).concat(record[key] ?? [])) {
        const ref = refOf(value);
        if (ref) authors.add(ref);
      }
    }
  }
  return [...authors];
}

const TOO_MANY = Symbol("too-many");

/**
 * What an RDF document speaks for, read with a real parser (N3.js): the
 * objects of as:attributedTo and as:actor, subjects typed as an
 * ActivityStreams actor, and the members of as:items / as:orderedItems
 * (directly or through an rdf:List); and its nodes as the same document in
 * JSON has them, to read a post's words. Null when the document doesn't parse.
 */
function rdfReferences(text: string, contentType: string, baseIRI: string): { refs: string[]; nodes: () => Iterable<Record<string, unknown>> } | null {
  const format = contentType === "text/turtle" ? "text/turtle"
    : contentType === "application/n-triples" ? "application/n-triples"
    : contentType === "application/n-quads" ? "application/n-quads"
    : "application/trig";
  let quads;
  try {
    quads = new RdfParser({ format, baseIRI }).parse(text);
  } catch {
    return null;
  }
  const asTerm = (iri: string): string | null => {
    for (const ns of AS_NAMESPACES) if (iri.startsWith(ns)) return iri.slice(ns.length);
    return null;
  };
  const refs = new Set<string>();
  const listNodes = new Set<string>();
  // Multi-valued: a cell can have several rdf:first/rdf:rest values (named
  // graphs reusing an IRI, or a malformed list), and every one is screened.
  const firstOf = new Map<string, string[]>();
  const restOf = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, value: string) => {
    const values = map.get(key);
    if (values) values.push(value);
    else map.set(key, [value]);
  };
  for (const quad of quads) {
    const predicate = quad.predicate.value;
    const term = asTerm(predicate);
    if ((term === "attributedTo" || term === "actor") && quad.object.termType === "NamedNode") refs.add(quad.object.value);
    if (predicate === RDF_TYPE && quad.subject.termType === "NamedNode" && ACTOR_TYPES.has(asTerm(quad.object.value) ?? "")) {
      refs.add(quad.subject.value);
    }
    if (term === "items" || term === "orderedItems") {
      // The value is an item, or the head of an rdf:List (whose cells may be named or blank).
      if (quad.object.termType === "NamedNode") refs.add(quad.object.value);
      if (quad.object.termType === "NamedNode" || quad.object.termType === "BlankNode") listNodes.add(quad.object.value);
    }
    if (predicate === RDF_FIRST && quad.object.termType === "NamedNode") add(firstOf, quad.subject.value, quad.object.value);
    if (predicate === RDF_REST && (quad.object.termType === "BlankNode" || quad.object.termType === "NamedNode") && quad.object.value !== RDF_NIL) {
      add(restOf, quad.subject.value, quad.object.value);
    }
  }
  // Ordered items are an rdf:List: walk its cells (rdf:first, rdf:rest) from the head.
  // One visited set across all heads and branches: every cell is walked once,
  // so the walk is linear in the document however lists share or fork.
  const seen = new Set<string>();
  const pending = [...listNodes];
  while (pending.length > 0) {
    const cell = pending.pop()!;
    if (seen.has(cell)) continue;
    seen.add(cell);
    for (const member of firstOf.get(cell) ?? []) refs.add(member);
    for (const next of restOf.get(cell) ?? []) if (!seen.has(next)) pending.push(next);
  }
  const nodes = () => rdfNodes(quads.map(({ subject, predicate, object }) => ({
    subject: subject.value,
    name: predicate.value === RDF_TYPE ? "type" : asTerm(predicate.value),
    value: predicate.value === RDF_TYPE ? asTerm(object.value) : object.value,
    literal: object.termType === "Literal" || predicate.value === RDF_TYPE,
  })));
  return { refs: [...refs].filter((ref) => /^https?:\/\//.test(ref)), nodes };
}

/** What a post is made of besides its own text, each a node of its own in RDF. */
const PARTS = new Set(["tag", "attachment", "source", "oneOf", "anyOf"]);

function* rdfNodes(statements: Array<{ subject: string; name: string | null; value: string | null; literal: boolean }>): Generator<Record<string, unknown>> {
  const nodes = new Map<string, Map<string, unknown[]>>();
  const parts: Array<{ of: string; name: string; id: string }> = [];
  const add = (subject: string, name: string, value: unknown) => {
    const node = nodes.get(subject) ?? nodes.set(subject, new Map()).get(subject)!;
    const values = node.get(name);
    if (values) values.push(value);
    else node.set(name, [value]);
  };
  for (const { subject, name, value, literal } of statements) {
    if (!name || value === null) continue;
    if (literal) add(subject, name, value);
    else if (PARTS.has(name)) parts.push({ of: subject, name, id: value });
  }
  const written = (id: string) => Object.fromEntries([...(nodes.get(id) ?? [])].map(([name, values]) =>
    [name, name !== "type" && values.every((value) => typeof value === "string") ? values.join("\n") : values]));
  // Each part is written without parts of its own, so a loop between nodes ends here.
  const held = parts.filter(({ id }) => nodes.has(id)).map((part) => ({ ...part, node: written(part.id) }));
  for (const { of, name, node } of held) add(of, name, node);
  for (const id of nodes.keys()) yield { id, ...written(id) };
}

function isListObject(value: unknown): value is Record<string, unknown> & { "@list": unknown[] } {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && Array.isArray((value as Record<string, unknown>)["@list"]);
}

function structuredCloneSafe<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function idOf(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const id = (body as Record<string, unknown>)["id"] ?? (body as Record<string, unknown>)["@id"];
  return typeof id === "string" && /^https?:\/\//.test(id) ? id : null;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function isTimeout(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code ?? "";
  const name = (error as Error | null)?.name;
  return /TIMEOUT/i.test(code) || name === "TimeoutError" || name === "AbortError";
}

function timeoutError(): Error {
  const error = new Error("remote read deadline reached");
  error.name = "TimeoutError";
  return error;
}

const DEADLINE = Symbol("deadline");

/** The promise's value, or DEADLINE if it hasn't settled within `ms`. */
async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | typeof DEADLINE> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof DEADLINE>((resolve) => {
        timer = setTimeout(() => resolve(DEADLINE), Math.max(0, ms));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function readCapped(body: Dispatcher.ResponseData["body"], maxBytes: number, signal: AbortSignal, fatalUtf8 = false): Promise<string> {
  // Ends a body that keeps trickling in past the deadline (undici's bodyTimeout only measures gaps).
  const onAbort = () => body.destroy(signal.reason instanceof Error ? signal.reason : timeoutError());
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buffer.byteLength;
      if (total > maxBytes) {
        body.destroy();
        throw new Error("too-large");
      }
      chunks.push(buffer);
    }
    const bytes = Buffer.concat(chunks);
    if (!fatalUtf8) return bytes.toString("utf8");
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw Error("invalid-utf8"); }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
