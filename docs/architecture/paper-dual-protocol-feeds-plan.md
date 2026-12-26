# Paper dual-protocol feeds and native ATProto feed services

Status: proposed implementation plan, nonactivated, December 9 2026. Owner decision: Paper and applications using the architecture support Paper feeds containing eligible ActivityPub AND ATProto items, as well as external native ATProto feeds. Native AT interoperability is an additional projection, not the limit of Paper's feeds. No new unified-account release dependency is introduced.

Update, December 26 2026: step 4 (reading external ATProto feeds in Paper) is built in the sidecar as `/internal/discovery/feeds`, `search-feeds`, `feed-info` and `feed-posts` (`fedify-sidecar/src/discovery/FeedDirectory.ts`, `FeedPosts.ts`). Feeds are read without naming the reader; only when the reader asks is the read signed as their account, with a token for the feed's own server and `app.bsky.feed.getFeedSkeleton` alone. Steps for feeds published by Paper itself are not built; `DISCOVERY_PAPER_FEED_SERVICES` marks them once they exist.

## Three distinct surfaces

| Surface | Selection | Representation | Consumer |
|---|---|---|---|
| Paper unified feed | AP + AT eligible content, native or custom algorithm | existing canonical feed items, native identifiers and provenance | Paper and compatible applications/providers |
| Paper-published AT feed | subset with genuine compatible AT post records | native AT URI feed skeleton, opaque cursor | external AT AppViews/clients |
| External AT feed | independently operated algorithm | AT feed skeleton hydrated by AppView | Paper and external AT clients |

A Paper feed may include AP articles, notes, polls, media and AT posts according to its own capabilities; an external AT skeleton may only contain valid native AT post references. Never manufacture AT records or DIDs for remote AP authors to populate a feed. A native projection is eligible only when authorized and actually committed, not inferred from an alias. Preserve order, source identity, original links, CID/version, rights and interaction routing. Cross-protocol dedupe only where verified aliases/provenance establish equivalence; never merge unrelated similar text.

## Existing code to reuse

fedify-sidecar/src/feed: FeedRegistry, PodFeedService, PodHydrationService, OpenSearchFeedProvider, QdrantFeedProvider (alternative), FeedStreamKafkaConsumer, UnifiedFeedBridge, DurableStreamSubscriptionService, FeedMediaLinker, fastify-routes.ts. Internal feed routes use provider credentials and must not be exposed as public APIs. UnifiedFeedBridge is observe-only; no writes or federation side effects. Reuse canonical.v1 and admitted native AP and AT event streams. Do not duplicate ingestion, index or ranking pipeline. Audit source coverage including external verified AT commits and AP-only content; do not infer every source is currently hydrated or indexed.

## Native AT contract

Publish app.bsky.feed.generator records through authorized signed Tier-1 account writes. Generator record names service DID; DID document advertises #bsky_fg service. A feed generator implements app.bsky.feed.getFeedSkeleton (feed AT URI, limit 1–100/default 50, cursor, optional scoped requester auth) and describeFeedGenerator. Validate publisher, collection and registered record key. Return ordered compatible post AT URIs, optional opaque cursor and optional reqId. Feed skeleton does not host content. Native AppView handles getFeed, getFeedGenerator/getActorFeeds, supported discovery, hydration, label selection and blocks/mutes; saved/pinned feeds use native actor preferences where supported. Optional sendInteractions only after explicit privacy and capability review. Consult the reference PDS/AppView service-JWT routing; verify issuer/audience/expiry/lexicon and bind credentials to exact service. Never forward unrestricted OAuth or Solid credentials.

## Creative AP compatibility — explicitly an extension

ActivityPub does not define an interoperable custom algorithm-service standard. ActivityStreams 2 OrderedCollection and OrderedCollectionPage can represent a public feed of eligible AP objects, with stable ID, bounded pagination, first/next links and valid native object references. Use existing public Paper feed definitions; do not create parallel feed stores. Evaluate a documented opt-in Paper extension for feed discovery, capabilities and mixed results using canonical feed API and content negotiation. AP-only consumers receive AP-native references, not fake AP actors for external AT records. Mixed Paper-aware consumers use typed AP/AT references. No assertion arbitrary Mastodon/Fediverse clients discover or display custom feeds automatically.

Optional experiment after P0: explicit service actor with curated collection and opt-in Follow/Undo-based update notifications. Separate feed identity from authors; any delivered Announce must truthfully represent an authorized public boost, never impersonate original authors or automatically resyndicate private/blocked content. No auto-follow, delivery spam, duplicative mirroring or invented universal feed semantics. Compare pull-only collection, Paper API and optional delivery using interoperability and bandwidth evidence. Document FEP/extension proposal if justified by real cross-implementation support.

## Implementation phases

1. Inventory existing registry definitions, source filtering, hydration, viewer auth and durable subscriptions. Define one versioned feed capability contract for Paper feeds with mixed native references. Specify canonical identity mapping and stable ordering, feed visibility, bounded cursor, delete/update/takedown handling, viewer-specific settings. Store owner preferences via existing authorized provider primitives. No new authority.
2. Prove unified feeds with actual AP-only, AT-only and verified paired posts. Use existing search providers and admitted streams; verify remote AP and verified external AT coverage; no duplicate logical items, unknown aliases remain distinct, no private/direct or unlisted-to-public leakage. Pagination/resume across deletions and concurrent arrival; interactions route to the actual native authority. Distinguish algorithm ordering from Durable Streams incremental updates.
3. Publish read-only native AT generator adapter over existing eligible feed provider; allow only registered feed URIs and valid published AT posts; no AP-only projection side effects. Reuse service DID and signed registration path. Keep external skeleton cursor opaque and do not silently overfetch filtered pages. Test independent AppView hydration, order, unknown feeds, malformed limits and pagination. Public feed caching must not accidentally include personalized data.
4. Consume external AT custom feeds in Paper via approved AppView or safe generator adapter; scoped service JWT, verified DID/endpoint, bounded HTTP response, SSRF defense including redirects, backoff/jitter, timeouts and circuit breaker. Hydrate verified references and apply hosting/user blocks/mutes/labels. External cursor scoped to feed/service/viewer; never reuse across algorithms or viewers. Optional feedback opt-in and minimal disclosure. Distinguish upstream failure from empty feed.
5. AP-compatible public collection experiment and Paper-aware discovery. Test standards-conforming AS2 JSON, Content-Type negotiation, stable public IDs, ordered pages and deletion/visibility changes. Pull-only first; opt-in push only after actual interoperability and anti-spam tests. No public client compatibility claim without proof.
6. Capacity and rollout: measure p95/p99 latency, candidate/hydration fanout, cache hit rate, memory/CPU, replay lag and egress; cap work per request, use bounded cache and batch reads, preserve deletion and authorization freshness. Independent service scaling only if measured need; no second broker/index. Disable native adapter independently without breaking Paper feeds or signup.

## Acceptance matrix

- Paper mixed feed includes eligible AP-only and AT-only items plus one copy of a verified dual projection.
- Native AT skeleton contains only genuine compatible AT URIs and works through independent AppView.
- External native feed can be selected in Paper and respects viewer restrictions and labeler subscriptions.
- AP collection pages are valid AS2; unsupported clients are not claimed compatible.
- Blocks, deletion, expiry, audience change, account takedown and revoked access are enforced after caching and reconnect.
- Two viewers cannot receive one another's personalized results; malicious generator cannot reach internal network or receive private credentials; opaque cursors cannot cross viewers.
- Local account publishing and existing P0 gates unaffected; no automatic protocol projection solely for feed eligibility.

## Primary references

- https://docs.bsky.app/docs/starter-templates/custom-feeds
- https://github.com/bluesky-social/feed-generator/blob/main/src/methods/feed-generation.ts
- https://github.com/bluesky-social/feed-generator/blob/main/src/methods/describe-generator.ts
- https://github.com/bluesky-social/atproto/blob/main/packages/bsky/src/api/app/bsky/feed/getFeed.ts
- https://github.com/bluesky-social/bsky/blob/main/lexicons/app/bsky/feed/getFeedSkeleton.json
- https://github.com/bluesky-social/bsky/blob/main/lexicons/app/bsky/feed/generator.json
- https://atproto.com/specs/xrpc
- https://www.w3.org/TR/activitypub/
- https://www.w3.org/TR/activitystreams-core/
