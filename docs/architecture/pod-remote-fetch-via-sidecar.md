# Pod remote fetches through the sidecar

Status: phase 1 (sidecar endpoint, this repository) and phase 2 (pod switch, activity-pods#331) built and reviewed; the pod switch stays at `direct` until the staging shadow run. Decisions taken Dec 3 2026: fall back to direct fetches during `shadow`, fail closed once `sidecar` is the default; blocks and subject rules apply to lookups users make on purpose; writes through `/proxy` move to the sidecar in phase 4.

## What happens today (from the code)

The pod reaches remote servers from Tier 1 in three ways, none through the sidecar:

| Path | Who uses it | How it fetches |
| --- | --- | --- |
| `POST /<user>/proxy` (`signature.proxy.api_query`, SemApps `@semapps/crypto/signature/proxy.js`) | Apps: the app framework's `fetch-pod-or-proxy.js` mixin and `pod-outbox.js`, any client that uses the actor's `endpoints.proxyUrl` (front ends such as Mastopod's are not in this repo, so their use is not checked here) | `signature.proxy.query`: plain `node-fetch`, signed as the user, any method, any headers, any body (file uploads too) |
| `ldp.resource.get` on a remote URI → `ldp.remote.get` → `getNetwork` (`@semapps/ldp/services/remote/actions/getNetwork.js`) | The pod itself: every dereference of a remote actor, object or collection; SAI services (applications, access and data authorizations, shapes, shape trees: 9 call sites in `pod-provider/backend/services/sai`) | Signed as the user via `signature.proxy.query` when the caller is a pod user, otherwise an unsigned plain `fetch` |
| Solid notifications listener (`@semapps/solid/services/notifications/listener.js`) | Webhook and websocket channels to other servers | `signature.proxy.query` |

What `signature.proxy.query` lacks today:
- No SSRF guard, no timeout, no response size cap (`response.text()` reads everything).
- Redirects are followed by `node-fetch` without re-checking the target.
- The remote server's response headers are passed back to the app.
- No domain blocks, MRF subject rules or moderation suspensions apply.
- No per-domain rate limit and no cache; nothing checks that a fetched object's `id` belongs to the origin it came from.
- Remote media in the response is linked to the pipeline only by the pod middleware from #330.

`ARCHITECTURE-BASELINE.md` puts remote ActivityPub HTTP in Tier 2 ("ActivityPub remote HTTP federation is handled by the sidecar"), with MRF before remote content reaches readers, and keys in Tier 1 ("Private signing keys never leave ActivityPods").

## What the sidecar already has

- Signed GETs with keys kept in ActivityPods: `RepliesBackfillService.fetchJson` (since replaced by `ConversationBackfillService`, which reads through `RemoteFetchService`) signs each request through the ActivityPods signing API (`HttpRequestSigningPort.signOne`), refuses unsafe URLs, caps the size, sets timeouts and follows no redirects.
- Per-domain rate limiting (`checkDomainRateLimit`, used by delivery).
- Subject policy rules by actor, WebID and domain (`mrf/ActivityPubSubjectPolicy.ts`), domain reputation, and moderation suspensions.
- Media linking to the pipeline proxy (`feed/FeedMediaLinker.ts`).
- The pipeline's connect-time SSRF dispatcher (`media-pipeline-sidecar/src/security/ssrfGuard.ts`) can be ported for the sidecar's fetches.

## Design

### Sidecar: `POST /internal/ap/fetch` (internal bearer, pod → sidecar only)

Request: `{ url, signAs: actorUri | null, accept, purpose: "app" | "pod" }`. Response: `{ status, contentType, body }`, with the body only for JSON-LD or ActivityStreams types and no remote headers passed through.

Steps, in order:
1. Only `https`. Connect-time address check (DNS rebinding refused). Redirects re-checked per hop, at most 3, never https → http.
2. Policy before any network call: domain blocks, subject rules, moderation suspension of the actor or domain. A refused target answers 403 with a reason code.
3. Per-domain rate limit (its own counter, `REMOTE_FETCH_PER_DOMAIN_PER_MINUTE`, so reads can't use up delivery's budget), and a short cache for public, unsigned GETs keyed by URL and accept.
4. Signing: `signAs` must be a local actor. The sidecar asks ActivityPods to sign (keys stay in Tier 1). With no `signAs`, the instance actor signs, which also covers servers that require signed fetches.
5. Read with a size cap (1 MB JSON, configurable) and a timeout.
6. Authenticity: the object's `id` must have the same origin as the final URL, or the object is re-fetched from its `id`, as Mastodon does.
7. Remote media in the object is linked through the pipeline proxy with the posting account, so the pod middleware only handles pod-stored data. Not in phase 1: it depends on the account-aware links in #240; until then the pod middleware (activity-pods#330) keeps linking `/proxy` responses.
8. Metrics and logs per domain and per outcome.

### Pod: one override, behind a switch

- Override SemApps' `signature.proxy.query` with a mixin in `pod-provider/backend/services`. GETs to remote URLs go to the sidecar; local URLs keep today's path. This one change covers `/proxy`, `ldp.remote.get` signed reads and the notifications listener.
- Override `getNetwork`'s unsigned branch (system and anonymous reads) to use the sidecar with the instance actor.
- Switch: `POD_REMOTE_FETCH=direct | shadow | sidecar`. In `shadow`, the pod fetches directly and through the sidecar and logs differences; it serves the direct result.
- Remove `signature.proxy.api_query` from the #330 media middleware once the sidecar links media.

### Writes through `/proxy` (POST, PUT, DELETE to remote servers)

Apps can use `/proxy` to write to other servers, signed as the user. That needs a separate decision (see below). Proposed: phase 1 moves GETs only, and writes go through the sidecar in phase 2 with the same guard, size cap and rate limits.

## Phases

1. Sidecar endpoint (GET), guard, policy, signing, authenticity check, cache and media linking, with tests. Draft PR in mastopod-federation-architecture.
2. Pod override behind `POD_REMOTE_FETCH`, default `direct`; tests; `shadow` on staging and compare.
3. `sidecar` as default; remove the media middleware's `/proxy` hook.
4. Writes through the sidecar, if chosen.

## Risks

- **Latency:** one more hop plus a signing round trip to ActivityPods per signed GET. Mitigation: the signing batch API, the public-object cache, keep-alive between pod and sidecar.
- **Availability:** remote reads depend on the sidecar. Choose fail closed or fall back to a direct fetch (decision below).
- **Behaviour changes for apps:** no remote response headers, no non-JSON bodies, redirects limited, blocked domains refused. Apps that relied on these break; `shadow` mode shows which.
- **SemApps upgrade:** overriding a SemApps service action ties into the planned move from SemApps 1.1.4 to upstream; the override is small and should be carried across.
- **Signing authority:** the sidecar can ask to sign as any local actor; the endpoint must take `signAs` only from the pod's authenticated user and only with the internal token.

## Phase 1 as built

- `fedify-sidecar/src/remote-fetch/RemoteFetchService.ts` and `routes.ts`: `POST /internal/ap/fetch`, sidecar token, `signAs` limited to `REMOTE_FETCH_LOCAL_ACTOR_ORIGINS` (default: `ACTIVITYPODS_URL` and `https://$DOMAIN`).
- Egress through the existing `secureActivityPubRequest` (validated, DNS-pinned, no automatic redirects); redirects re-checked here, at most 3, never https → http.
- Domain blocks (`isDomainBlocked`), the ActivityPub subject policy, per-domain rate limit, signing through ActivityPods, 1 MB cap (`REMOTE_FETCH_MAX_BYTES`), 10 s timeout (`REMOTE_FETCH_TIMEOUT_MS`), JSON only, origin check with re-fetch from the claimed `id`, 60 s cache for instance-actor reads only.
- Nothing calls it yet: the pod switch is phase 2.

## Review before merge (Dec 4 2026)

Fixed, each with a test:
- **Suspended and blocked accounts:** the subject rules only saw the URL asked for, so a suspended account's post could still be read by its own URL. The author of what comes back (the actor itself, or its `attributedTo` or `actor`) is now screened too, against domain blocks and subject rules (where moderation blocks and suspensions land).
- **Cached answers:** a cached read was served without looking at blocks again, so a new block took up to the cache lifetime to apply. Every cached answer is screened again when served.
- **Expanded JSON-LD:** an array answer skipped the origin check. Every top-level node must now belong to the origin that served it.
- **Turtle and other RDF text:** pods read other pods as Turtle; the endpoint refused anything but JSON, so those reads would have failed in `sidecar` mode. Turtle, N-Triples, N-Quads and TriG are carried as text. They carry no `id` to check, so they must come from the origin asked for (no cross-origin redirect). RDF text is parsed with N3.js (`n3`) and screened like JSON: the objects of `as:attributedTo` and `as:actor`, subjects typed as an ActivityStreams actor, and the members of `as:items`/`as:orderedItems` (directly or through an `rdf:List`) must all pass. RDF text can't be filtered in place, so a blocked name anywhere in it refuses the whole document; a document that doesn't parse is refused (`invalid-rdf`).
- **Every author, every node:** authors are read from the top-level nodes, `@graph` nodes and each embedded `object`; the origin check covers `@graph` nodes as well as expanded arrays. In a collection page, wherever it sits (the document, an embedded `first` page, a post's embedded `replies`), items (embedded or linked) that speak for a blocked or suspended account are left out of `items`/`orderedItems` and the rest is returned, as a timeline hides them; the cached page is filtered again each time it is served. Up to 100 distinct authors and item links are screened per document; a document naming more is refused rather than screened in part.
- **SemApps' `JsonLdContext` header:** reads asking a SemApps server to compact with a context would have lost it (and the pod's unsigned path left them direct). The header is passed through, length-checked and without line breaks, and is part of the cache key.
- **Instance actor signing:** if ActivityPods can't sign as the instance actor, a system read goes out unsigned, as the pod's own direct fetch always did; a read for a pod user still fails without that user's signature.
- **Deadline:** the timeout was per hop, so a redirect chain plus a re-fetch from the claimed `id` could run far past the pod's own timeout. One overall deadline now covers the whole read.
- **Pod side:** headers are read case-insensitively from a plain object or a `Headers` object; `getNetwork` returns what SemApps returns (parsed JSON for `application/ld+json`, text otherwise); `shadow` also compares reads whose direct fetch failed; an unreachable sidecar is logged on both paths.

Left as they are:
- Binary bodies (images and other files) through `/proxy` are refused with 415 by the sidecar. SemApps' direct path reads every body as text, which already corrupts binaries, so no working use is lost.
- A pod user's read when the SemApps proxy service isn't running takes SemApps' unsigned direct branch, which this switch doesn't cover.
- Writes through `/proxy` stay direct until phase 4.
- Remote media in fetched objects is still linked by the pod middleware from activity-pods#330 (phase 3 moves it).

## Deploy

- Sidecar: nothing new is required. The route is on when `SIDECAR_TOKEN` is set. Optional: `REMOTE_FETCH_LOCAL_ACTOR_ORIGINS` (comma-separated origins the sidecar may sign for; default `ACTIVITYPODS_URL` and `https://$DOMAIN`), `REMOTE_FETCH_PER_DOMAIN_PER_MINUTE` (300), `REMOTE_FETCH_MAX_BYTES` (1 MB), `REMOTE_FETCH_TIMEOUT_MS` (10 s).
- Pod: `POD_REMOTE_FETCH` (`direct` by default; `shadow` for the staging comparison, then `sidecar`), the same `SIDECAR_TOKEN`, and optionally `SIDECAR_REMOTE_FETCH_URL` (default: the delivery hand-off sidecar's origin + `/internal/ap/fetch`) and `SIDECAR_REMOTE_FETCH_TIMEOUT_MS` (15 s).
- Deploy the sidecar before setting `POD_REMOTE_FETCH` to anything but `direct`.
