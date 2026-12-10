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
