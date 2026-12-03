# Pod remote fetches through the sidecar

Status: phase 1 (sidecar endpoint) in this PR. Decisions taken Dec 3 2026: fall back to direct fetches during `shadow`, fail closed once `sidecar` is the default; blocks and subject rules apply to lookups users make on purpose; writes through `/proxy` move to the sidecar in phase 4.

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

- Signed GETs with keys kept in ActivityPods: `RepliesBackfillService.fetchJson` signs each request through the ActivityPods signing API (`HttpRequestSigningPort.signOne`), refuses unsafe URLs, caps the size, sets timeouts and follows no redirects.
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
