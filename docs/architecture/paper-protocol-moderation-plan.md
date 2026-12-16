# Paper protocol-native moderation and labeler implementation plan

Status: proposed, nonactivated, December 9 2026. Baseline: 44b2d717aa5bd85f9490bd0c693b22ab659f5cf7. P0 unified account remains the release priority. This document clarifies the existing architecture; it creates no new production service.

## Boundaries

ActivityPub MRF governs AP ingress/egress and AP public admission. ATProto uses native labelers and separately enforced hosting, relay, AppView and client policies. Shared provider administration owns local cases, reports, audit and authorized decisions, not a cross-network rewrite mechanism. AT signed source bytes and CIDs remain unchanged. A canonical moderation case can yield distinct authorized AP subject policies, native AT labels, or local-only action; never automatically project a report to every identity or disclose the private reporter.

Media pipeline owns ingestion, validation, derivative processing and raw safety signals, not final policy. Signals can inform AP MRF and AT labeler review. Original AT blob bytes remain content-addressed; derivative assets are separate. Provider takedowns and user label preferences have different authority.

## Existing implementation and gaps

- fedify-sidecar/src/mrf and src/admin/mrf: AP policy runtime, registry and audit.
- fedify-sidecar/src/admin/moderation: local moderation cases, protocol-specific forwarding and label-emitter.ts. Public queryLabels exists; handlers.ts only uses the first uriPatterns element, despite accepting a list. Optional signing configuration allows unsigned local artifacts; public interoperable label emission must be fail-closed without verified key custody.
- No complete subscribeLabels or external labeler discovery/subscription/hydration runtime was located in the inspected primary repositories. This is a source audit, not deployment evidence.
- Existing canonical reporting design: ../../fedify-sidecar/docs/CANONICAL-REPORTING-AND-MODERATION-DESIGN.md. Extend it rather than create another case store.

## Phases (after P0 unless a mandatory hosting-safety defect blocks release)

1. Contract qualification: pin the relevant upstream lexicons and test repeated XRPC query parameters, uri pattern semantics, source selection, limits and opaque pagination across multiple subjects, no duplicates or skipped results; constrain query cost and reject invalid input. Verify CID-specific versus account-level labels, creation/expiry/negation, canonical DAG-CBOR signing and protocol-compatible signature validation against upstream crypto. Separate internal unsigned candidates from publicly emitted signed labels. Keep report identities private.
2. Service identity: evaluate Ozone/reference labeler components versus extending the existing emitter. Prefer reuse, avoid competing case authority. Labeler DID document advertises #atproto_label and #atproto_labeler; publish app.bsky.labeler.service/self with authorized policy metadata. Separate service key from account/commit keys; explicit custody, rotation, discovery, revocation and failure tests. No signing key in logs, queue payloads or public configuration.
3. Durable publication: implement or reuse com.atproto.label.queryLabels and subscribeLabels, sequenced durable label/negation outbox, cursor replay and bounded backfill. Store durable label history in a designated authoritative store; operational caches reconstructable. Test multi-instance ordering, duplicates, cursor expiry, reconnect, source-key changes, expiration, restart and publish failure. Do not invent new Redpanda topics until existing governance and need are reviewed.
4. External labelers: discover by DID and service declaration, validate HTTPS destinations with shared pinned-DNS egress safety, verify labels by source key, scope cursor to source identity, bound connections, backoff/jitter and memory. Cache by source + subject + CID + revision; preserve source provenance and expiry. A missing/failed labeler must be represented explicitly, not silently treated as a clean content verdict.
5. AppView/client integration: honor selected labelers via atproto-accept-labelers and indicate response sources via atproto-content-labelers; expose app.bsky.labeler.getServices where supported. User label preferences (show/warn/hide where permitted) do not override mandatory hosting restrictions, blocks, access control or takedowns. Keep per-viewer preferences out of shared public cache keys unless properly partitioned. Support external report routing with explicit authorized intent and scoped service authentication. Test two users with different subscriptions, invalid signatures, revoked labels, deleted records, blocked users, report privacy and AP-only content.
6. Deployment: optional nonactivated service, qualified exact images, rate limits, queue and cursor recovery, telemetry without subject secrets, controlled reference AppView/Ozone interoperability, rollback disables only optional labeler service not mandatory hosting policy.

Acceptance: AP MRF unaffected; AT source records byte-identical; valid signed labels visible to independent consumers; negative/expired labels correctly handled; authenticated reports reach intended authority; two viewers receive correct independent moderation; no cross-owner leak. No claim of activation until tested.

## Primary references

- https://atproto.com/specs/label
- https://atproto.com/specs/did
- https://docs.bsky.app/docs/advanced-guides/moderation
- https://github.com/bluesky-social/atproto/blob/main/lexicons/com/atproto/label/subscribeLabels.json
- https://github.com/bluesky-social/atproto/blob/main/lexicons/com/atproto/label/queryLabels.json
- https://github.com/bluesky-social/ozone
- https://www.w3.org/TR/activitypub/

## Protocol moderation acceptance tracker — December 14, 2026

This extends the existing plan for Memory, Paper and other ActivityPods apps.
It does not alter the fixed 14-milestone shared-content-plane tracker or assign
signup/PDS work to this track. Completion means qualified runtime behavior,
not a source file or a passing isolated unit test.

| ID | Acceptance requirement | Source evidence / outstanding gate |
| --- | --- | --- |
| PM01 | AP ingress and relay MRF subject/content policy | Existing runtime and policy modules; current live configuration and all ingress paths need acceptance |
| PM02 | AP current account/object subject policy at search, hydration and replay | Read-only subject-policy candidate; full current visibility and provider admission still required |
| PM03 | AP egress policy, rewrites and account/domain blocks | Existing policy machinery; end-to-end route matrix needed |
| PM04 | AP personalized filters, trust sources and ranking | Provider/app wiring and viewer isolation to qualify |
| PM05 | AT native labeler DID identity, key custody and signed emission | Existing designated-key resolver and verified emission; independent deployment/key rotation to qualify |
| PM06 | AT public queryLabels/subscribeLabels, negation and durable sequence | Existing isolated publication/query and replay implementations supersede the older gap assessment; live capability gate remains |
| PM07 | AT external labeler discovery, subscription and current source snapshots | Verified sparse pages and isolated durable per-source label receipt recovery (including subject-reference projection and AOF restart) qualified in #393/#406/#415; hosted receive, complete current source snapshots and activation remain unqualified |
| PM08 | AT account- and record-level label verification, CID/expiry/negation | #360 integrated record evaluator; account-only scope candidate; full source authority still required |
| PM09 | AT selected labeler preferences, native definitions and viewer show/warn/hide policy | Existing private preference service; runtime integration and source-scoped policy semantics needed |
| PM10 | Independent mandatory hosting/access rules, media takedowns and reporting | Existing provider moderation and media machinery; current authority and revocation proof needed |
| PM11 | Shared search/feed/hydration and replay admission | No stale content or account disclosure; redacted invalidations and per-viewer policy; no label-based grant of access |
| PM12 | Two-viewer, two-protocol live acceptance and operational recovery | Pending; include app UI warnings, hiding, labeler outage, policy changes, cache isolation and rollback |

No overall percentage is assigned until the evidence for each full acceptance
requirement is qualified. The earlier source audit is historical: native
query/subscribe and independent public-disclosure gates now exist in code.
Do not activate a public label service or bypass its separate publication gate.

### Current subject checks versus full admission

An AP subject-policy read uses the same exact-match MRF configuration and
domain block reader as ingress. A denied or unavailable contribution cannot
be treated as an allow. An allow contribution is not a current public object,
account status or viewer ACL proof. Use authoritative actor/WebID bindings;
never infer an AP identity from an AT DID or an untrusted alias. No new policy
store or per-feed trace writes.

AT account discovery evaluates exact DID-subject labels without inventing a
record URI or CID. Record hydration also evaluates author labels, plus labels
for the exact record and CID. Both use complete selected-source evidence and
retain source provenance. A successful empty result is not permission to
disclose anything. Mandatory hosting and ACL decisions are independent.

All curation applies before final presentation, including account cards,
search snippets, quoted objects, article bodies, media and replay. Shared
caches must not persist one viewer's moderation decisions as public truth.
Policy changes must invalidate previously returned candidates without exposing
restricted replacement payloads. Native AT signed source bytes remain
unchanged; do not translate an AP MRF rule into an AT label or vice versa
without an explicit authorized protocol-specific decision.

## Operator default configuration — community safety profile

Default external sources (not our signing DID):
- Bluesky Moderation `did:plc:ar7c4by46qjdydhdevvrndac` (official API directory:
  https://github.com/bluesky-social/bsky-docs/blob/main/docs/advanced-guides/api-directory.mdx).
- Blacksky Moderation `did:plc:d2mkddsbmnrgr3domzg5qexf`, @moderation.blacksky.app
  (https://docs.blacksky.community/frequently-asked-questions; service directory:
  https://bluesky.bot/en-us/tools/label-inspector/labelers/did:plc:d2mkddsbmnrgr3domzg5qexf).

Configure `AT_DEFAULT_LABELER_DIDS` as those two comma-separated DIDs (unset
also uses both; explicit `none` disables the defaults). Preserve all
existing stored preference records, including legacy empty preferences and
explicit opt-outs. The preference read path is not proof of subscription,
external label freshness, signature authority, or viewer enforcement.

For a new MRF store, set `ENABLE_MRF_POLICY_RUNTIME=true`,
`MRF_ADMIN_STORE=redis`, `MRF_BOOTSTRAP_PROFILE=community-safety-v1`.
This initializes the existing policy store independently of the admin API;
no new credentials or public routes are required. Existing operator configs
are never overwritten. It seeds AP-only, review-only keyword signals for
harassment, anti-Black rhetoric, misogynoir, threats, doxxing, sexual abuse,
ableism, fatphobia, fraud, impersonation and synthetic media. Literal hits
are not violations (e.g. news, counterspeech and reclaimed language), so
no hard action is applied. The standard subject and domain policies retain
their existing enforcement. Media classification and trusted evidence
mapping, verified external label ingestion and viewer decision integration
are separate gates. No protected-identity inference or copying private
external blocklists. No new local public labeler publication is enabled.

Bluesky community guidelines: https://bsky.social/about/support/community-guidelines
Protocol label signing and lifecycle: https://atproto.com/specs/label

Stage exact qualified image plus these variables; prove startup log, Redis
configuration persistence, no public admin or unqualified publishing routes,
native default preference selection and subsequent end-to-end evidence.
Do not deploy an older pinned image expecting these new flags to work.

## Community safety v2 — hashtag and semantic review

A new uninitialized MRF store can select `MRF_BOOTSTRAP_PROFILE=community-safety-v2`.
An explicit v2 request upgrades only the untouched system v1 dry-run default
through atomic compare-and-set. Customized or disabled policies are preserved.
Startup evidence distinguishes the requested profile from the persisted keyword
profile without logging rules or content. A v2 request alone is not evidence of
activation. Upgrade custom operator configurations through a reviewed settings
change, not blind overwrite.
AP-only concepts have literal, normalized exact-hashtag and semantic variants.
Ranked semantic matching is limited to label action and 32 concepts; exact
literal evidence wins, otherwise the highest threshold-qualified score across
12 bounded sentence-aware windows wins. Existing first-match operator rules
retain their ordering. No private text is sent to a classifier endpoint.
Sampling, model errors, and language coverage are not proof of safety.
The existing quantized MiniLM model is a retrieval model, not a calibrated
toxicity classifier; score thresholds remain provisional pending real model
fixtures. Evaluate multilingual E5-small and a trained toxicity classifier
against counterspeech, reclaimed language, harassment and long-form examples.
No public model download or new dependency is introduced by the ranking code.
