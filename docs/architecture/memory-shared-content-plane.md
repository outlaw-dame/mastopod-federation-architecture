# Memory and other applications: use the existing unified content plane

Decision: do not introduce a Memory-specific federation envelope, topic, webhook,
resolver, broker or index. This is an implementation direction and qualification
plan, not a production acceptance claim. Applies to Memory, Paper and subsequent
ActivityPods applications.

## Existing source responsibilities

- canonical.v1: durable internal AP/AT intent log, including restricted events.
  Never expose the raw log to browsers or treat every intent as a feed item.
- ap.stream1.local-public.v1 and ap.stream2.remote-public.v1: local and remote
  ActivityPub observation; ap.firehose.v1 is their combined representation. Stream2 is
  written only for its readers (ENABLE_PUBLIC_FEED_STREAMS=true, or AP_STREAM2_ENABLED=true):
  otherwise nothing reads it, and all of it is in the firehose.
- at.ingress.v1 and at.commit.v1: verified external/native AT intake. Do not use
  unverified Jetstream as authority. Verify which records enter canonical.v1.
- UnifiedFeedBridge: existing observe-only projection over canonical.v1 and
  Stream2, emitting canonical.intent.v1. No protocol writes or network hydration.
- FeedRegistry / PodFeedService / PodHydrationService: feed definitions, ordered
  skeletons and authorized current content. SearchIndexerService and shared
  OpenSearch provide eligible public candidates; Pod data remains authoritative.
- Durable Streams: incremental updates, not a source of authority. This means the
  open protocol (https://github.com/durable-streams/durable-streams), which Memory
  writes and serves to apps; a reader resumes from its last offset.
- The sidecar's in-process SSE/WS fan-out (DurableStreamSubscriptionService) is not
  that protocol: it is replayCapable:false, and its cursor is an observation
  position, not a durable replay token. No app reads it, so it is off unless
  ENABLE_PUBLIC_FEED_STREAMS=true.

The canonical publisher truncates summary/plaintext at 1,000 characters; the
wire record is not a full post, does not include full attachments or native
revision proof. Use shared hydration, not another normalization of raw AP in
Memory. Application-specific UI state is allowed; duplicating public content
stores and resolver queues is not the default architecture.

## Implementation sequence and cutover gates

1. Retire proposed memory.ap.v1 work without activating either side of it. Keep
   current live legacy paths intact until replacement acceptance.
2. Fix relay transport vs user share in existing UnifiedFeedBridge; normalize
   screened origin objects for observation only, never forge or federate Create.
   Prove real user ShareAdd/ShareRemove, paired/native alias dedupe and ordering.
3. Qualify complete shared coverage: AP-only Stream2, local AP, verified external
   AT commits, local AT, mirrored aliases, updates, deletes, visibility
   withdrawals, blocks and takedowns. Where a public item becomes restricted,
   emit only the redacted invalidation needed by previously entitled consumers;
   do not widen the audience or expose private replacement content. Use shared
   tombstones and authoritative revisions; no wall-clock last-write-wins.
4. Use existing provider feed query/hydration from a server-side application
   boundary with properly scoped authorization. Do not distribute internal
   sidecar service credentials to clients. Derive viewer identity from the
   authenticated provider session, not caller-supplied identity. Public
   discovery consent is distinct from federation-public status. Preserve
   following, Pod-private reads, user-specific moderation and opt-in feeds.
5. Use Durable Streams (the open protocol, see above) for incremental updates after
   snapshot load.
   Until real replay is qualified, reconnect triggers authorized snapshot
   reconciliation, not a false resume claim. Qualify race-free snapshot/live
   handoff or broker checkpoint replay per source/partition, with bounded work,
   expired retention fallback and crash/rebalance recovery. No additional
   webhook/retry queue. Deduplicate by verified semantic identity and event ID.
6. Preserve full media, content warnings, native revision/CID, reply/quote
   context and long-form content through shared hydration and existing media
   services. Extend shared contracts if missing, not application-specific
   ingestion schemas. No public disclosure based on stale summaries.
7. Route writes to ActivityPods and existing canonical AT writer. Verify the
   native interaction lifecycle independently from the read path. Test actual
   authorized app access and revocation; no signup/PDS gate modifications.
8. After mixed-source integration, outage/recovery, two-viewer isolation,
   performance and exact-head CI/Codex acceptance, disable Memory legacy AP
   webhook/resolver and direct AT ingestion where redundant. Drain existing
   work safely, preserve rollback and migration evidence, remove obsolete
   stores only after data ownership/retention audit. No live switch in this PR.

## Existing implementation references

- fedify-sidecar/src/feed/UnifiedFeedBridge.ts
- fedify-sidecar/src/feed/PublicCanonicalObservation.ts
- fedify-sidecar/src/feed/FeedRegistry.ts
- fedify-sidecar/src/feed/PodFeedService.ts
- fedify-sidecar/src/feed/PodHydrationService.ts
- fedify-sidecar/src/feed/fastify-routes.ts
- fedify-sidecar/src/feed/DurableStreamSubscriptionService.ts
- fedify-sidecar/src/protocol-bridge/canonical/CanonicalIntentPublisher.ts
- docs/architecture/paper-dual-protocol-feeds-plan.md
- docs/architecture/papel-distributed-search-plan.md

## Acceptance evidence (not yet claimed)

Mixed-source fixture against real shared feed services; current revision and
authorization checked on hydration; no invented relay boosts; no stale visible
content after delete/withdrawal; no duplicate alias copies; restart/reconnect
recovers changes or explicitly refreshes snapshot; native interaction routing;
media and warning parity; bounded query/hydration load; no separate Memory
event delivery or federation resolver after coordinated cutover.

## Stable development tracker (14 milestones)

Use this fixed denominator for implementation integration; production
acceptance is independently gated. A merged implementation may be deliberately
unbound or conservative. A passing branch is not a merged capability.
Update evidence as PRs qualify; do not infer production readiness from CI.

| ID | Milestone | Evidence at 2026-12-14 baseline |
| --- | --- | --- |
| M01 | Shared canonical AP and AT content observation | Integrated #353; complete upstream coverage remains an acceptance gate |
| M02 | Native article identity and discovery | Integrated #354 |
| M03 | Authoritative article source retrieval | Integrated #356; runtime authority unbound |
| M04 | Content warnings and sensitivity metadata | Integrated #354 |
| M05 | Media attachment and cover-image hydration | Integrated #354; inline body media in #358 |
| M06 | Media-only revision handling | Integrated #354 |
| M07 | Explicit gateway reconnect contract | Integrated #357 |
| M08 | Replay continuity and authorization safeguards | Integrated #355; restart fence candidate #361 |
| M09 | Stream transport reliability | Integrated #359 |
| M10 | Structured full-article hydration | #358 qualified prior revision; combined head requires qualification |
| M11 | Independent ATProto label evaluation | #360 qualified prior revision; combined head requires qualification |
| M12 | Current-object authorization during historical replay | Outstanding; topic grants are not object grants |
| M13 | Redpanda-backed durable recovery | Outstanding; shared observation-position contract is groundwork only |
| M14 | Memory and Paper end-to-end acceptance | Outstanding; no legacy cutover |

## Recovery acceptance boundary

- Existing logical broker source, partition and decimal offset are observation
  metadata. The v2 encoding is shared across both feed bridges. Older
  partition/offset-only observation cursors do not identify a source. Neither
  form is a replay token.
- A recoverable checkpoint must additionally bind configured broker cluster,
  topic identity/generation, full selected partition vector and authorization
  scope. Never turn a client observation offset into a trusted seek.
- Persist approved delivery or a redacted invalidation before acknowledging
  durable source progress. Prove crash between broker receipt, durable
  publication, acknowledgment and reconnect, including duplicate handling.
- Reconcile expired retention, partition changes and gaps from an authorized
  snapshot; current source revisions and viewer/hosting policy are checked
  independently before any retained content is disclosed.
- Qualify multi-instance fanout and startup/rebalance with the actual existing
  Durable Streams deployment. Redis replay fencing is a conservative fallback,
  not a substitute for this proof. No new broker, queue or app-specific store.
