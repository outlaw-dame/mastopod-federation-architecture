#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SIDECAR_ROOT=$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)

cd "${SIDECAR_ROOT}"

npm exec -- tsc -p tsconfig.json --noEmit
npm exec -- vitest run \
  src/adsp/tests/ControlledActivityPubTarget.test.ts \
  src/adsp/tests/ControlledTargetFixtureClient.test.ts \
  src/adsp/tests/ControlledTargetSnapshotClient.test.ts \
  src/adsp/tests/P2W3EvidenceSummary.test.ts \
  src/adsp/tests/P2W3HostGatewayProxy.test.ts \
  src/adsp/tests/RemoteFixtureActivityPodsOrigin.test.ts \
  src/adsp/tests/RemoteFixtureRedPandaProof.test.ts \
  src/adsp/tests/RemoteFixtureCase.test.ts \
  src/adsp/tests/RemoteFixtureCli.test.ts \
  src/adsp/tests/RemoteFixtureDurableObserver.test.ts \
  src/adsp/tests/RemoteFixtureHandoffClient.test.ts \
  src/adsp/tests/RemoteFixtureLiveRuntime.test.ts \
  src/adsp/tests/RemoteFixtureOutcomeReconciler.test.ts \
  src/adsp/tests/RemoteFixtureRunner.test.ts \
  src/adsp/tests/RemoteFixtureSettlement.test.ts \
  src/queue/tests/RedisStreamsQueue.test.ts \
  src/queue/tests/RedisStreamPayloadCodec.test.ts \
  src/queue/tests/RedisStreamsQueueCompression.test.ts \
  src/queue/tests/DelayedOutboundQueue.test.ts \
  src/delivery/tests/ApdmReplayHorizon.test.ts \
  src/delivery/tests/DurableHandoffIdempotency.test.ts \
  src/delivery/tests/OutboundDeliveryClaimRetention.test.ts \
  src/delivery/tests/OutboundNotBeforeScheduling.test.ts \
  src/delivery/tests/OutboxIntentWorker.test.ts \
  src/federation/relay/ApRelaySubscriptionService.test.ts \
  src/delivery/tests/RelayAnnounceHydrator.test.ts \
  src/delivery/tests/RelayAnnounceHydrationInbound.test.ts \
  src/signing/signing-client-relay-authority.test.ts \
  src/signing/SidecarLocalSigningService.test.ts \
  src/delivery/tests/RemoteSharedInboxCacheRetired.test.ts \
  src/delivery/tests/InboundPerRecipientDelivery.test.ts \
  src/delivery/tests/ProviderInboxEventInbound.test.ts \
  src/delivery/tests/RoutingManifest.test.ts \
  src/delivery/tests/StreamOriginAuthority.test.ts \
  src/security/tests/ActivityPubEgressPolicy.test.ts \
  src/security/tests/ActivityPubEgressPolicyPhase5Regression.test.ts \
  src/security/tests/ActivityPubPinnedDns.test.ts \
  src/security/tests/BearerToken.test.ts \
  src/at-adapter/blob/tests/AtBlobStore.test.ts \
  src/at-adapter/blob/tests/AtBlobLifecycle.test.ts \
  src/protocol-bridge/tests/SyncGetBlobRoute.test.ts \
  src/protocol-bridge/tests/CanonicalMediaIdentity.test.ts \
  src/protocol-bridge/tests/BridgeMediaDescriptorDurability.test.ts \
  src/feed/tests/FeedMediaLinker.test.ts \
  src/utils/tests/safeHttp.test.ts \
  src/utils/tests/OutboxIntentDeduper.test.ts \
  src/protocol-bridge/tests/ProtocolBridgeRuntime.test.ts \
  src/protocol-bridge/tests/ProtocolBridgeArticleLinkPreview.test.ts \
  src/protocol-bridge/tests/ProtocolBridgeArticleUpdateRoundTrip.test.ts \
  src/at-adapter/blocks/tests/AtRemoteBlockChecker.test.ts \
  src/at-adapter/identity/AtPlcIdentityXrpc.test.ts \
  src/utils/tests/textSanitize.test.ts \
  src/protocol-bridge/tests/OpenGraphSecurity.test.ts \
  src/protocol-bridge/tests/ProtocolBridgeQuoteSafeBrowsingFlow.test.ts \
  src/safety/linkSafety.test.ts \
  src/safety/LinkSafetyRoutes.test.ts \
  src/protocol-bridge/tests/OpenGraphAuthorAttribution.test.ts \
  src/protocol-bridge/tests/ProtocolBridgeNoteLinkPreview.test.ts \
  src/protocol-bridge/tests/ProtocolBridgeCardImagePins.test.ts \
  src/admin/moderation/media-takedowns.test.ts \
  src/admin/moderation/label-query.test.ts \
  src/admin/moderation/label-emitter.test.ts \
  src/admin/moderation/store.redis.test.ts \
  src/protocol-bridge/tests/ProtocolBridgeAltTextParity.test.ts \
  src/protocol-bridge/tests/ProtocolBridgeQuoteParity.test.ts \
  src/protocol-bridge/tests/GifPresentation.test.ts \
  src/protocol-bridge/tests/ProtocolBridgeVideoParity.test.ts \
  src/at-adapter/oauth/OAuthRefreshTokenStore.scalability.test.ts \
  src/atproto/repo/AtprotoRepoRegistry.scalability.test.ts \
  src/atproto/repo/AtprotoRepoRegistry.collection-index.test.ts \
  src/atproto/repo/AtprotoRepoRegistry.exec-errors.test.ts \
  src/at-adapter/repo/AtprotoRepositoryReadiness.test.ts \
  src/at-adapter/repo/tests/PodRepoClient.test.ts \
  src/at-adapter/xrpc/tests/RepoXrpcRealRepo.test.ts \
  src/at-adapter/tests/Phase7Regression.test.ts \
  src/at-adapter/firehose/tests/PodSequencerClient.test.ts \
  src/at-adapter/firehose/tests/SequencerFirehoseSubscriptionManager.test.ts \
  src/at-adapter/xrpc/tests/SubscribeReposSequencer.test.ts \
  src/at-adapter/xrpc/tests/SyncReadsMultiShard.test.ts \
  src/at-adapter/xrpc/tests/SyncListReposMerge.test.ts \
  src/at-adapter/xrpc/tests/FirehoseClientIp.test.ts \
  src/at-adapter/xrpc/tests/Phase3SmallFixes.test.ts \
  src/at-adapter/relay/RelayCrawlRequester.test.ts \
  src/at-adapter/auth/AtSessionSecret.test.ts \
  src/at-adapter/tests/AtFirehoseWireFormat.test.ts \
  src/utils/tests/internalAuthority.test.ts \
  src/protocol-bridge/tests/RealRepoProtocolParity.test.ts \
  src/protocol-bridge/identity/ObservedAtIdentityStore.scalability.test.ts \
  src/protocol-bridge/notifications/tests/CanonicalNotificationConsumerReliability.test.ts \
  src/protocol-bridge/notifications/tests/CanonicalNotificationConsumerHttpGate.test.ts \
  src/at-adapter/tests/RedisAtFirehoseSourceFence.test.ts \
  src/at-adapter/tests/AtFirehoseFenceLoadBaseline.test.ts \
  src/at-adapter/tests/AtExternalFirehoseLargePayload.test.ts \
  src/at-adapter/tests/RedisExternalAtModeGate.test.ts \
  src/at-adapter/tests/AtIngressBoundedDedupe.test.ts \
  src/at-adapter/tests/AtFirehoseMultiWorkerOwnership.test.ts \
  src/at-adapter/tests/AtFirehoseWebSocketSafety.test.ts \
  src/at-adapter/tests/AtFirehoseCursorFailure.test.ts \
  src/at-adapter/tests/AtExternalFirehoseBootstrap.test.ts \
  src/at-adapter/tests/AtIngressRuntime.test.ts \
  src/at-adapter/tests/AtExternalIngestionPolicy.test.ts \
  src/at-adapter/tests/AtJetstreamSecurity.test.ts \
  src/at-adapter/tests/AtJetstreamWebSocketBackpressure.test.ts \
  src/streams/tests/RedpandaOptionalTopicGovernance.test.ts \
  src/streams/tests/RedpandaTopicIsolation.test.ts \
  src/at-adapter/tests/AtIngressWebhookForwarder.test.ts \
  src/admin/mrf/routes.registry.test.ts \
  src/fep3ab2/tests/Fep3ab2ClientIpBoundary.test.ts \
  src/federation/FedifyKvAdapter.test.ts \
  src/federation/fep8fcf/FedifyFollowersSyncSender.test.ts \
  src/federation/fep8fcf/FollowersSyncService.singleflight.test.ts \
  src/federation/tests/FedifyFastifyBridge.test.ts \
  src/federation/tests/FedifyFederationAdapterOutbound.test.ts \
  src/federation/tests/Phase5OutboundProtocolMatrix.test.ts \
  src/delivery/tests/FederationRuntimeAdapterParity.test.ts \
  src/delivery/tests/LegacyHttpSignatureVerifier.test.ts \
  src/federation/tests/FedifyInboxSenderForgery.test.ts \
  src/federation/fep8fcf/RemoteKeyDocumentFetcher.test.ts \
  src/signing/tests/ActivityPubHttpSignatureGoldenVectors.test.ts \
  src/core-domain/identity/RedisIdentityBindingRepository.test.ts \
  src/interop/ap/FixtureMetadata.test.ts \
  src/interop/ap/FixtureBoundaryRunner.test.ts \
  src/interop/ap/FixtureCorpus.test.ts \
  src/search/tests/PublicContentMapping.test.ts

# Exercise account route CAS, delegated signup, SAI bootstrap and recovery in
# the protected fast lane instead of typechecking them without executing tests.
npm exec -- vitest run src/entryway/tests
