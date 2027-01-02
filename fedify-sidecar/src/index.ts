/**
 * Fedify Sidecar for ActivityPods - v5
 * 
 * Main entry point that initializes and starts all services:
 * - Redis Streams for work queues (inbound/outbound)
 * - RedPanda for event logs (Stream1, Stream2, Firehose)
 * - OpenSearch for activity storage and querying
 * - HTTP server for receiving inbound activities
 * - Workers for processing inbound/outbound activities
 * 
 * Key Architecture:
 * - Redis Streams: Work queues with consumer groups, XAUTOCLAIM for recovery
 * - RedPanda: Event logs only (NOT work queues)
 * - ActivityPods: Signing API (keys never leave), inbox forwarding
 */

process.env["KAFKAJS_NO_PARTITIONER_WARNING"] ??= "1";

import { isRedisStreamCapacityError, REDIS_STREAM_RETRY_AFTER_SECONDS } from "./queue/redis-stream-retention.js";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { ShutdownState, installShutdownAdmission, type ShutdownReason } from "./ops/ShutdownState.js";
import { superviseCriticalWorker } from "./ops/CriticalWorkerSupervisor.js";
import { Redis } from "ioredis";
import { startPublicStreams, type PublicStreamsHandle } from "./public-streams/index.js";
import { RemoteFetchService } from "./remote-fetch/RemoteFetchService.js";
import { RelayAnnounceHydrator, RedisRelayHydrationClaims } from "./delivery/RelayAnnounceHydrator.js";
import { registerRemoteFetchRoute } from "./remote-fetch/routes.js";
import { evaluateActivityPubSubjectPolicy } from "./mrf/ActivityPubSubjectPolicy.js";
import {
  RedisStreamsQueue,
  type QueueConsumerLane,
  createDefaultConfig as createQueueConfig,
  createInboundEnvelope,
  createOutboxIntent,
  createVerifiedInboundEnvelope,
} from "./queue/sidecar-redis-queue.js";
import { createSigningClient } from "./signing/signing-client.js";
import {
  SignatureFormatMemory,
  defaultSignatureFormatMemory,
  isOutboundRfc9421Enabled,
  setDefaultSignatureFormatMemory,
  isRfc9421FirstOnUnknownHosts,
} from "./signing/signature-format-memory.js";
import { createRedPandaProducer } from "./streams/redpanda-producer.js";
import { bearerTokenMatches } from "./security/bearer-token.js";
import { createSearchIndexerService, SearchIndexerService } from "./search/service/SearchIndexerService.js";
import {
  OpenSearchBootstrapService,
  createOpenSearchBootstrapConfig,
} from "./search/service/OpenSearchBootstrapService.js";
import { resolveSearchBackend } from "./config/v6-config.js";
import {
  resolveTopicGovernanceOptionsFromEnv,
  verifyRedpandaTopics,
} from "./streams/redpanda-topic-governance.js";
import { createOutboundWorker, OutboundWorker } from "./delivery/outbound-worker.js";
import { renderHandlerProgressMetrics } from "./delivery/handler-progress.js";
import { createInboundWorker, InboundWorker, localActorOriginsFromEnv } from "./delivery/inbound-worker.js";
import { InboundKeyDocumentLoader } from "./delivery/inbound-key-document-loader.js";
import { createRawInboundIngressHandler, DEFAULT_VERIFY_DEADLINE_MS, InboundIngressVerifier } from "./delivery/raw-inbound-ingress.js";
import { resolveMemoryApWebhookConfig } from "./delivery/memory-ap-webhook-config.js";
import { ownStoryEventsOf, StoriesToPod, storyEventsOf } from "./stories/StoriesToPod.js";
import { storyOriginFetch } from "./stories/originFetch.js";
import { AtIngressToMemory, ownPostsForMemory, resolveMemoryAtWebhookConfig } from "./at-adapter/ingress/AtIngressToMemory.js";
import { InboundIdempotencyGuard } from "./delivery/InboundIdempotencyGuard.js";
import { ProviderAnnounceGuard } from "./delivery/ProviderAnnounceGuard.js";
import { ContentFingerprintGuard } from "./delivery/ContentFingerprintGuard.js";
import { RedisDomainReputationStore } from "./delivery/DomainReputationStore.js";
import { SpamEvaluator } from "./mrf/SpamEvaluator.js";
import { registerSpamDomainAdminRoutes } from "./admin/spam/fastify-routes.js";
import { registerKeywordRulesAdminRoutes } from "./admin/spam/keyword-rules-routes.js";
import { RemoteSharedInboxCache } from "./delivery/RemoteSharedInboxCache.js";
import {
  createOutboxIntentWorker,
  OutboxIntentWorker,
  parseSharedInboxMinRecipients,
} from "./delivery/outbox-intent-worker.js";
import {
  createOriginReconciliationWorker,
  OriginReconciliationWorker,
} from "./delivery/origin-reconciliation-worker.js";
import { logger } from "./utils/logger.js";
import { operatorAlertToPod, startStreamReaderWatch, type StreamReaderWatch } from "./streams/StreamReaderWatch.js";
import type { ApReader } from "./discovery/AccountConsent.js";
import type { ProfileScreen } from "./discovery/AccountProfiles.js";
import { createDiscovery, discoveryAppView, outsideList } from "./discovery/createDiscovery.js";
import { PackIndex } from "./discovery/PackIndex.js";
import { registerDiscoveryRoutes } from "./discovery/routes.js";
import { registerConversationRefreshRoute, registerCountsRefreshRoute, registerFollowedActorsRoute } from "./federation/conversation-backfill/routes.js";
import { registerInboundScreenRoute } from "./delivery/inbound-screen-route.js";
import { ListsInForce, registerListsInForceRoute } from "./admin/moderation/lists-in-force.js";
import { registerServerDomainBlockRoute } from "./admin/moderation/server-domain-blocks.js";
import { FederationBlockService } from "./federation-blocks/FederationBlockService.js";
import { resolveFederationBlocklistConfig } from "./federation-blocks/config.js";
import { hasAdminToken, registerAdminPrivateOnlyGuard, registerFederationBlockAdminRoutes } from "./federation-blocks/admin-routes.js";
import { AuthorChoice } from "./content-terms/AuthorChoice.js";
import { ContentTermScreen } from "./content-terms/ContentTermScreen.js";
import { FederationTrafficMeter } from "./metrics/federation-traffic.js";
import { registerContentTermAdminRoutes } from "./content-terms/admin-routes.js";
import { registerBlobHolderAdminRoute, type BlobHolderSource } from "./at-adapter/blob/blobHolderRoutes.js";
import { federationBlockHosts } from "./federation-blocks/hosts.js";
import { isExcludedFromDiscovery, isFederationSuspended } from "./federation-blocks/active.js";
import { inboundSignerHost } from "./federation-blocks/signer-host.js";
import { HttpAtSyncRebuilder } from "./at-adapter/ingress/HttpAtSyncRebuilder.js";
import { registerStarterPackAtSyncRoute } from "./at-adapter/starterpacks/routes.js";
import { blueskyShortLink,
  RemoteStarterPackReader,
  noteListLeft,
  type RemoteStarterPackReaderCache,
  type RemoteStarterPackReaderDeps } from "./starter-packs/RemoteStarterPackReader.js";
import { OriginalAccounts } from "./starter-packs/OriginalAccounts.js";
import { registerRemoteStarterPackRoute } from "./starter-packs/routes.js";
import { StarterPackAtSync } from "./at-adapter/starterpacks/StarterPackAtSync.js";
import {
  PackOptOutObserver, packLeftNotifier, ReferenceListOptOut, registerReferenceListOptOutRoute,
} from "./at-adapter/starterpacks/ReferenceListOptOut.js";
import { UnaddressedPacks } from "./discovery/UnaddressedPacks.js";
import { PackLinks } from "./discovery/PackLinks.js";
import { ModerationListAtSync } from "./at-adapter/moderationlists/ModerationListAtSync.js";
import { registerModerationListAtSyncRoute } from "./at-adapter/moderationlists/routes.js";
import { StarterPackAvatarResolver } from "./at-adapter/starterpacks/StarterPackAvatarResolver.js";
import { BridgedActorDidResolver } from "./at-adapter/starterpacks/BridgedActorDidResolver.js";
import { DEFAULT_MAX_TAG_RELAYS, fediBuzzTagRelay, FollowedTags, FollowedTagSnapshot } from "./discovery/FollowedTags.js";
import type { LoopsCreators } from "./discovery/LoopsCreators.js";
import { ConversationRecheck } from "./federation/conversation-backfill/ConversationRecheck.js";
import { ActivityPodsClient } from "./services/activitypods-client.js";
import { registerAtXrpcRoutes, attachSubscribeReposWebSocket } from "./at-adapter/xrpc/AtXrpcFastifyBridge.js";
import { AtChatProxy, createAppViewProxy, createReportProxy, readAppViewAs, sendFeedInteractionsAs } from "./at-adapter/xrpc/AtChatProxy.js";
import { AtNotificationXrpc, HttpAtPodNotificationClient } from "./at-adapter/notifications/AtNotificationXrpc.js";
import { AtViewerMutes } from "./at-adapter/blocks/AtViewerMutes.js";
import { registerAtPostMediaRoute } from "./at-adapter/xrpc/AtPostMediaRoute.js";
import { registerAtMoveInRoutes } from "./at-adapter/xrpc/AtMoveInRoutes.js";
import { registerAtChatInternalRoute } from "./at-adapter/xrpc/AtChatInternalRoute.js";
import { registerAtAdminSubjectStatusRoutes } from "./at-adapter/xrpc/AtAdminSubjectStatusRoutes.js";
import { registerOAuthRoutes } from "./at-adapter/oauth/OAuthFastifyBridge.js";
import { OAuthParStore, OAuthAuthorizationCodeStore, OAuthRefreshTokenStore, OAuthGrantStore, OAuthDpopNonceStore, OAuthConsentChallengeStore, OAuthRateLimitStore } from "./at-adapter/oauth/OAuthRedisStores.js";
import { OAuthAsKeyManager } from "./at-adapter/oauth/OAuthAsKeyManager.js";
import { OAuthClientMetadataFetcher } from "./at-adapter/oauth/OAuthClientMetadataFetcher.js";
import { OAuthAuthorizationServer } from "./at-adapter/oauth/OAuthAuthorizationServer.js";
import { DpopVerifier } from "./at-adapter/oauth/DpopVerifier.js";
import type { OAuthAccessTokenVerifier } from "./at-adapter/oauth/OAuthTokenVerifier.js";
import { OAuthTokenVerifier } from "./at-adapter/oauth/OAuthTokenVerifier.js";
import { CompositeOAuthTokenVerifier } from "./at-adapter/oauth/CompositeOAuthTokenVerifier.js";
import { BackendIntrospectionTokenVerifier } from "./at-adapter/oauth/BackendIntrospectionTokenVerifier.js";
import { OAuthExternalDiscoveryBroker } from "./at-adapter/oauth/OAuthExternalDiscoveryBroker.js";
import { renderOAuthSecurityMetricsLines } from "./at-adapter/oauth/OAuthSecurityMetrics.js";
import { readQueueScrapeSnapshot } from "./metrics/queue-scrape-snapshot.js";
import {
  getMetrics as renderPrometheusMetrics,
  metrics as promMetrics,
} from "./metrics/index.js";
import { parseOAuthRouteRateLimitsFromEnv } from "./at-adapter/oauth/OAuthRateLimitConfig.js";
import { normalizeHeaders } from "./utils/inbound-headers.js";
// AT adapter — identity
import { RedisIdentityBindingRepository } from "./core-domain/identity/RedisIdentityBindingRepository.js";
// AT adapter — repo / alias
import { RedisAtAliasStore } from "./at-adapter/repo/AtAliasStore.js";
import { RedisAtprotoRepoRegistry } from "./atproto/repo/AtprotoRepoRegistry.js";
import { AtSpaceXrpc } from "./at-adapter/spaces/AtSpaceXrpc.js";
import { RemovedRemoteObjects } from "./admin/moderation/post-takedowns.js";
import { createSpaceBlobs } from "./at-adapter/spaces/SpaceBlobStore.js";
import { SpaceRepoNotifier } from "./at-adapter/spaces/SpaceRepoNotifier.js";
import { SpaceCredentials } from "./at-adapter/spaces/SpaceCredentials.js";
import { SpaceAuthority } from "./at-adapter/spaces/SpaceAuthority.js";
import { SpaceCredentialRevoker } from "./at-adapter/spaces/SpaceCredentialRevoker.js";
import { OAuthScopeExpander } from "./at-adapter/oauth/OAuthScopeExpander.js";
import { ClientAttestationVerifier } from "./at-adapter/spaces/ClientAttestationVerifier.js";
import { SpaceSyncers } from "./at-adapter/spaces/SpaceSyncers.js";
import { createPodRepoClientFromEnv } from "./at-adapter/repo/PodRepoClient.js";
import { PodRepoRecordReader } from "./at-adapter/repo/AtRecordReader.js";
import { AtprotoRepositoryReadiness } from "./at-adapter/repo/AtprotoRepositoryReadiness.js";
import { AtRepoCommitService } from "./at-adapter/repo/AtRepoCommitService.js";
import { DefaultAtRkeyService } from "./at-adapter/repo/AtRkeyService.js";
import { DefaultAtRecordRefResolver } from "./at-adapter/repo/AtRecordRefResolver.js";
import { DefaultAtTargetAliasResolver } from "./at-adapter/repo/AtTargetAliasResolver.js";
// AT adapter — identity / handle
import { DefaultHandleResolutionReader } from "./at-adapter/identity/HandleResolutionReader.js";
import { DefaultAtSubjectResolver } from "./at-adapter/identity/AtSubjectResolver.js";
import { HttpIdentityBindingSyncService } from "./at-adapter/identity/IdentityBindingSyncService.js";
import { IdentityWarmupService } from "./at-adapter/identity/IdentityWarmupService.js";
import { RedisIdentityWarmCursorStore } from "./at-adapter/identity/RedisIdentityWarmCursorStore.js";
// AT adapter — firehose (frames come from the Pod sequencer, Phase 3)
import { SequencerFirehoseSubscriptionManager } from "./at-adapter/firehose/AtFirehoseSubscriptionManager.js";
import { PodSequencerClient, PodSequencerTail } from "./at-adapter/firehose/PodSequencerClient.js";
import { RelayCrawlRequester, resolveRelayCrawlConfig } from "./at-adapter/relay/RelayCrawlRequester.js";
import { resolveAtSessionSecret } from "./at-adapter/auth/AtSessionSecret.js";
import {
  parseAvailableUserDomains,
  parseInviteCodeRequired,
} from "./at-adapter/xrpc/routes/ServerDescribeServerRoute.js";
import {
  selectExternalAtIngestionSource,
  requireVerifiedExternalFirehoseReady,
  requireVerifiedExternalTopicGovernance,
} from "./at-adapter/ingress/AtExternalIngestionPolicy.js";
import { RedisExternalAtModeGate } from "./at-adapter/ingress/RedisExternalAtModeGate.js";
import { isExternalAtprotoBinding } from "./at-adapter/identity/ExternalAccountMode.js";
import { XrpcErrors } from "./at-adapter/xrpc/middleware/XrpcErrorMapper.js";
import { ExternalAtIngestionFence } from "./at-adapter/ingress/ExternalAtIngestionFence.js";
// AT adapter — auth / session
import { DefaultAtSessionTokenService } from "./at-adapter/auth/DefaultAtSessionTokenService.js";
import { DefaultAtAccountResolver } from "./at-adapter/auth/DefaultAtAccountResolver.js";
import { DefaultAtSessionService } from "./at-adapter/auth/DefaultAtSessionService.js";
import { RedisSessionFamilyStateStore } from "./at-adapter/auth/SessionFamilyStateStore.js";
import {
  RedisSessionRevocationStore,
  isSessionCredential,
  type SessionRevocationStore,
} from "./at-adapter/auth/SessionRevocationStore.js";
import { createHttpAtPasswordVerifier } from "./at-adapter/auth/HttpAtPasswordVerifier.js";
import { LocalAtPasswordVerifier } from "./at-adapter/auth/LocalAtPasswordVerifier.js";
import { AT_BLOB_MAX_BYTES, createAtBlobStoreFromEnv, MediaPipelineAtBlobStore } from "./at-adapter/blob/AtBlobStore.js";
import { DefaultBlobReferenceMapper } from "./at-adapter/blob/BlobReferenceMapper.js";
import { DefaultAtBlobUploadService } from "./at-adapter/blob/AtBlobUploadService.js";
import { AtBlobLifecycle, type BlobLifecycleIndex } from "./at-adapter/blob/AtBlobLifecycle.js";
import { AccountDeletionBlobSweeper, RedisAccountDeletionSweepState } from "./at-adapter/blob/AccountDeletionBlobSweeper.js";
// AT local fixture signing (dev/test only — activated by AT_LOCAL_FIXTURE=true)
// AT adapter — projection
import { DefaultAtProjectionPolicy } from "./at-adapter/projection/AtProjectionPolicy.js";
import { DefaultAtProjectionWorker } from "./at-adapter/projection/AtProjectionWorker.js";
import { DefaultProfileRecordSerializer } from "./at-adapter/projection/serializers/ProfileRecordSerializer.js";
import { DefaultPostRecordSerializer } from "./at-adapter/projection/serializers/PostRecordSerializer.js";
import { DefaultStandardDocumentRecordSerializer } from "./at-adapter/projection/serializers/StandardDocumentRecordSerializer.js";
import { DefaultFacetBuilder } from "./at-adapter/projection/serializers/FacetBuilder.js";
import { DefaultEmbedBuilder } from "./at-adapter/projection/serializers/EmbedBuilder.js";
import { DefaultImageEmbedBuilder } from "./at-adapter/projection/serializers/ImageEmbedBuilder.js";
import { StoredAttachmentMediaResolver } from "./at-adapter/projection/serializers/StoredAttachmentMediaResolver.js";
import { DefaultVideoEmbedBuilder } from "./at-adapter/projection/serializers/VideoEmbedBuilder.js";
import { DefaultFollowRecordSerializer } from "./at-adapter/projection/serializers/FollowRecordSerializer.js";
import { DefaultLikeRecordSerializer } from "./at-adapter/projection/serializers/LikeRecordSerializer.js";
import { DefaultRepostRecordSerializer } from "./at-adapter/projection/serializers/RepostRecordSerializer.js";
// AT adapter — writes
import { DefaultAtWriteNormalizer } from "./at-adapter/writes/DefaultAtWriteNormalizer.js";
import { DefaultAtWritePolicyGate } from "./at-adapter/writes/DefaultAtWritePolicyGate.js";
import { UnprojectedRecordWriteGateway } from "./at-adapter/writes/UnprojectedRecordWriteGateway.js";
import { DefaultAtWriteGateway } from "./at-adapter/writes/DefaultAtWriteGateway.js";
import { DefaultCanonicalClientWriteService } from "./at-adapter/writes/DefaultCanonicalClientWriteService.js";
import { RedisAtWriteResultStore } from "./at-adapter/writes/AtWriteResultStore.js";
import type { AtWriteResultStore } from "./at-adapter/writes/AtWriteResultStore.js";
// Signing + event contracts
import type { EventPublisher } from "./core-domain/events/CoreIdentityEvents.js";
import { RedpandaEventPublisher } from "./core-domain/events/RedpandaEventPublisher.js";
import { RedisProjectionLedger } from "./protocol-bridge/idempotency/ProjectionLedger.js";
import { ActivityPubToCanonicalTranslator } from "./protocol-bridge/activitypub/ActivityPubToCanonicalTranslator.js";
import { AtprotoToCanonicalTranslator } from "./protocol-bridge/atproto/AtprotoToCanonicalTranslator.js";
import { CanonicalToActivityPubProjector } from "./protocol-bridge/projectors/CanonicalToActivityPubProjector.js";
import { CanonicalToAtprotoProjector } from "./protocol-bridge/projectors/CanonicalToAtprotoProjector.js";
import { AtprotoWriteGatewayPort } from "./protocol-bridge/adapters/AtprotoWriteGatewayPort.js";
import { EventPublisherActivityPubPort } from "./protocol-bridge/adapters/EventPublisherActivityPubPort.js";
import { ActivityPubBridgeIngressClient } from "./protocol-bridge/runtime/ActivityPubBridgeIngressClient.js";
import { RedisAtSubjectIndex } from "./protocol-bridge/runtime/AtSubjectIndex.js";
import { ActivityPubBridgeOutboundResolverClient } from "./protocol-bridge/runtime/ActivityPubBridgeOutboundResolverClient.js";
import { ActivityPubBridgeActivityResolverClient } from "./protocol-bridge/runtime/ActivityPubBridgeActivityResolverClient.js";
import { ActivityPubBridgeMediaClient } from "./protocol-bridge/runtime/ActivityPubBridgeMediaClient.js";
import { ActivityPubBridgeProfileMediaClient } from "./protocol-bridge/runtime/ActivityPubBridgeProfileMediaClient.js";
import { AtprotoAttachmentMediaResolver } from "./protocol-bridge/runtime/AtprotoAttachmentMediaResolver.js";
import { AtprotoProfileMediaResolver } from "./protocol-bridge/runtime/AtprotoProfileMediaResolver.js";
import { AtprotoLinkPreviewThumbResolver } from "./protocol-bridge/runtime/AtprotoLinkPreviewThumbResolver.js";
import { CardImagePins, redisReleaseRetryStore } from "./protocol-bridge/runtime/CardImagePins.js";
import { linkSafetyFromEnv } from "./safety/linkSafety.js";
import { parseInternalJsonBodies } from "./http/internal-json-bodies.js";
import { redisLinkSafetyCache, registerLinkSafetyRoutes } from "./safety/LinkSafetyRoutes.js";
import { configureLinkSafety } from "./utils/opengraph.js";
import { AtIngressRuntime } from "./at-adapter/ingress/AtIngressRuntime.js";
import { buildAtExternalFirehoseBootstrap, parseAtExternalFirehoseSources } from "./at-adapter/ingress/AtExternalFirehoseBootstrap.js";
import { parseAtUri, POST_COLLECTION, type AtThreadBackfill } from "./at-adapter/ingress/AtThreadBackfill.js";
import { OwnFeeds } from "./discovery/OwnFeeds.js";
import { RelayFeedCounts } from "./discovery/RelayFeedCounts.js";
import { OwnLinks } from "./discovery/OwnLinks.js";
import { BridgedReactions } from "./discovery/BridgedReactions.js";
import { CountsRefresh } from "./discovery/CountsRefresh.js";
import { OwnPosts } from "./discovery/OwnPosts.js";
import { BroughtThreads } from "./discovery/BroughtThreads.js";
import { OldPostOriginals } from "./discovery/OldPostOriginals.js";
import { ReactedPosts } from "./discovery/ReactedPosts.js";
import { LikedTogether } from "./discovery/LikedTogether.js";
import { RelayPostCounts } from "./discovery/RelayPostCounts.js";
import { RelayTagCounts } from "./discovery/RelayTagCounts.js";
import { POSTS_BY_PAGE } from "./discovery/LinkPosts.js";
import { RelayLinkCounts } from "./discovery/RelayLinkCounts.js";
import { RelayTagPosts } from "./discovery/RelayTagPosts.js";
import { topicSampleFromEnv } from "./discovery/TopicSample.js";
import { buildAtIngressRelevance, IdentityBindingLocalAtDidDirectory, resolveAtIngressRelevanceMode, type AtLocalFollowObserver } from "./at-adapter/ingress/AtIngressRelevancePolicy.js";
import {
  isApInteropMediaFixtureEnabled,
  listApInteropMediaFixtureAccesses,
  recordApInteropMediaFixtureAccess,
  resetApInteropMediaFixtureAccesses,
  resolveApInteropMediaFixtureResponse,
} from "./interop/ap/mediaFixtures.js";
import { HttpAtIdentityResolver } from "./at-adapter/ingress/HttpAtIdentityResolver.js";
import { safeGet } from "./utils/safeHttp.js";
import { AtBlockRelationService } from "./at-adapter/blocks/AtBlockRelationService.js";
import { RedisAtBlockRelationStore } from "./at-adapter/blocks/AtBlockRelationStore.js";
import { AtBlockWriteService } from "./at-adapter/blocks/AtBlockWriteService.js";
import { AtBlockPodNotifier } from "./at-adapter/blocks/AtBlockPodNotifier.js";
import { registerAtBlockInternalRoutes } from "./at-adapter/blocks/AtBlockInternalRoutes.js";
import { blocksChangedToMemory } from "./at-adapter/blocks/BlocksChangedToMemory.js";
import { RedisAtListBlockSubscriptionStore } from "./at-adapter/blocks/AtListBlockSubscriptionStore.js";
import { AtListMembershipResolver } from "./at-adapter/blocks/AtListMembershipResolver.js";
import { AtRemoteBlockChecker } from "./at-adapter/blocks/AtRemoteBlockChecker.js";
import { HttpAtRemoteRepoReader } from "./at-adapter/blocks/AtRemoteRepoReader.js";
import { AtActorPreferencesService, RedisAtActorPreferencesStore } from "./at-adapter/blocks/AtActorPreferencesService.js";
import { AtMuteService, HttpAtPodMuteClient } from "./at-adapter/blocks/AtMuteService.js";
import { AppViewPostViewReader, AtBookmarkService, HttpAtPodBookmarkClient } from "./at-adapter/blocks/AtBookmarkService.js";
import { AtPrivateStateXrpc } from "./at-adapter/blocks/AtPrivateStateXrpc.js";
import { AtPlcIdentityXrpc, HttpAtPodPlcIdentityClient } from "./at-adapter/identity/AtPlcIdentityXrpc.js";
import { AtAccountServerXrpc } from "./at-adapter/identity/AtAccountServerXrpc.js";
import { ProductionAtCommitVerifier } from "./at-adapter/ingress/ProductionAtCommitVerifier.js";
import { normalizeActivityPubNoteLinkPreviewMode } from "./protocol-bridge/projectors/activitypub/ActivityPubProjectionPolicy.js";
import {
  normalizeActivityPubDomainRuleList,
} from "./protocol-bridge/projectors/activitypub/ActivityPubDeliveryPolicy.js";
import { ProtocolBridgeRuntime } from "./protocol-bridge/runtime/ProtocolBridgeRuntime.js";
import { createProtocolBridgeContexts } from "./protocol-bridge/runtime/createProtocolBridgeContexts.js";
import { BridgedAccountChecker, createBridgedTargetResolver } from "./protocol-bridge/runtime/BridgedTargetResolver.js";
import { RedisBridgedCopyStore } from "./search/aliases/BridgedCopyStore.js";
import { RedisBridgeProfileMediaStore } from "./protocol-bridge/profile/BridgeProfileMedia.js";
import { RedisBridgePostMediaStore } from "./protocol-bridge/post/BridgePostMedia.js";
import { RedisObservedAtIdentityStore } from "./protocol-bridge/identity/ObservedAtIdentityStore.js";
import { AtIdentityObservationService } from "./protocol-bridge/identity/AtIdentityObservationService.js";
import { ApToAtProjectionWorker } from "./protocol-bridge/workers/ApToAtProjectionWorker.js";
import { AtToApProjectionWorker } from "./protocol-bridge/workers/AtToApProjectionWorker.js";
import { OwnActionPublisher } from "./protocol-bridge/runtime/OwnActionPublisher.js";
import { RedisOwnActionStore } from "./protocol-bridge/runtime/OwnActionStore.js";
import { OwnPostPublisher, type OwnPostPublisherDeps } from "./protocol-bridge/runtime/OwnPostPublisher.js";
import { OldPostsPublisher } from "./protocol-bridge/runtime/OldPostsPublisher.js";
import { RedisPostLinkStore } from "./protocol-bridge/runtime/PostLinkStore.js";
import { SamePostsToMemory, samePostsEndpoint } from "./protocol-bridge/runtime/SamePostsToMemory.js";
import { CanonicalIntentPublisher, CANONICAL_V1_TOPIC } from "./protocol-bridge/canonical/CanonicalIntentPublisher.js";
import { CanonicalNotificationConsumer } from "./protocol-bridge/notifications/CanonicalNotificationConsumer.js";
import { registerAtIdentityObservabilityFastifyRoutes } from "./admin/at-observability/fastify-routes.js";
// Fedify runtime integration (feature-flagged: ENABLE_FEDIFY_RUNTIME_INTEGRATION=true)
import { FedifyKvAdapter } from "./federation/FedifyKvAdapter.js";
import { createFedifyAdapter, type FedifyFederationAdapter } from "./federation/FedifyFederationAdapter.js";
import { registerFedifyRoutes, registerFedifyActorAlias } from "./federation/FedifyFastifyBridge.js";
import { FollowersSyncActivityPodsClient } from "./federation/fep8fcf/FollowersSyncActivityPodsClient.js";
import { FollowersSyncService } from "./federation/fep8fcf/FollowersSyncService.js";
import { registerFollowersSyncRoutes } from "./federation/fep8fcf/FollowersSyncFastifyBridge.js";
import { registerBlockedCollectionRoutes } from "./federation/fep-c648/BlockedCollectionFastifyBridge.js";
import { registerMutedCollectionRoutes } from "./federation/MutedCollectionFastifyBridge.js";
import { registerKeyPackagesRoutes } from "./federation/mls/KeyPackagesFastifyBridge.js";
import { registerMlsMessagesRoutes } from "./federation/mls/MlsMessagesFastifyBridge.js";
import { registerHashtagRoutes } from "./federation/HashtagFastifyBridge.js";
import {
  ConversationBackfillService,
  RedisConversationBackfillClaims,
} from "./federation/conversation-backfill/ConversationBackfillService.js";
import { OriginReconciliationService } from "./federation/origin-reconciliation/OriginReconciliationService.js";
import { SidecarLocalSigningService } from "./signing/SidecarLocalSigningService.js";
import {
  evaluateOutboundWebhookBackpressure,
  normalizeAndDedupeOutboundTargets,
  OutboundWebhookValidationError,
  resolveOutboundWebhookBackpressureConfigFromEnv,
  resolveOutboxWebhookAdmission,
  validateApdmWebhookIdentity,
} from "./delivery/outbound-webhook.js";
import { registerMrfAdminIntegration } from "./admin/mrf/integration.js";
import { resolveMrfBootstrapProfile } from "./admin/mrf/community-safety-profile.js";
import { resolveDefaultAtLabelers } from "./admin/moderation/default-labelers.js";
import { AppLabelLookup } from "./admin/moderation/app-label-lookup.js";
import { OpenSearchDocumentStore } from "./feed/OpenSearchDocumentStore.js";
import { LabelerDefinitionsReader, labelerReadConcurrencyFor } from "./admin/moderation/app-labeler-definitions.js";
import { registerAppLabelRoutes } from "./admin/moderation/app-label-routes.js";
import { registerModerationBridgeIntegration } from "./admin/moderation/integration.js";
import type { ModerationBridgeStore } from "./admin/moderation/types.js";
import { ActivityPodsModerationCaseStore } from "./admin/moderation/activitypods-case-store.js";
import { ActivityPodsProviderInboxEventClient } from "./admin/moderation/ActivityPodsProviderInboxEventClient.js";
import {
  ActivityPubReportForwardingService,
  DEFAULT_MODERATION_ACTOR_IDENTIFIER,
  buildModerationActorUri,
  buildProviderActorUriSet,
  PROVIDER_ACTOR_IDENTIFIER,
  PROVIDER_ACTOR_LEGACY_IDENTIFIERS,
  ALL_PROVIDER_ACTOR_IDENTIFIERS,
  PROVIDER_ACTOR_INBOX_PATHS,
} from "./admin/moderation/ActivityPubReportForwardingService.js";
import { CanonicalActivityPubReportForwarder } from "./admin/moderation/CanonicalActivityPubReportForwarder.js";
import { AtprotoReportForwardingService } from "./admin/moderation/AtprotoReportForwardingService.js";
import { CanonicalAtprotoReportForwarder } from "./admin/moderation/CanonicalAtprotoReportForwarder.js";
import {
  ApRelaySubscriptionService,
  resolveRelayActorUrls,
  parseLitePubRelayActorUrls,
  LOOPS_RELAY_ACTOR_URL,
  serverRelayActorUrls,
  videoServerRelays,
} from "./federation/relay/ApRelaySubscriptionService.js";
import {
  AtJetstreamService,
  parseJetstreamUrl,
  safeJetstreamEndpointLabel,
  isTrustedAtToApBridgeExplicitlyEnabled,
  UNVERIFIED_JETSTREAM_TOPIC,
} from "./at-adapter/jetstream/AtJetstreamService.js";
import { Client as OpenSearchNativeClient } from "@opensearch-project/opensearch";
import { openSearchClientOptions, readOpenSearchTransportConfig } from "./search/service/OpenSearchTransport.js";
import { DefaultFeedCandidateService } from "./search/queries/FeedCandidateService.js";
import { FeedRegistry } from "./feed/FeedRegistry.js";
import { DefaultPodFeedService } from "./feed/PodFeedService.js";
import { DefaultPodHydrationService } from "./feed/PodHydrationService.js";
import { FeedMediaLinker } from "./feed/FeedMediaLinker.js";
import { registerMediaLinkRoute } from "./feed/mediaLinkRoutes.js";
import { OpenSearchFeedProvider } from "./feed/OpenSearchFeedProvider.js";
import { OpenSearchHydrator } from "./feed/OpenSearchHydrator.js";
import type { FeedDefinition } from "./feed/contracts.js";
import { registerFeedFastifyRoutes, attachFeedStreamWebSocket } from "./feed/fastify-routes.js";
import { DurableStreamSubscriptionService, buildCapabilityLookup } from "./feed/DurableStreamSubscriptionService.js";
import { FeedStreamKafkaConsumer } from "./feed/FeedStreamKafkaConsumer.js";
import { UnifiedFeedBridge } from "./feed/UnifiedFeedBridge.js";
import type { DurableStreamCapability } from "./feed/DurableStreamContracts.js";
import { AccountEventsToMemory } from "./fep3ab2/AccountEventsToMemory.js";
import { Fep3ab2Runtime } from "./fep3ab2/Fep3ab2Runtime.js";
import {
  buildProviderCapabilities,
  inferProviderProfile,
  renderCapabilitiesResponse,
} from "./capabilities/provider-capabilities.js";
import { evaluateCapabilityGate } from "./capabilities/gates.js";
import { validateProviderCapabilitiesConfig } from "./capabilities/startup-validator.js";
import { buildEntitlementOverridesFromEnv, checkCapabilityLimit } from "./capabilities/entitlement.js";
import type { ProviderProfile } from "./capabilities/types.js";
import { AccountBundleVerifier } from "./entryway/AccountBundleVerifier.js";
import { ActivityPodsAppBootstrapClient } from "./entryway/ActivityPodsAppBootstrapClient.js";
import { ActivityPodsProvisioningClient } from "./entryway/ActivityPodsProvisioningClient.js";
import { openEntrywayPostgres } from "./entryway/PostgresAccountRouteStore.js";
import { buildEntrywayProvidersFromEnv } from "./entryway/config.js";
import { EntrywayProvisioningService } from "./entryway/EntrywayProvisioningService.js";
import { EntrywayRecoveryWorker } from "./entryway/EntrywayRecoveryWorker.js";
import { registerEntrywayFastifyRoutes } from "./entryway/fastify-routes.js";
import { ProviderCapabilitiesPreflight } from "./entryway/ProviderPreflight.js";
import { StaticEntrywayProviderRouter } from "./entryway/ProviderRouter.js";
import { ProviderJwksOwnerSessionProofVerifier } from "./entryway/OwnerSessionProofVerifier.js";
import { MediaAssetSyncConsumer } from "./media/MediaAssetSyncConsumer.js";
import { evaluateMediaSignalPolicy } from "./media/MediaSignalPolicy.js";
import { withVisualReviewMark } from "./media/visualReviewMark.js";
import type { MRFAdminStore } from "./admin/mrf/store.js";
import { applyLocaleHeaders, resolveLocale, t as translateLocale } from "./http/locale.js";
import { assertNoRetiredInternalTokens } from "./config/retired-internal-tokens.js";

function normalizeMrfAdminStoreMode(raw: string | undefined): "memory" | "redis" {
  if (raw === "memory" || raw === "redis") {
    return raw;
  }
  return "redis";
}

type StartupMode = "blocking" | "background";
type StartupPhase = "starting" | "ready" | "failed";

interface StartupTask {
  name: string;
  start(): Promise<void>;
}

interface StartupState {
  mode: StartupMode;
  phase: StartupPhase;
  startedAtMs: number;
  readyAtMs: number | null;
  currentStep: string | null;
  completedSteps: string[];
  failedStep: string | null;
  error: string | null;
}

/** A positive integer from the environment, or the fallback when unset; a malformed value refuses to start. */
/** parseInt-compatible reading (as the workers read the same variables); fallback for anything not positive. */
function lenientPositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d{1,9}$/.test(raw) || Number(raw) < 1) throw new Error(`${name} must be a positive integer`);
  return Number(raw);
}

/** X-Forwarded-For hops to trust (0 or more), or undefined when unset; a malformed value refuses to start. */
function envTrustedProxyHops(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  if (!/^\d{1,2}$/.test(raw)) throw new Error(`${name} must be a whole number of proxy hops (0-99)`);
  return Number(raw);
}

function resolveStartupMode(raw: string | undefined, nodeEnv: string): StartupMode {
  if (raw === "blocking" || raw === "background") {
    return raw;
  }

  return nodeEnv === "production" ? "blocking" : "background";
}

function resolveProviderProfile(raw: string | undefined, enableXrpcServer: boolean): ProviderProfile {
  if (
    raw === "ap-core" ||
    raw === "ap-scale" ||
    raw === "dual-protocol-standard"
  ) {
    return raw;
  }

  return inferProviderProfile(enableXrpcServer);
}

// ATProto handle / hostname syntax (RFC-1035, ≥2 labels, TLD does not start
// with a digit). See https://atproto.com/specs/handle
const AT_HANDLE_HOSTNAME_RE =
  /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

// TLDs reserved for testing/development per RFC 6761 / atproto handle spec.
// Handles using these TLDs cannot resolve in real-world environments.
const AT_RESERVED_DEV_TLDS = new Set([
  "test",
  "localhost",
  "local",
  "invalid",
  "example",
  "internal",
  "alt",
  "arpa",
  "onion",
]);

/**
 * Validate the PDS hostname advertised by `com.atproto.server.describeServer`
 * (and used as the available-user-domain). Hard-fails in production on
 * obvious misconfigurations so traffic never reaches a broken server.
 *
 *   • In production: reject reserved dev TLDs and bare "localhost".
 *   • Always: warn on syntactically invalid hostnames.
 *
 * Note: this is the SIDECAR side of the alignment with the backend's
 * APODS_ATPROTO_LOCAL_PDS_BASE_URL. The two must agree on the public
 * host that fronts /xrpc/* for federation to work.
 */
function assertAtPdsHostnameValid(
  hostname: string,
  log: { warn: (msg: string) => void; info: (msg: string) => void }
): void {
  const isProd = (process.env["NODE_ENV"] || "development") === "production";
  const lower = String(hostname || "").trim().toLowerCase();

  log.info(
    `[at-xrpc] effective AT_PDS_HOSTNAME = "${lower}" (NODE_ENV=${process.env["NODE_ENV"] || "development"})`
  );

  if (!lower) {
    throw new Error("AT_PDS_HOSTNAME is empty; refusing to start XRPC server.");
  }

  // Bare hostnames without a dot are only valid for local dev (e.g.
  // "localhost"). Anything else with no dot is rejected outright.
  if (!lower.includes(".") && lower !== "localhost") {
    throw new Error(
      `AT_PDS_HOSTNAME "${lower}" is not a valid hostname (no TLD).`
    );
  }

  if (lower === "localhost") {
    if (isProd) {
      throw new Error(
        `AT_PDS_HOSTNAME = "localhost" is not allowed in production. Set AT_PDS_HOSTNAME (and APODS_ATPROTO_LOCAL_PDS_BASE_URL on the backend) to the public XRPC host.`
      );
    }
    return;
  }

  if (!AT_HANDLE_HOSTNAME_RE.test(lower)) {
    if (isProd) {
      throw new Error(
        `AT_PDS_HOSTNAME "${lower}" does not match atproto hostname syntax.`
      );
    }
    log.warn(`AT_PDS_HOSTNAME "${lower}" does not match atproto hostname syntax (allowed in dev).`);
    return;
  }

  const tld = lower.split(".").pop()!;
  if (AT_RESERVED_DEV_TLDS.has(tld)) {
    if (isProd) {
      throw new Error(
        `AT_PDS_HOSTNAME "${lower}" uses reserved dev TLD ".${tld}"; not allowed in production.`
      );
    }
    log.warn(`AT_PDS_HOSTNAME "${lower}" uses reserved dev TLD ".${tld}" (dev only).`);
  }
}

// ============================================================================
// Configuration
// ============================================================================

// Local public posts and profile changes reach the ATProto repo, so one account is one identity on both
// networks. On by default; ENABLE_PROTOCOL_BRIDGE_AP_TO_AT=false turns it off.
const protocolBridgeApToAtEnabled = process.env["ENABLE_PROTOCOL_BRIDGE_AP_TO_AT"] !== "false";

const config = {
  version: process.env["VERSION"] || "5.0.0",
  nodeEnv: process.env["NODE_ENV"] || "development",
  startupMode: resolveStartupMode(
    process.env["SIDECAR_STARTUP_MODE"],
    process.env["NODE_ENV"] || "development",
  ),
  port: parseInt(process.env["PORT"] || "8080", 10),
  host: process.env["HOST"] || "0.0.0.0",
  domain: process.env["DOMAIN"] || "localhost",
  sidecarToken: process.env["SIDECAR_TOKEN"] || "",
  providerProfile: process.env["PROVIDER_PROFILE"],
  providerPlan: process.env["PROVIDER_PLAN"] || "standard",
  providerDisplayName: process.env["PROVIDER_DISPLAY_NAME"] || "ActivityPods Provider",
  providerRegion: process.env["PROVIDER_REGION"] || "unknown",
  enableProviderCapabilitiesEndpoint:
    process.env["ENABLE_PROVIDER_CAPABILITIES_ENDPOINT"] !== "false",
  enableAccountProvisioning:
    process.env["ENABLE_ACCOUNT_PROVISIONING"] === "true",
  enableEntryway:
    process.env["ENABLE_ENTRYWAY"] === "true",
  entrywayToken: process.env["ENTRYWAY_TOKEN"] || "",
  entrywayFingerprintSecret: process.env["ENTRYWAY_FINGERPRINT_SECRET"] || "",
  entrywayPublicResolve: process.env["ENTRYWAY_PUBLIC_RESOLVE"] === "true",
  entrywayRequestTimeoutMs: Number.parseInt(process.env["ENTRYWAY_REQUEST_TIMEOUT_MS"] || "10000", 10),
  entrywayRequestMaxAttempts: Number.parseInt(process.env["ENTRYWAY_REQUEST_MAX_ATTEMPTS"] || "4", 10),
  entrywayVerificationTimeoutMs: Number.parseInt(process.env["ENTRYWAY_VERIFICATION_TIMEOUT_MS"] || "8000", 10),
  entrywayVerificationMaxAttempts: Number.parseInt(process.env["ENTRYWAY_VERIFICATION_MAX_ATTEMPTS"] || "3", 10),
  entrywayVerificationStrict: process.env["ENTRYWAY_VERIFICATION_STRICT"] !== "false",
  entrywayStaleProvisioningAfterMs: Number.parseInt(
    process.env["ENTRYWAY_STALE_PROVISIONING_AFTER_MS"] || `${10 * 60 * 1000}`,
    10,
  ),
  entrywayRecoveryIntervalMs: Number.parseInt(process.env["ENTRYWAY_RECOVERY_INTERVAL_MS"] || `${5 * 60 * 1000}`, 10),
  entrywayRecoveryInitialDelayMs: Number.parseInt(process.env["ENTRYWAY_RECOVERY_INITIAL_DELAY_MS"] || `${60 * 1000}`, 10),
  entrywayRecoveryBatchLimit: Number.parseInt(process.env["ENTRYWAY_RECOVERY_BATCH_LIMIT"] || "25", 10),
  entrywayAppBootstrapTimeoutMs: Number.parseInt(process.env["ENTRYWAY_APP_BOOTSTRAP_TIMEOUT_MS"] || "10000", 10),
  entrywayAppBootstrapMaxAttempts: Number.parseInt(process.env["ENTRYWAY_APP_BOOTSTRAP_MAX_ATTEMPTS"] || "4", 10),
  accountProvisioningMaxAccountsPerAppPerDay:
    Number.parseInt(process.env["ACCOUNT_PROVISIONING_MAX_ACCOUNTS_PER_APP_PER_DAY"] || "0", 10),
  enableMediaAssetSync:
    process.env["ENABLE_MEDIA_ASSET_SYNC"] !== "false",
  mediaAssetTopic: process.env["MEDIA_ASSET_TOPIC"] || "media.asset.created.v1",
  
  // Feature flags
  enableOutboundWorker: process.env["ENABLE_OUTBOUND_WORKER"] !== "false",
  // Verify a raw inbox delivery's HTTP Signature before answering 202 (401 /
  // 503 otherwise). On by default; "false" restores accept-then-verify.
  inboundVerifyBeforeAccept: process.env["INBOUND_VERIFY_BEFORE_ACCEPT"] !== "false",
  enableInboundWorker: process.env["ENABLE_INBOUND_WORKER"] !== "false",
  enableOutboxIntentWorker: process.env["ENABLE_OUTBOX_INTENT_WORKER"] !== "false",
  enableOutboxWebhookAdmission: resolveOutboxWebhookAdmission(
    process.env["ENABLE_OUTBOX_INTENT_WORKER"] !== "false",
    process.env["ENABLE_OUTBOX_WEBHOOK_ADMISSION"],
  ),
  enableOriginReconciliation:
    process.env["ENABLE_ORIGIN_RECONCILIATION"] !== "false" &&
    process.env["ENABLE_FEDIFY_RUNTIME_INTEGRATION"] === "true",
  enableOpenSearchIndexer: process.env["ENABLE_OPENSEARCH_INDEXER"] !== "false",
  searchBackend: resolveSearchBackend(process.env["SEARCH_BACKEND"]),
  enableXrpcServer: process.env["ENABLE_XRPC_SERVER"] !== "false",
  enableFedifyRuntimeIntegration:
    process.env["ENABLE_FEDIFY_RUNTIME_INTEGRATION"] === "true",
  enableFollowersSync: process.env["ENABLE_FOLLOWERS_SYNC"] === "true",
  enableProtocolBridgeApToAt: protocolBridgeApToAtEnabled,
  // Trusted canonical bridge activation must be explicit. The unverified
  // Jetstream subscriber never turns on an independent protocol bridge.
  enableProtocolBridgeAtToAp:
    isTrustedAtToApBridgeExplicitlyEnabled(process.env),
  // Posts our own accounts write in ATProto apps, published by their Pod to
  // the fediverse. Needs the ActivityPub-to-ATProto side, whose loop guard
  // keeps them from being written to ATProto again.
  // OWN_AT_POSTS_TO_FEDIVERSE=false turns it off.
  enableOwnAtPostsToFediverse:
    protocolBridgeApToAtEnabled &&
    process.env["OWN_AT_POSTS_TO_FEDIVERSE"] !== "false" &&
    !!process.env["ACTIVITYPODS_TOKEN"]?.trim(),
  // Their likes, reposts, follows and profile changes too.
  // OWN_AT_ACTIONS_TO_FEDIVERSE=false turns only these off.
  enableOwnAtActionsToFediverse: process.env["OWN_AT_ACTIONS_TO_FEDIVERSE"] !== "false",
  enableMrfAdminApi: process.env["ENABLE_MRF_ADMIN_API"] === "true",
  enableMrfPolicyRuntime: process.env["ENABLE_MRF_POLICY_RUNTIME"] === "true",
  mrfBootstrapProfile: resolveMrfBootstrapProfile(process.env["MRF_BOOTSTRAP_PROFILE"]),
  enableApInteropMediaFixtures: isApInteropMediaFixtureEnabled(),
  mrfAdminToken: process.env["MRF_ADMIN_TOKEN"] || "",
  mrfAdminStore: normalizeMrfAdminStoreMode(process.env["MRF_ADMIN_STORE"]),
  mrfAdminRedisPrefix: process.env["MRF_ADMIN_REDIS_PREFIX"] || "mrf:admin",
  enableModerationBridgeApi:
    process.env["ENABLE_MODERATION_BRIDGE_API"] === "true" ||
    process.env["ENABLE_MRF_ADMIN_API"] === "true",
  enableActivityPubReportForwarder:
    process.env["ENABLE_ACTIVITYPUB_REPORT_FORWARDER"] !== "false" &&
    (process.env["ENABLE_MODERATION_BRIDGE_API"] === "true"
      || process.env["ENABLE_MRF_ADMIN_API"] === "true"),
  enableAtprotoReportForwarder:
    process.env["ENABLE_ATPROTO_REPORT_FORWARDER"] !== "false" &&
    (process.env["ENABLE_MODERATION_BRIDGE_API"] === "true"
      || process.env["ENABLE_MRF_ADMIN_API"] === "true"),
  // Provider actor exists whenever the moderation bridge API is on, regardless
  // of whether outbound AP report forwarding is also enabled.  Serves the
  // actor document, inbox, and outbox independently of the forwarding pipeline.
  // Set ENABLE_PROVIDER_ACTOR=false to disable explicitly.
  enableProviderActor:
    process.env["ENABLE_PROVIDER_ACTOR"] !== "false" &&
    (process.env["ENABLE_MODERATION_BRIDGE_API"] === "true"
      || process.env["ENABLE_MRF_ADMIN_API"] === "true"),
  moderationBridgeRedisPrefix:
    process.env["MODERATION_BRIDGE_REDIS_PREFIX"] || "moderation:bridge",
  moderationLabelerDid:
    process.env["MODERATION_LABELER_DID"] || `did:web:${process.env["DOMAIN"] || "localhost"}`,
  moderationLabelerSigningKeyHex: process.env["MODERATION_LABELER_SIGNING_KEY_HEX"] || "",
  moderationAtAdminXrpcBaseUrl: process.env["MODERATION_AT_ADMIN_XRPC_BASE_URL"] || "",
  moderationAtAdminBearerToken: process.env["MODERATION_AT_ADMIN_BEARER_TOKEN"] || "",
  moderationAtAdminTimeoutMs: Number.parseInt(
    process.env["MODERATION_AT_ADMIN_TIMEOUT_MS"] || "5000",
    10,
  ),

  // AP relay subscription
  // AP_RELAY_ACTOR_URLS: comma-separated relay actor URLs to follow.
  // Unset or blank -> DEFAULT_RELAY_ACTOR_URLS (39 relay.fedi.buzz instance
  // feeds plus relay.toot.io, which passes our public posts on; listed in
  // ApRelaySubscriptionService.ts); "none" disables relay
  // subscription entirely. Feeds dropped from the list are unfollowed.
  apRelayActorUrls: resolveRelayActorUrls(process.env["AP_RELAY_ACTOR_URLS"]),
  // AP_SERVER_RELAY_HOSTS: Akkoma and Pleroma servers whose own relay is followed on top of that list, receive only.
  // Unset or blank -> DEFAULT_SERVER_RELAY_HOSTS; "none" follows none of them.
  apServerRelayActorUrls: serverRelayActorUrls(process.env["AP_SERVER_RELAY_HOSTS"], process.env["AP_RELAY_ACTOR_URLS"]),
  // AP_RELAY_LOCAL_ACTOR_URI: the local AP actor that sends Follow activities
  // to relay servers.  Must be an actor whose private key is held by
  // ActivityPods.  Defaults to https://${DOMAIN}/users/relay.
  apRelayLocalActorUri: process.env["AP_RELAY_LOCAL_ACTOR_URI"] || "",
  // How often (ms) to re-check relay subscriptions. Default: 24 h.
  apRelayResubscribeIntervalMs: Number.parseInt(
    process.env["AP_RELAY_RESUBSCRIBE_INTERVAL_MS"] || `${24 * 60 * 60 * 1_000}`,
    10,
  ),

  // Canonical event log (canonical.v1) — durable protocol-neutral record of
  // every translated CanonicalIntent from both AT and AP bridge workers.
  // ENABLE_CANONICAL_EVENT_LOG=true activates publishing from projection workers.
  // ENABLE_CANONICAL_NOTIFICATIONS=true activates the in-app notification consumer.
  // CANONICAL_TOPIC overrides the default topic name (canonical.v1).
  enableCanonicalEventLog:
    process.env["ENABLE_CANONICAL_EVENT_LOG"] !== "false" &&
    (protocolBridgeApToAtEnabled ||
      process.env["ENABLE_PROTOCOL_BRIDGE_AT_TO_AP"] === "true" ||
      process.env["ENABLE_MODERATION_BRIDGE_API"] === "true" ||
      process.env["ENABLE_MRF_ADMIN_API"] === "true" ||
      process.env["ENABLE_ACTIVITYPUB_REPORT_FORWARDER"] === "true" ||
      process.env["ENABLE_ATPROTO_REPORT_FORWARDER"] === "true"),
  enableCanonicalNotifications:
    process.env["ENABLE_CANONICAL_NOTIFICATIONS"] !== "false" &&
    (protocolBridgeApToAtEnabled ||
      process.env["ENABLE_PROTOCOL_BRIDGE_AT_TO_AP"] === "true"),
  canonicalTopic: process.env["CANONICAL_TOPIC"] || CANONICAL_V1_TOPIC,

  // ATProto Jetstream is an unsigned, optional alternative to the verified
  // external Sync v1.1 firehose; the two sources are mutually exclusive.
  // ENABLE_AT_JETSTREAM=true activates only unverified staging ingestion.
  // JETSTREAM_URL overrides the default endpoint (wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post).
  // JETSTREAM_MAX_EVENTS: if set, service exits cleanly after N published events (useful for smoke tests).
  enableAtJetstream: process.env["ENABLE_AT_JETSTREAM"] === "true",
  atJetstreamUrl: parseJetstreamUrl(process.env["JETSTREAM_URL"]),
  // Unverified Jetstream JSON must never flow directly into the
  // signature-verified ATProto ingress or canonical protocol bridge.
  atJetstreamPublishTopic:
    process.env["AT_JETSTREAM_PUBLISH_TOPIC"] || UNVERIFIED_JETSTREAM_TOPIC,
  atJetstreamMaxEvents: process.env["JETSTREAM_MAX_EVENTS"]
    ? Number.parseInt(process.env["JETSTREAM_MAX_EVENTS"], 10)
    : undefined,

  // Phase 7: AT session token secret (min 32 chars). Required in production
  // when ENABLE_XRPC_SERVER is true: startup is refused without it.
  atSessionSecret: process.env["AT_SESSION_SECRET"] || "",

  // Phase 7: PDS hostname advertised in server.describeServer
  atPdsHostname: process.env["AT_PDS_HOSTNAME"] || process.env["DOMAIN"] || "localhost",

  // ATProto OAuth settings
  enableAtprotoOauth: process.env["ENABLE_ATPROTO_OAUTH"] !== "false",
  atOauthIssuer: process.env["AT_OAUTH_ISSUER"] || "http://localhost:8080",
  atOauthAuthorizationServerOrigin:
    process.env["AT_OAUTH_AUTHORIZATION_SERVER_ORIGIN"] || "http://localhost:8080",
  atOauthResourceServerOrigin:
    process.env["AT_OAUTH_RESOURCE_SERVER_ORIGIN"] || "http://localhost:8080",
  atOauthClientMetadataTimeoutMs: Number.parseInt(
    process.env["AT_OAUTH_CLIENT_METADATA_TIMEOUT_MS"] || "6000",
    10
  ),
  atOauthClientMetadataMaxAttempts: Number.parseInt(
    process.env["AT_OAUTH_CLIENT_METADATA_MAX_ATTEMPTS"] || "4",
    10
  ),
  atOauthExternalDiscoveryTimeoutMs: Number.parseInt(
    process.env["AT_OAUTH_EXTERNAL_DISCOVERY_TIMEOUT_MS"] || "6000",
    10
  ),
  atOauthExternalDiscoveryMaxAttempts: Number.parseInt(
    process.env["AT_OAUTH_EXTERNAL_DISCOVERY_MAX_ATTEMPTS"] || "4",
    10
  ),
  atOauthAllowLocalhostHttpDiscovery: process.env["AT_OAUTH_ALLOW_LOCALHOST_HTTP_DISCOVERY"] === "true",
  atOauthBackendIntrospectionTimeoutMs: Number.parseInt(
    process.env["AT_OAUTH_BACKEND_INTROSPECTION_TIMEOUT_MS"] || "3000",
    10
  ),
  atOauthBackendIntrospectionMaxAttempts: Number.parseInt(
    process.env["AT_OAUTH_BACKEND_INTROSPECTION_MAX_ATTEMPTS"] || "3",
    10
  ),

  // Phase 7: durable write-result correlation settings
  atWriteResultTtlSec: Number.parseInt(process.env["AT_WRITE_RESULT_TTL_SEC"] || "120", 10),
  atWriteResultKeyPrefix: process.env["AT_WRITE_RESULT_KEY_PREFIX"] || "at:write-result",
  atWriteResultChannelPrefix: process.env["AT_WRITE_RESULT_CHANNEL_PREFIX"] || "at:write-result:ch",

  // Local fixture mode — for development / integration testing ONLY.
  // When true: uses LocalAtPasswordVerifier (no ActivityPods auth call) and
  // LocalAtSigningService (secp256k1 signing from Redis-stored fixture keys).
  // NEVER set in production.  Requires provision-test-fixture.ts to have been run.
  atLocalFixture: process.env["AT_LOCAL_FIXTURE"] === "true",

  identityWarmIntervalMs: Number.parseInt(process.env["IDENTITY_WARM_INTERVAL_MS"] || "30000", 10),
  identityWarmBatchLimit: Number.parseInt(process.env["IDENTITY_WARM_BATCH_LIMIT"] || "100", 10),
  externalPdsTimeoutMs: Number.parseInt(process.env["EXTERNAL_PDS_TIMEOUT_MS"] || "8000", 10),
  externalPdsMaxAttempts: Number.parseInt(process.env["EXTERNAL_PDS_MAX_ATTEMPTS"] || "5", 10),
  didDocCacheTtlSeconds: Number.parseInt(process.env["DID_DOC_CACHE_TTL_SECONDS"] || "300", 10),
  atOauthRouteRateLimits: parseOAuthRouteRateLimitsFromEnv(process.env),
  protocolBridgeConsumerGroupId:
    process.env["PROTOCOL_BRIDGE_CONSUMER_GROUP_ID"] || "fedify-sidecar-protocol-bridge",
  protocolBridgeApSourceTopic:
    process.env["PROTOCOL_BRIDGE_AP_SOURCE_TOPIC"] ||
    process.env["STREAM1_TOPIC"] ||
    "ap.stream1.local-public.v1",
  protocolBridgeAtCommitTopic:
    process.env["PROTOCOL_BRIDGE_AT_COMMIT_TOPIC"] || "at.commit.v1",
  protocolBridgeAtVerifiedIngressTopic:
    process.env["PROTOCOL_BRIDGE_AT_VERIFIED_INGRESS_TOPIC"] || "at.ingress.v1",
  protocolBridgeApIngressTopic:
    process.env["PROTOCOL_BRIDGE_AP_INGRESS_TOPIC"] || "ap.atproto-ingress.v1",
  // Phase 3: the shard (of ATPROTO_REPO_SHARDS) whose sequencer numbers every subscribeRepos frame.
  atSequencerShard: process.env["ATPROTO_SEQUENCER_SHARD"]?.trim() || "0",
  // subscribeRepos limits: backfills (cursor replays) running at once, sockets per client address, and the
  // X-Forwarded-For hops trusted for that address (unset: every hop, as the Fastify app's trustProxy: true).
  atFirehoseMaxConcurrentBackfills: envPositiveInt("AT_FIREHOSE_MAX_CONCURRENT_BACKFILLS", 4),
  atFirehoseMaxConnectionsPerIp: envPositiveInt("AT_FIREHOSE_MAX_CONNECTIONS_PER_IP", 20),
  atFirehoseTrustedProxyHops: envTrustedProxyHops("AT_FIREHOSE_TRUSTED_PROXY_HOPS"),
  atExternalFirehoseConsumerGroupId:
    process.env["AT_EXTERNAL_FIREHOSE_CONSUMER_GROUP_ID"] || "fedify-sidecar-at-firehose-external",
  atExternalFirehoseRawTopic:
    process.env["AT_EXTERNAL_FIREHOSE_RAW_TOPIC"] || "at.firehose.raw.v1",
  enableAtExternalFirehose: process.env["ENABLE_AT_EXTERNAL_FIREHOSE"] === "true",
  protocolBridgeLedgerTtlSec: Number.parseInt(
    process.env["PROTOCOL_BRIDGE_LEDGER_TTL_SEC"] || `${60 * 60 * 24 * 14}`,
    10,
  ),
  protocolBridgeIngressTimeoutMs: Number.parseInt(
    process.env["PROTOCOL_BRIDGE_INGRESS_TIMEOUT_MS"] || "10000",
    10,
  ),
  protocolBridgeOutboundResolutionTimeoutMs: Number.parseInt(
    process.env["PROTOCOL_BRIDGE_OUTBOUND_RESOLUTION_TIMEOUT_MS"] || "10000",
    10,
  ),
  protocolBridgeActivityResolutionTimeoutMs: Number.parseInt(
    process.env["PROTOCOL_BRIDGE_ACTIVITY_RESOLUTION_TIMEOUT_MS"] || "10000",
    10,
  ),
  protocolBridgeProfileMediaTimeoutMs: Number.parseInt(
    process.env["PROTOCOL_BRIDGE_PROFILE_MEDIA_TIMEOUT_MS"] || "10000",
    10,
  ),
  protocolBridgeProfileMediaMaxBytes: Number.parseInt(
    process.env["PROTOCOL_BRIDGE_PROFILE_MEDIA_MAX_BYTES"] || `${5 * 1024 * 1024}`,
    10,
  ),
  protocolBridgeAttachmentMediaTimeoutMs: Number.parseInt(
    process.env["PROTOCOL_BRIDGE_ATTACHMENT_MEDIA_TIMEOUT_MS"] || "20000",
    10,
  ),
  protocolBridgeAttachmentMediaMaxBytes: Number.parseInt(
    process.env["PROTOCOL_BRIDGE_ATTACHMENT_MEDIA_MAX_BYTES"] || `${50 * 1024 * 1024}`,
    10,
  ),
  protocolBridgeProfileMediaTtlSec: Number.parseInt(
    process.env["PROTOCOL_BRIDGE_PROFILE_MEDIA_TTL_SEC"] || "0",
    10,
  ),
  protocolBridgePostMediaTtlSec: Number.parseInt(
    process.env["PROTOCOL_BRIDGE_POST_MEDIA_TTL_SEC"] || "0",
    10,
  ),
  protocolBridgeApNoteLinkPreviewMode: normalizeActivityPubNoteLinkPreviewMode(
    process.env["PROTOCOL_BRIDGE_AP_NOTE_LINK_PREVIEW_MODE"],
  ),
  protocolBridgeApNoteLinkPreviewRichDomains: normalizeActivityPubDomainRuleList(
    process.env["PROTOCOL_BRIDGE_AP_NOTE_LINK_PREVIEW_RICH_DOMAINS"],
  ),
  protocolBridgeApNoteLinkPreviewDisabledDomains: normalizeActivityPubDomainRuleList(
    process.env["PROTOCOL_BRIDGE_AP_NOTE_LINK_PREVIEW_DISABLED_DOMAINS"],
  ),
};

const outboundWebhookBackpressureConfig = resolveOutboundWebhookBackpressureConfigFromEnv();
// Same setting the outbox-intent worker reads (default 2; 1 restores the old always-shared behaviour).
const outboundSharedInboxMinRecipients = parseSharedInboxMinRecipients(process.env["OUTBOUND_SHARED_INBOX_MIN_RECIPIENTS"]);

// ============================================================================
// Global State
// ============================================================================
let queue: RedisStreamsQueue | null = null;
let outboundWorker: OutboundWorker | null = null;
let inboundWorker: InboundWorker | null = null;
let outboxIntentWorker: OutboxIntentWorker | null = null;
let originReconciliationWorker: OriginReconciliationWorker | null = null;
let opensearchIndexer: SearchIndexerService | null = null;
let atRedisClient: Redis | null = null;
let externalAtModeGate: RedisExternalAtModeGate | null = null;
let writeResultStore: AtWriteResultStore | null = null;
let atprotoRepoReadiness: AtprotoRepositoryReadiness | null = null;
let identityWarmupService: IdentityWarmupService | null = null;
let atEventPublisher: RedpandaEventPublisher | null = null;
let canonicalPublisher: CanonicalIntentPublisher | undefined;
let atSequencerTail: PodSequencerTail | null = null;
let atAccountDeletionBlobSweeper: AccountDeletionBlobSweeper | null = null;
let atFirehoseSubscriptions: SequencerFirehoseSubscriptionManager | null = null;
let relayCrawlRequester: RelayCrawlRequester | null = null;
let startRelayCrawl: (() => void) | null = null;
let atExternalFirehoseRuntime: AtIngressRuntime | null = null;
/** Reads one ATProto post from its author's PDS (popular posts); set while the external intake runs. */
let atPostReader: Pick<AtThreadBackfill, "readPost" | "passedOn" | "open"> | null = null;
let protocolBridgeRuntime: ProtocolBridgeRuntime | null = null;
let oldPostsPublisher: OldPostsPublisher | null = null;
let mediaAssetSyncConsumer: MediaAssetSyncConsumer | null = null;
let searchIndexerRedis: Redis | null = null;
let mrfAdminRedisClient: Redis | null = null;
let mrfAdminStore: MRFAdminStore | null = null;
let domainReputationStore: RedisDomainReputationStore | null = null;
let federationBlockService: FederationBlockService | null = null;
let contentTermScreen: ContentTermScreen | null = null;
let listsInForce: ListsInForce | null = null;
let blobHolderSource: BlobHolderSource | null = null;
/** Reads an ActivityPub author's profile for what they allow (AuthorChoice); set once this server can fetch. */
let readAuthor: ApReader["fetch"] | null = null;
let federationTraffic: FederationTrafficMeter | null = null;
/** What authors allow AI to read, asked by everything that has a model read their posts. */
const authorChoice = new AuthorChoice({
  ap: { fetch: async (request) => await readAuthor?.(request) ?? { ok: false, status: 0, reason: "not ready" } },
  alsoKnownAs: async (author) => {
    // Not knowing yet who is one of ours is no answer.
    if (config.enableXrpcServer && !identityRepo) throw new Error("identities not ready");
    const own = await (author.startsWith("did:") ? identityRepo?.getByAtprotoDid(author) : identityRepo?.getByActivityPubActorUri(author));
    return [own?.activityPubActorUri, own?.atprotoDid].filter((id): id is string => typeof id === "string" && id.length > 0);
  },
  // Made on use, so that an address it refuses stops these reads and not this server.
  appView: async (path, params) => discoveryAppView(process.env, process.env["USER_AGENT"] || "Fedify-Sidecar/1.0 (ActivityPods)")(path, params),
});
// One screen per process, shared by inbound screening and our own users' outbound posts.
function startContentTermScreen(existing?: Redis): ContentTermScreen {
  let redis = existing;
  if (!redis) {
    redis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
    redis.on("error", (err: Error) => logger.error("Content term Redis error", { error: err.message }));
  }
  const screen = ContentTermScreen.fromEnv(redis, process.env, authorChoice);
  screen.start();
  return screen;
}
let spamEvaluator: SpamEvaluator | null = null;
let moderationBridgeRedisClient: Redis | null = null;
let moderationBridgeStore: ModerationBridgeStore | null = null;
/** Posts from other servers the moderators took down (inbound Create/Update/Announce of them are dropped). */
let moderationRemovedObjects: RemovedRemoteObjects | null = null;
let identityRepo: RedisIdentityBindingRepository | null = null;
/** Bluesky chat (chat.bsky.*), once the XRPC services are built; also reached by the Pod provider for its apps. */
let atChatProxy: AtChatProxy | null = null;
let atAppViewProxy: AtChatProxy | null = null;
/** Starter packs in their ATProto form; built with the ATProto repository services. */
let starterPackAtSync: StarterPackAtSync | null = null;
let moderationListAtSync: ModerationListAtSync | null = null;
// Other people's starter packs, read from their origin: each part is set where its services are built.
let remotePackCache: RemoteStarterPackReaderCache | null = null;
let unaddressedPacks: UnaddressedPacks | null = null;
let packLinks: PackLinks | null = null;
let referenceListOptOut: ReferenceListOptOut | null = null;
/** The DID a handle belongs to; set once the ATProto side is up. */
let packHandleResolver: ((handle: string) => Promise<string | null>) | null = null;
let remotePackApFetch: RemoteStarterPackReaderDeps["apFetch"] | null = null;
/** Whose bridged copies accounts are; set once the ATProto side is up. */
let originalAccounts: OriginalAccounts | null = null;
let remotePackAt: Pick<HttpAtSyncRebuilder, "fetchProvenRecord" | "listOriginRecords"> | null = null;
/** Set once the ATProto side is up; the feed's media linker reads them per request. */
const feedAtMediaResolvers: {
  localBlobUrl?: (did: string, cid: string) => Promise<string | null>;
  pdsEndpoint?: (did: string) => Promise<string | null>;
  /** The same, but throws when it can't be told now; null means that they have none. */
  pdsEndpointNow?: (did: string) => Promise<string | null>;
} = {};
let fedifyAdapter: FedifyFederationAdapter | null = null;
let activityPubReportForwardingService: ActivityPubReportForwardingService | null = null;
let canonicalActivityPubReportForwarder: CanonicalActivityPubReportForwarder | null = null;
let atprotoReportForwardingService: AtprotoReportForwardingService | null = null;
let canonicalAtprotoReportForwarder: CanonicalAtprotoReportForwarder | null = null;
let apRelaySubscriptionService: ApRelaySubscriptionService | null = null;
/** Every hashtag someone follows; drives the fedi.buzz tag relays and ATProto tag matching. */
let followedTags: FollowedTags | null = null;
let loopsCreators: LoopsCreators | null = null;
/** The tag relays followed now; the inbound worker hydrates their Announces. */
const dynamicRelayActorUris = new Set<string>();
let conversationRecheck: ConversationRecheck | null = null;
let atJetstreamService: AtJetstreamService | null = null;
// Stops Jetstream and verified Sync intake synchronously when the fleet-mode
// authority is lost, before graceful shutdown awaits unrelated teardown.
const externalAtIngestionFence = new ExternalAtIngestionFence({
  error: (message, meta) => logger.error(meta ?? {}, message),
});
let streamSubscriptionService: DurableStreamSubscriptionService | null = null;
let feedStreamKafkaConsumer: FeedStreamKafkaConsumer | null = null;
let publicStreams: PublicStreamsHandle | null = null;
let unifiedFeedBridge: UnifiedFeedBridge | null = null;
let atIngressToMemory: AtIngressToMemory | null = null;
let ownAtPostsToMemory: AtIngressToMemory | null = null;
/** Stories from other apps and servers go to the Pod (STORIES_FROM_ELSEWHERE=false turns it off). */
let stories: StoriesToPod | null = null;
let storyConsumers: AtIngressToMemory[] = [];
let samePostsToMemory: SamePostsToMemory | null = null;
/** Tells the operator when a reader of Redpanda stops (REDPANDA_READER_ALERTS=false turns it off). */
let streamReaderWatch: StreamReaderWatch | null = null;
let fep3ab2Runtime: Fep3ab2Runtime | null = null;
let entrywayPostgres: Awaited<ReturnType<typeof openEntrywayPostgres>> | null = null;
let entrywayRecoveryWorker: EntrywayRecoveryWorker | null = null;
const shutdownState = new ShutdownState();
const startupState: StartupState = {
  mode: config.startupMode,
  phase: "starting",
  startedAtMs: Date.now(),
  readyAtMs: null,
  currentStep: null,
  completedSteps: [],
  failedStep: null,
  error: null,
};

function completeStartupTask(taskName: string): void {
  if (!startupState.completedSteps.includes(taskName)) {
    startupState.completedSteps.push(taskName);
  }
  startupState.currentStep = null;
}

function snapshotStartupState() {
  const now = Date.now();

  return {
    mode: startupState.mode,
    phase: startupState.phase,
    currentStep: startupState.currentStep,
    completedSteps: [...startupState.completedSteps],
    failedStep: startupState.failedStep,
    error: startupState.error,
    durationMs: (startupState.readyAtMs ?? now) - startupState.startedAtMs,
    startedAt: new Date(startupState.startedAtMs).toISOString(),
    readyAt: startupState.readyAtMs ? new Date(startupState.readyAtMs).toISOString() : null,
  };
}

function snapshotLocalHandlerProgress() {
  return {
    inbound: inboundWorker?.getHandlerProgress() ?? null,
    outbound: outboundWorker?.getHandlerProgress() ?? null,
    outboxIntent: outboxIntentWorker?.getHandlerProgress() ?? null,
    originReconciliation: originReconciliationWorker?.getHandlerProgress() ?? null,
  };
}

function launchFederationWorker(name: string, lane: QueueConsumerLane, run: () => Promise<void>): void {
  // A worker's start promise represents its entire consumption loop, not
  // readiness. Do not await it as a startup task or silently swallow exit.
  void superviseCriticalWorker({
    run: async () => {
      queue?.markConsumerLaunching(lane);
      try { await run(); } finally { queue?.markConsumerStopped(lane); }
    },
    shuttingDown: () => shutdownState.active,
    onUnexpectedExit: async kind => {
      // Avoid arbitrary exception payloads in this new lifecycle diagnostic.
      logger.error({ worker: name, kind }, "Critical federation worker terminated unexpectedly");
      await shutdown("critical-worker-exited");
    },
  });
  logger.info({ worker: name }, "Federation worker launch requested");
}

async function runStartupTasks(tasks: StartupTask[]): Promise<void> {
  for (const task of tasks) {
    if (shutdownState.active) return;
    startupState.currentStep = task.name;
    logger.info("Startup task started", {
      task: task.name,
      mode: startupState.mode,
    });

    try {
      await task.start();
      completeStartupTask(task.name);
      logger.info("Startup task completed", { task: task.name });
    } catch (error: any) {
      startupState.phase = "failed";
      startupState.failedStep = task.name;
      startupState.error = error?.message || String(error);
      throw error;
    }
  }
}

function markStartupReady(): void {
  if (shutdownState.active) return;
  startupState.phase = "ready";
  startupState.readyAtMs = Date.now();
  startupState.currentStep = null;
  startupState.failedStep = null;
  startupState.error = null;
}

/**
 * Populate Prometheus capability health gauges from the live capabilities
 * document.  Called once after all startup tasks complete.
 *   1  = enabled
 *   0  = disabled
 *  -1  = degraded (reserved for future runtime checks)
 */
function populateCapabilityHealthGauges(doc: import("./capabilities/types.js").ProviderCapabilitiesDocument): void {
  for (const cap of doc.capabilities) {
    const value = cap.status === "enabled" ? 1 : 0;
    promMetrics.capabilityHealthGauge.set({ capability: cap.id }, value);
  }
}

// ============================================================================
// Main Application
// ============================================================================

/**
 * A full Redis work stream refuses new work instead of trimming pending work.
 * Tell the sender to retry later (remote servers and the ActivityPods handoff
 * queue both retry 503 with backoff). Returns false for any other error.
 */
/** Upper bound for the key fetch made while a remote sender waits for our answer. */
const INGRESS_KEY_FETCH_TIMEOUT_MS = 5_000;

function sendQueueCapacityResponse(reply: FastifyReply, error: unknown): boolean {
  if (!isRedisStreamCapacityError(error)) return false;
  logger.warn("Rejected work: Redis stream at capacity", {
    error: error instanceof Error ? error.message : String(error),
  });
  reply
    .header("Retry-After", String(REDIS_STREAM_RETRY_AFTER_SECONDS))
    .status(503)
    .send({ error: "Service unavailable", code: "QUEUE_AT_CAPACITY" });
  return true;
}

/** The host an address or a bare host name stands for. */
function hostIn(value: string | undefined): string | null {
  try {
    return value ? new URL(value.includes("://") ? value : `https://${value}`).host.toLowerCase() : null;
  } catch {
    return null;
  }
}

async function main() {
  // Validate before opening Redis/Kafka sockets or reporting provider readiness.
  assertNoRetiredInternalTokens(process.env);
  const externalAtIngestionSource = selectExternalAtIngestionSource({
    enableVerifiedFirehose: config.enableAtExternalFirehose,
    enableJetstream: config.enableAtJetstream,
  });
  if (externalAtIngestionSource !== "disabled" && !config.enableXrpcServer) {
    throw new Error("External AT ingress requires the AT runtime; ENABLE_XRPC_SERVER cannot be false");
  }
  if (externalAtIngestionSource === "verified") {
    const configuredSources = parseAtExternalFirehoseSources(
      process.env["AT_EXTERNAL_FIREHOSE_SOURCES"],
    );
    if (configuredSources.length === 0) {
      throw new Error("Verified AT external firehose requires at least one configured source");
    }
  }
  logger.info("Starting Fedify Sidecar for ActivityPods", {
    version: config.version,
    nodeEnv: config.nodeEnv,
    startupMode: config.startupMode,
    externalAtIngestionSource,
  });

  const activityPubOutboundDeliveryPolicy = {
    defaultNoteLinkPreviewMode: config.protocolBridgeApNoteLinkPreviewMode,
    richNoteLinkPreviewDomains: config.protocolBridgeApNoteLinkPreviewRichDomains,
    disabledNoteLinkPreviewDomains: config.protocolBridgeApNoteLinkPreviewDisabledDomains,
  } as const;
  const providerProfile = resolveProviderProfile(
    config.providerProfile,
    config.enableXrpcServer,
  );
  const enablePublicFeedStreams = /^(true|1|on|yes)$/i.test(process.env["ENABLE_PUBLIC_FEED_STREAMS"] ?? "");
  const providerCapabilitiesDocument = buildProviderCapabilities({
    providerId: config.domain,
    providerDisplayName: config.providerDisplayName,
    providerRegion: config.providerRegion,
    profile: providerProfile,
    plan: config.providerPlan,
    enableInboundWorker: config.enableInboundWorker,
    enableOutboundWorker: config.enableOutboundWorker,
    enableOpenSearchIndexer: config.enableOpenSearchIndexer,
    enableXrpcServer: config.enableXrpcServer,
    enableMediaPipeline: config.enableMediaAssetSync,
    enableMrf: config.enableMrfAdminApi,
    atprotoEnabled: config.enableXrpcServer,
    firehoseRetentionDays: Number.parseInt(process.env["FIREHOSE_RETENTION_DAYS"] || "30", 10),
    includeAtDisabledEntries: true,
    enableAccountProvisioning: config.enableAccountProvisioning,
    accountProvisioningMaxAccountsPerAppPerDay:
      Number.isFinite(config.accountProvisioningMaxAccountsPerAppPerDay) &&
      config.accountProvisioningMaxAccountsPerAppPerDay > 0
        ? config.accountProvisioningMaxAccountsPerAppPerDay
        : undefined,
    enableCanonicalEventLog: config.enableCanonicalEventLog,
    enableUnifiedFeed: enablePublicFeedStreams,
  });
  const providerCapabilitiesResponse = renderCapabilitiesResponse(providerCapabilitiesDocument);
  const capabilityGate = (capabilityId: string) =>
    evaluateCapabilityGate(providerCapabilitiesDocument, capabilityId);
  const providerValidation = validateProviderCapabilitiesConfig(providerCapabilitiesDocument, {
    profile: providerProfile,
    // Redis and Redpanda have safe localhost defaults; treat as present unless
    // the operator has explicitly disabled them.
    hasRedisUrl: true,
    hasRedpandaBrokers: true,
    // Signing endpoint / ActivityPods URL have no safe default in production.
    hasSigningEndpoint: !!(process.env["ACTIVITYPODS_URL"]) || config.atLocalFixture,
    hasSigningToken: !!(process.env["ACTIVITYPODS_TOKEN"]) || config.atLocalFixture,
    // OpenSearch also has a localhost default but treat missing URL as advisory.
    hasOpenSearchUrl: true,
    hasActivityPodsUrl: !!(process.env["ACTIVITYPODS_URL"]) || config.atLocalFixture,
    hasActivityPodsToken: !!(process.env["ACTIVITYPODS_TOKEN"]) || config.atLocalFixture,
    enableMrf: config.enableMrfAdminApi,
  });

  for (const issue of providerValidation.issues) {
    const logMessage = "Provider capability validation issue";
    if (issue.severity === "fatal") {
      logger.error({
        ruleId: issue.ruleId,
        code: issue.code,
        message: issue.message,
        details: issue.details,
      }, logMessage);
    } else {
      logger.warn({
        ruleId: issue.ruleId,
        code: issue.code,
        message: issue.message,
        details: issue.details,
      }, logMessage);
    }
  }

  if (!providerValidation.ok) {
    throw new Error("Provider capability validation failed");
  }

  const redpandaProducerRequired =
    config.enableOutboxIntentWorker
    || config.enableOutboundWorker
    || config.enableInboundWorker;
  const kafkaBackplaneRequired =
    redpandaProducerRequired
    || config.enableOpenSearchIndexer
    || config.enableXrpcServer
    || config.enableProtocolBridgeApToAt
    || config.enableProtocolBridgeAtToAp
    || config.enableAtJetstream
    || config.enableAtExternalFirehose
    || config.enableCanonicalEventLog
    || config.enableCanonicalNotifications
    || config.enableMediaAssetSync;
  const startupTasks: StartupTask[] = [];

  const enforceTopicGovernance = process.env["REDPANDA_ENFORCE_TOPIC_GOVERNANCE"] !== "false";
  requireVerifiedExternalTopicGovernance({
    verifiedExternalFirehose: config.enableAtExternalFirehose,
    environment: config.nodeEnv,
    governanceEnabled: enforceTopicGovernance,
  });

  if (config.enableXrpcServer && !config.atLocalFixture) {
    if (!process.env["ACTIVITYPODS_URL"]) {
      throw new Error("ENABLE_XRPC_SERVER requires ACTIVITYPODS_URL when AT_LOCAL_FIXTURE is false");
    }
    if (!process.env["ACTIVITYPODS_TOKEN"]) {
      throw new Error("ENABLE_XRPC_SERVER requires ACTIVITYPODS_TOKEN when AT_LOCAL_FIXTURE is false");
    }
  }

  // Fail closed before any listener starts: a public default secret would let
  // anyone mint session tokens for any account.
  const atSessionSecret = config.enableXrpcServer
    ? resolveAtSessionSecret({
        secret: config.atSessionSecret,
        nodeEnv: config.nodeEnv,
        localFixture: config.atLocalFixture,
      })
    : "";

  if (config.enableEntryway) {
    if (!config.enableAccountProvisioning) {
      throw new Error("ENABLE_ENTRYWAY requires ENABLE_ACCOUNT_PROVISIONING=true");
    }
    if (!config.entrywayToken) {
      throw new Error("ENABLE_ENTRYWAY requires ENTRYWAY_TOKEN");
    }
    if (config.entrywayFingerprintSecret.length < 32) {
      throw new Error("ENABLE_ENTRYWAY requires ENTRYWAY_FINGERPRINT_SECRET with at least 32 characters");
    }
  }

  // Fixture mode banner — unmistakable, fires before any service connections
  if (config.atLocalFixture) {
    let fixtureAccountIds: string[] = [];
    try {
      const raw = process.env['AT_LOCAL_FIXTURE_CREDS'];
      const creds = raw
        ? (JSON.parse(raw) as Record<string, unknown>)
        : { 'http://localhost:3000/atproto365133': '(default)' };
      fixtureAccountIds = Object.keys(creds);
    } catch {
      fixtureAccountIds = ['(parse error — using defaults)'];
    }
    const accountList = fixtureAccountIds.map((id) => `    • ${id}`).join('\n');
    process.stderr.write(
      `\n${'='.repeat(72)}\n` +
      `  WARNING: AT_LOCAL_FIXTURE=true — LOCAL FIXTURE MODE ENABLED\n` +
      `  LocalAtPasswordVerifier + LocalAtSigningService are ACTIVE.\n` +
      `  ActivityPods auth and signing endpoints are BYPASSED.\n` +
      `  NEVER deploy with this flag set.\n` +
      `  Fixture accounts (${fixtureAccountIds.length}):\n` +
      accountList + '\n' +
      `${'='.repeat(72)}\n\n`,
    );
  }

  // From the start: the connections made while starting up last for days.
  if (process.env["FEDERATION_TRAFFIC_USAGE"] !== "false") {
    const trafficRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
    trafficRedis.on("error", (err: Error) => logger.error("Federation traffic Redis error", { error: err.message }));
    federationTraffic = new FederationTrafficMeter({
      redis: trafficRedis,
      podUrls: [process.env["ACTIVITYPODS_PUBLIC_URL"], process.env["ACTIVITYPODS_URL"]],
    });
    federationTraffic.start();
  }

  // Register shutdown handlers
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("uncaughtException", (error) => {
    logger.error("Uncaught exception", { error: error.message, stack: error.stack });
    shutdown("uncaughtException");
  });
  process.on("unhandledRejection", (reason) => {
    logger.error("Unhandled rejection", { reason });
    shutdown("unhandledRejection");
  });

  try {
    if (kafkaBackplaneRequired && enforceTopicGovernance) {
      const topicGovernanceOptions = resolveTopicGovernanceOptionsFromEnv();
      startupTasks.push({
        name: "verify Redpanda topic governance",
        start: async () => {
          await verifyRedpandaTopics(topicGovernanceOptions);
          logger.info("Redpanda topic governance verification passed", {
            profile: topicGovernanceOptions.profile,
            brokers: topicGovernanceOptions.brokers,
          });
        },
      });
    }

    // Initialize Redis Streams queue
    const queueConfig = createQueueConfig();
    queue = new RedisStreamsQueue({
      ...queueConfig,
      consumerLanes: {
        inbound: config.enableInboundWorker,
        outbound: config.enableOutboundWorker,
        outboxIntent: config.enableOutboxIntentWorker,
        originReconciliation: config.enableOriginReconciliation,
      },
    });
    await queue.connect();
    logger.info("Redis Streams queue connected");

    // Server block lists (IFTAS DNI and AUD suspended, CARIAD 66% limited by default), in memory at every edge.
    // FEDERATION_BLOCKLISTS=report never enforces; =off turns them off.
    {
      const blocklistConfig = resolveFederationBlocklistConfig(process.env);
      {
        const hosts = federationBlockHosts(process.env, config.apRelayActorUrls);
        federationBlockService = new FederationBlockService({
          redis: new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379"),
          config: blocklistConfig,
          ownHosts: hosts.ownHosts,
          relayFeedHosts: hosts.relayFeedHosts,
          outboundStreamKey: queueConfig.outboundStreamKey ?? "ap:queue:outbound:v1",
          outboundDlqStreamKey: queueConfig.outboundDlqStreamKey ?? "ap:queue:dlq:outbound:v1",
        });
        await federationBlockService.start().catch((error: unknown) => {
          logger.error("Federation block lists did not start", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }

    // Initialize Signing client
    const signingClient = createSigningClient();
    logger.info("Signing client initialized");

    // Outbound requests are signed RFC 9421 first, falling back once to
    // draft-cavage per remote host (OUTBOUND_RFC9421_SIGNATURES=false: cavage
    // only). What each host takes is kept in-process and in Redis, so restarts
    // and other sidecar processes don't knock twice again.
    const outboundRfc9421 = isOutboundRfc9421Enabled();
    if (outboundRfc9421) {
      const signatureFormatRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      signatureFormatRedis.on("error", (err: Error) =>
        logger.error("Signature format memory Redis error", { error: err.message }),
      );
      setDefaultSignatureFormatMemory(new SignatureFormatMemory({ redis: signatureFormatRedis }));
    }
    logger.info("Outbound HTTP signatures", {
      rfc9421: outboundRfc9421 ? "hosts known to verify it" : "off",
      rfc9421FirstOnUnknownHosts: outboundRfc9421 && isRfc9421FirstOnUnknownHosts(),
    });

    // Inbound signature verification signs its key/actor-document GETs with
    // the same Pod signing API, so senders in authorized-fetch/secure mode
    // (Mastodon secure mode, GoToSocial, Bonfire) answer them. The local
    // recipient signs when the inbox names one; otherwise the instance actor.
    const inboundKeyFetchInstanceActorUri =
      config.apRelayLocalActorUri || `https://${config.domain}/users/relay`;
    const signInboundKeyFetch = async (actorUri: string, url: string) => {
      const result = await signingClient.signOne({ actorUri, method: "GET", targetUrl: url });
      return result.ok ? { date: result.signedHeaders.date, signature: result.signedHeaders.signature } : null;
    };

    // Signed, policy-screened remote reads. One factory so ActivityPods'
    // remote-fetch route and relay Announce hydration share the egress policy,
    // blocks, subject rules and short read cache, each with its own per-domain
    // rate budget (relay volume must never use up the pod's read budget).
    let remoteFetchCacheRedis: Redis | null = null;
    // What people here do, in any app: likes and boosts for popular posts and the counts on our own posts, and links.
    // DISCOVERY_REACTED_POSTS=false turns it off.
    let reactedPosts: ReactedPosts | null = null;
    let ownPosts: OwnPosts | null = null;
    let ownLinks: OwnLinks | null = null;
    let countsRefresh: CountsRefresh | null = null;
    let broughtThreads: BroughtThreads | null = null;
    if (!/^(false|off|0|no)$/i.test(process.env["DISCOVERY_REACTED_POSTS"] ?? "")) {
      remoteFetchCacheRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      remoteFetchCacheRedis.on("error", (err: Error) =>
        logger.error("Remote fetch cache Redis error", { error: err.message }),
      );
      reactedPosts = new ReactedPosts(remoteFetchCacheRedis as any, { logger });
      ownLinks = new OwnLinks(remoteFetchCacheRedis as any, { logger });
    }
    // The hosts of our Pods, which need not be this server's: as set, and as seen on what our accounts commit.
    const ownHosts = new Set([config.domain, process.env["ACTIVITYPODS_PUBLIC_URL"], process.env["ACTIVITYPODS_URL"]].flatMap((value) => hostIn(value) ?? []));
    const isOurs = (uri: string) => ownHosts.has(hostIn(uri) ?? "");
    const observeReceived = (activity: Record<string, unknown>, actorUri: string, here = false) => {
      void reactedPosts?.observe(activity, actorUri, { here });
      void ownPosts?.observe(activity);
    };
    const observeCommitted = (activity: Record<string, unknown>, actorUri: string) => {
      const host = hostIn(actorUri);
      if (host) ownHosts.add(host);
      observeReceived(activity, actorUri, true);
      void ownLinks?.observe(activity, actorUri);
    };
    const createSidecarRemoteFetchService = (opts: {
      rateLimitPrefix: string;
      perDomainPerMinute: number;
      maxBytes: number;
      timeoutMs: number;
      /** Off only for a caller that screens every post itself (see RemoteFetchDeps.screenAuthors). */
      screenAuthors?: boolean;
    }): RemoteFetchService => {
      const remoteFetchQueue = queue!;
      if (!remoteFetchCacheRedis) {
        remoteFetchCacheRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
        remoteFetchCacheRedis.on("error", (err: Error) =>
          logger.error("Remote fetch cache Redis error", { error: err.message }),
        );
      }
      const cacheRedis = remoteFetchCacheRedis;
      return new RemoteFetchService({
        sign: async (actorUri, url, format) => {
          const result = await signingClient.signOne({
            actorUri,
            method: "GET",
            targetUrl: url,
            ...(format === "rfc9421" ? { signatureFormat: "rfc9421" as const } : {}),
          });
          if (!result.ok) return null;
          return {
            date: result.signedHeaders.date,
            signature: result.signedHeaders.signature,
            ...(result.signedHeaders.signatureInput ? { signatureInput: result.signedHeaders.signatureInput } : {}),
          };
        },
        signatureFormats: { memory: defaultSignatureFormatMemory(), enabled: outboundRfc9421 },
        isDomainBlocked: (domain) => remoteFetchQueue.isDomainBlocked(domain),
        checkDomainRateLimit: (domain) =>
          remoteFetchQueue.checkDomainRateLimit(`${opts.rateLimitPrefix}:${domain}`, opts.perDomainPerMinute, 60),
        subjectPolicy: async ({ url, actorUri, originHost }) => {
          const decision = await evaluateActivityPubSubjectPolicy(mrfAdminStore, {
            activityId: url,
            actorUri,
            actorWebId: actorUri,
            originHost,
          });
          return decision?.appliedAction ?? "accept";
        },
        cache: {
          get: (key) => cacheRedis.get(key),
          set: async (key, value, ttlSeconds) => {
            await cacheRedis.set(key, value, "EX", ttlSeconds);
          },
        },
        instanceActorUri: config.apRelayLocalActorUri || `https://${config.domain}/users/relay`,
        userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)",
        maxBytes: opts.maxBytes,
        timeoutMs: opts.timeoutMs,
        ...(opts.screenAuthors === false ? { screenAuthors: false } : {}),
        refusesPost: (post) => (contentTermScreen ??= startContentTermScreen()).refusesRead(post),
      });
    };
    let authorReads: RemoteFetchService | null = null;
    readAuthor = (request) => (authorReads ??= createSidecarRemoteFetchService({
      rateLimitPrefix: "author-choice", perDomainPerMinute: 30, maxBytes: 512 * 1024, timeoutMs: 5000,
    })).fetch(request);

    if (!/^(false|off|0|no)$/iu.test(process.env["STORIES_FROM_ELSEWHERE"]?.trim() ?? "")) {
      const storyQueue = queue!;
      const refusedBySubject = async (story: { uri: string; author: string }) => {
        const decision = await evaluateActivityPubSubjectPolicy(mrfAdminStore, {
          activityId: story.uri,
          actorUri: story.author,
          actorWebId: story.author,
          ...(story.author.startsWith("https://") ? { originHost: new URL(story.author).hostname } : {}),
        });
        return decision?.appliedAction === "reject" || decision?.appliedAction === "filter";
      };
      stories = new StoriesToPod({
        podUrl: process.env["ACTIVITYPODS_URL"] || "http://localhost:3000",
        podToken: process.env["ACTIVITYPODS_TOKEN"] || "",
        resolvePdsEndpoint: async (did) => (await feedAtMediaResolvers.pdsEndpointNow?.(did)) ?? null,
        listOriginRecords: async (did, collection, options) =>
          (await remotePackAt?.listOriginRecords(did, collection, options)) ?? { status: "failed", reason: "ATProto is off here" },
        fetchOrigin: storyOriginFetch(process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)"),
        isDomainBlocked: (host) => storyQueue.isDomainBlocked(host),
        checkDomainRateLimit: (host) => storyQueue.checkDomainRateLimit(`stories:${host}`, 60, 60),
        isRefused: async (story) => {
          if (await refusedBySubject(story)) return true;
          const screen = (contentTermScreen ??= startContentTermScreen());
          const words = `${story.alt}\n${story.text}`;
          const tags = story.text.match(/#[\p{L}\p{N}_]+/gu)?.map((tag) => tag.slice(1)) ?? [];
          const decision = story.author.startsWith("did:")
            ? await screen.screenAtproto({ labels: { values: story.warning ? [{ val: story.warning }] : [] } }, words, tags, story.uri)
            : await screen.screenActivityPub({ type: "Create", object: {
                type: "Note", content: words, mediaType: "text/plain", tag: tags.map((name) => ({ type: "Hashtag", name: `#${name}` })),
              } }, story.uri);
          return decision?.appliedAction === "reject";
        },
        onStory: (network, outcome) => promMetrics.storiesFromElsewhere.inc({ network, outcome }),
        logger: { warn: (message, meta) => logger.warn(meta || {}, message) },
      });
    }

    // FEP-8fcf Followers Sync Service (optional, feature-flagged)
    const followersSyncService: FollowersSyncService | undefined = config.enableFollowersSync
      ? new FollowersSyncService({
          domain: config.domain,
          activityPodsUrl: process.env["ACTIVITYPODS_URL"] ?? "http://localhost:3000",
          activityPodsToken: process.env["ACTIVITYPODS_TOKEN"] ?? "",
          requestTimeoutMs: Number.parseInt(process.env["REQUEST_TIMEOUT_MS"] || "30000", 10),
          userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)",
          digestCacheTtlSeconds: Number.parseInt(
            process.env["FOLLOWERS_SYNC_DIGEST_TTL_SECONDS"] || "300", 10,
          ),
          onStaleRemoteEntry: async (localActorUri, remoteActorUri) => {
            // FEP-8fcf §3.3 case 2: remote collection claims a local actor follows
            // the sender, but ActivityPods has no record of it.  Log structured
            // context for operator visibility.  Sending an Undo Follow outbound
            // is deferred pending per-user signing infrastructure.
            logger.warn("[fep8fcf] stale remote follower entry detected — manual review recommended", {
              domain: config.domain,
              localActorUri,
              remoteActorUri,
            });
          },
        })
      : undefined;
    if (followersSyncService) {
      logger.info("FEP-8fcf followers sync service enabled");
    }

    // Conversation backfill — on by default; AP_CONVERSATION_BACKFILL=false is
    // the escape hatch. A public post that arrives brings in the rest of its
    // thread, each post read from its own server (own per-domain budget).
    let conversationBackfillService: ConversationBackfillService | undefined;
    // A later look at first posts taken in only for a followed hashtag, on both protocols.
    if (!conversationRecheck && process.env["CONVERSATION_RECHECK"] !== "false") {
      const recheckRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      recheckRedis.on("error", (err: Error) => logger.error("Conversation recheck Redis error", { error: err.message }));
      const recheckInt = (name: string, fallback: number) => {
        const value = Number.parseInt(process.env[name] ?? "", 10);
        return Number.isFinite(value) && value > 0 ? value : fallback;
      };
      conversationRecheck = new ConversationRecheck(recheckRedis as any, {
        delaySeconds: recheckInt("CONVERSATION_RECHECK_DELAY_SECONDS", 3600),
        maxPerMinute: recheckInt("CONVERSATION_RECHECK_MAX_PER_MINUTE", 30),
        maxBacklog: recheckInt("CONVERSATION_RECHECK_MAX_BACKLOG", 5000),
        logger: { warn: (message, meta) => logger.warn(meta || {}, message) },
      });
      conversationRecheck.start();
    }
    if (process.env["AP_CONVERSATION_BACKFILL"] !== "false") {
      const backfillInt = (name: string, fallback: number): number => {
        const value = Number.parseInt(process.env[name] ?? "", 10);
        return Number.isFinite(value) && value > 0 ? value : fallback;
      };
      const backfillRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      backfillRedis.on("error", (err: Error) =>
        logger.error("Conversation backfill Redis error", { error: err.message }),
      );
      const backfillFetchService = createSidecarRemoteFetchService({
        rateLimitPrefix: "conversation-backfill",
        perDomainPerMinute: backfillInt("AP_CONVERSATION_BACKFILL_PER_DOMAIN_PER_MINUTE", 60),
        maxBytes: Math.max(1024, backfillInt("AP_CONVERSATION_BACKFILL_MAX_BYTES", 512 * 1024)),
        timeoutMs: Math.max(1000, backfillInt("AP_CONVERSATION_BACKFILL_TIMEOUT_MS", 10_000)),
        // Each post is screened by the backfill itself before it is published;
        // a blocked account's post is still read so the replies under it come in.
        screenAuthors: false,
      });
      const localDomain = config.domain.toLowerCase();
      conversationBackfillService = new ConversationBackfillService({
        fetch: (request) => backfillFetchService.fetch(request),
        claims: new RedisConversationBackfillClaims(backfillRedis),
        isLocalUrl: (url) => {
          // Our Pods need not be on this server's domain.
          if (isOurs(url)) return true;
          try {
            const host = new URL(url).hostname.toLowerCase();
            return host === localDomain || host.endsWith(`.${localDomain}`);
          } catch {
            return false;
          }
        },
        limits: {
          maxAncestors: backfillInt("AP_CONVERSATION_BACKFILL_MAX_ANCESTORS", 40),
          maxItems: backfillInt("AP_CONVERSATION_BACKFILL_MAX_POSTS", 500),
          maxRequests: backfillInt("AP_CONVERSATION_BACKFILL_MAX_REQUESTS", 1_000),
          maxPagesPerCollection: backfillInt("AP_CONVERSATION_BACKFILL_MAX_PAGES", 50),
          maxDepth: backfillInt("AP_CONVERSATION_BACKFILL_MAX_DEPTH", 10),
          threadCooldownSeconds: backfillInt("AP_CONVERSATION_BACKFILL_THREAD_COOLDOWN_SECONDS", 900),
          objectCooldownSeconds: backfillInt("AP_CONVERSATION_BACKFILL_POST_COOLDOWN_SECONDS", 6 * 3600),
          maxConcurrentPasses: backfillInt("AP_CONVERSATION_BACKFILL_MAX_PASSES", 4),
          fetchConcurrency: backfillInt("AP_CONVERSATION_BACKFILL_FETCH_CONCURRENCY", 4),
        },
        onEvent: (event) => {
          if (event.kind === "post") promMetrics.apConversationBackfillPosts.inc({ outcome: event.outcome, route: event.route });
          else if (event.kind === "pass") promMetrics.apConversationBackfillPasses.inc({ outcome: event.outcome });
          else promMetrics.apConversationBackfillRoutes.inc({ route: event.route });
        },
      });
      logger.info("Conversation backfill enabled");
    } else {
      logger.warn("Conversation backfill disabled (AP_CONVERSATION_BACKFILL=false): threads only hold the posts delivered to us");
    }
    // Origin reconciliation's Update/Delete is confirmed by reading the post
    // from its origin again (it carries no signature); own per-domain budget.
    const originConfirmFetchService = createSidecarRemoteFetchService({
      rateLimitPrefix: "origin-confirm",
      perDomainPerMinute: 30,
      maxBytes: 512 * 1024,
      timeoutMs: 10_000,
    });
    const originReconciliationService: OriginReconciliationService | undefined =
      config.enableOriginReconciliation
        ? new OriginReconciliationService({
            queue,
            domain: config.domain,
            initialDelayMs: Number.parseInt(
              process.env["ORIGIN_RECONCILIATION_INITIAL_DELAY_MS"] || "30000",
              10,
            ),
            activationWindowMs: Number.parseInt(
              process.env["ORIGIN_RECONCILIATION_WINDOW_MS"] || `${30 * 60 * 1000}`,
              10,
            ),
            maxAttempts: Number.parseInt(
              process.env["ORIGIN_RECONCILIATION_MAX_ATTEMPTS"] || "5",
              10,
            ),
          })
        : undefined;
    if (originReconciliationService) {
      logger.info("Origin reconciliation service enabled");
    }

    // Provider actor URI — built whenever the provider actor is enabled,
    // independent of whether outbound AP report forwarding is also enabled.
    // The provider actor serves an inbox, outbox, and actor document regardless
    // of the forwarding pipeline being active.
    const providerActorUri = config.enableProviderActor
      ? buildModerationActorUri(config.domain, PROVIDER_ACTOR_IDENTIFIER)
      : null;

    // Alias used by downstream blocks that reference moderationActorUri
    // (logger, onModerationReportFailed callback).  Always equals providerActorUri.
    const moderationActorUri = providerActorUri;
    const moderationReportCaseStore =
      (config.enableActivityPubReportForwarder || config.enableAtprotoReportForwarder)
      && process.env["ACTIVITYPODS_URL"]
      && process.env["ACTIVITYPODS_TOKEN"]
        ? new ActivityPodsModerationCaseStore({
            baseUrl: process.env["ACTIVITYPODS_URL"],
            bearerToken: process.env["ACTIVITYPODS_TOKEN"],
            timeoutMs: 5_000,
            retries: 3,
            retryBaseMs: 100,
            retryMaxMs: 2_000,
          })
        : null;

    if (
      config.enableActivityPubReportForwarder
      && moderationReportCaseStore
      && config.enableOutboxIntentWorker
      && config.enableCanonicalEventLog
      && config.enableFedifyRuntimeIntegration
    ) {
      activityPubReportForwardingService = new ActivityPubReportForwardingService(
        queue,
        moderationReportCaseStore,
        {
          domain: config.domain,
          moderationActorIdentifier: PROVIDER_ACTOR_IDENTIFIER,
          userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/1.0 (ActivityPods)",
          fetchTimeoutMs: Number.parseInt(
            process.env["ACTIVITYPUB_REPORT_FETCH_TIMEOUT_MS"] || "10000",
            10,
          ),
          fetchRetries: Number.parseInt(
            process.env["ACTIVITYPUB_REPORT_FETCH_RETRIES"] || "2",
            10,
          ),
          fetchRetryBaseMs: Number.parseInt(
            process.env["ACTIVITYPUB_REPORT_FETCH_RETRY_BASE_MS"] || "250",
            10,
          ),
          fetchRetryMaxMs: Number.parseInt(
            process.env["ACTIVITYPUB_REPORT_FETCH_RETRY_MAX_MS"] || "2500",
            10,
          ),
          signFetch: async (url) => {
            const result = await signingClient.signOne({
              actorUri: config.apRelayLocalActorUri || `https://${config.domain}/users/relay`,
              method: "GET",
              targetUrl: url,
            });
            return result.ok
              ? { date: result.signedHeaders.date, signature: result.signedHeaders.signature }
              : null;
          },
        },
        {
          info: (message, meta) => logger.info(meta || {}, message),
          warn: (message, meta) => logger.warn(meta || {}, message),
          error: (message, meta) => logger.error(meta || {}, message),
        },
      );
      logger.info("ActivityPub report forwarding service initialized", {
        moderationActorUri,
      });
    } else if (config.enableActivityPubReportForwarder) {
      logger.warn("ActivityPub report forwarding requested but prerequisites were not met", {
        hasActivityPodsUrl: Boolean(process.env["ACTIVITYPODS_URL"]),
        hasActivityPodsToken: Boolean(process.env["ACTIVITYPODS_TOKEN"]),
        enableOutboxIntentWorker: config.enableOutboxIntentWorker,
        enableCanonicalEventLog: config.enableCanonicalEventLog,
        enableFedifyRuntimeIntegration: config.enableFedifyRuntimeIntegration,
      });
    }

    if (
      config.enableAtprotoReportForwarder
      && moderationReportCaseStore
      && config.enableCanonicalEventLog
    ) {
      atprotoReportForwardingService = new AtprotoReportForwardingService(
        moderationReportCaseStore,
        {
          requestTimeoutMs: Number.parseInt(
            process.env["ATPROTO_REPORT_REQUEST_TIMEOUT_MS"] || "10000",
            10,
          ),
          requestRetries: Number.parseInt(
            process.env["ATPROTO_REPORT_REQUEST_RETRIES"] || "2",
            10,
          ),
          requestRetryBaseMs: Number.parseInt(
            process.env["ATPROTO_REPORT_REQUEST_RETRY_BASE_MS"] || "250",
            10,
          ),
          requestRetryMaxMs: Number.parseInt(
            process.env["ATPROTO_REPORT_REQUEST_RETRY_MAX_MS"] || "2500",
            10,
          ),
        },
        {
          info: (message, meta) => logger.info(meta || {}, message),
          warn: (message, meta) => logger.warn(meta || {}, message),
          error: (message, meta) => logger.error(meta || {}, message),
        },
      );
      logger.info("ATProto report forwarding service initialized");
    } else if (config.enableAtprotoReportForwarder) {
      logger.warn("ATProto report forwarding requested but prerequisites were not met", {
        hasActivityPodsUrl: Boolean(process.env["ACTIVITYPODS_URL"]),
        hasActivityPodsToken: Boolean(process.env["ACTIVITYPODS_TOKEN"]),
        enableCanonicalEventLog: config.enableCanonicalEventLog,
      });
    }

    // Initialize RedPanda producer only when worker/indexer features need it.
    let redpanda: any = null;
    if (redpandaProducerRequired) {
      redpanda = createRedPandaProducer();
      startupTasks.push({
        name: "connect RedPanda producer",
        start: async () => {
          await redpanda.connect();
          logger.info("RedPanda producer connected");
        },
      });
    } else {
      logger.info("RedPanda producer skipped (worker delivery pipeline disabled)");
    }

    // Initialize Fedify 2.x runtime adapter (feature-flagged)
    if (config.enableFedifyRuntimeIntegration) {
      const fedifyRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      fedifyRedis.on("error", (err: Error) =>
        logger.error("Fedify KV Redis error", { error: err.message }),
      );
      const kv = new FedifyKvAdapter(fedifyRedis);

      // Local signing service for sidecar-owned service actors (e.g. relay).
      // Key pairs are generated on first use and persisted in Redis.
      const localSigningRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      localSigningRedis.on("error", (err: Error) =>
        logger.error("Local signing Redis error", { error: err.message }),
      );
      const providerActorKeyAliases = new Map<string, string>(
        PROVIDER_ACTOR_LEGACY_IDENTIFIERS.map((id) => [id, PROVIDER_ACTOR_IDENTIFIER]),
      );
      const localSigningService = new SidecarLocalSigningService(localSigningRedis, {
        keyAliases: providerActorKeyAliases,
      });
      const sidecarServiceActors = ["relay"];
      if (config.enableProviderActor) {
        // Register canonical "provider" and legacy "moderation" so the actor
        // dispatcher serves both /users/provider and /users/moderation with
        // locally-managed key pairs, independent of whether outbound forwarding
        // is also enabled.
        for (const id of ALL_PROVIDER_ACTOR_IDENTIFIERS) {
          sidecarServiceActors.push(id);
        }
      }

      fedifyAdapter = createFedifyAdapter(
        kv,
        {
          domain: config.domain,
          activityPodsUrl: process.env["ACTIVITYPODS_URL"] ?? "http://localhost:3000",
          activityPodsToken: process.env["ACTIVITYPODS_TOKEN"] ?? "",
          storagePublicUrl: process.env["ACTIVITYPODS_PUBLIC_URL"],
          requestTimeoutMs: Number.parseInt(process.env["REQUEST_TIMEOUT_MS"] || "30000", 10),
          userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/1.0 (ActivityPods)",
          localSigningService,
          sidecarServiceActors,
          ...(activityPubReportForwardingService
            ? {
                onModerationReportDelivered: async ({ meta, targetDomain, statusCode }) => {
                  await activityPubReportForwardingService!.markDelivered(meta, {
                    targetDomain,
                    statusCode,
                  });
                },
                onModerationReportFailed: async ({
                  meta,
                  targetDomain,
                  targetInbox,
                  statusCode,
                  error,
                  responseBody,
                  attempt,
                }) => {
                  await activityPubReportForwardingService!.markFailed(meta.caseId, meta, {
                    error,
                    targetDomain,
                    targetInbox,
                    statusCode,
                    responseBody,
                    attempt,
                    moderationActorUri: moderationActorUri ?? undefined,
                  });
                },
              }
            : {}),
          enqueueVerifiedInbox: async (delivery) => {
            if (!queue) {
              throw new Error("Redis queue not initialized");
            }

            const envelope = createVerifiedInboundEnvelope({
              path: delivery.path,
              body: delivery.body,
              remoteIp: delivery.remoteIp,
              verifiedActorUri: delivery.verifiedActorUri,
              verifiedAt: delivery.verifiedAt,
            });
            await queue.enqueueInbound(envelope);
            return { envelopeId: envelope.envelopeId };
          },
        },
        logger,
      );
      logger.info("Fedify runtime adapter initialized", { domain: config.domain });
    }

    // Initialize AP relay subscription service (requires Fedify + outbox intent worker)
    let relayLocalActorPath: string | null = null;
    // Built even with no relays configured: its passes then unfollow every relay followed before
    // the list was emptied (AP_RELAY_ACTOR_URLS=none), so those relays stop sending to us.
    if (config.enableFedifyRuntimeIntegration && config.enableOutboxIntentWorker) {
      const relayLocalActorUri =
        config.apRelayLocalActorUri || `https://${config.domain}/users/relay`;
      // Derive the path portion (e.g. "/users/relay") for the inbound bypass.
      try {
        relayLocalActorPath = new URL(relayLocalActorUri).pathname;
      } catch {
        // ignore malformed URI
      }
      const relayRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      relayRedis.on("error", (err: Error) =>
        logger.error("Relay subscription Redis error", { error: err.message }),
      );
      followedTags = new FollowedTags(relayRedis as any);
      // A fedi.buzz tag relay for each followed hashtag (AP_TAG_RELAYS=false turns them off).
      // AP_RELAY_ACTOR_URLS=none means no relays at all, tag relays included.
      const relaysOn = (process.env["AP_RELAY_ACTOR_URLS"] ?? "").trim().toLowerCase() !== "none";
      const tagRelaysOn = process.env["AP_TAG_RELAYS"] !== "false" && relaysOn;
      const tagRelayBase = process.env["AP_TAG_RELAY_BASE_URL"] || "https://relay.fedi.buzz";
      const tagRelayMaxSetting = Number.parseInt(process.env["AP_TAG_RELAY_MAX"] ?? "", 10);
      // 0 is allowed (no tag relays); anything unreadable falls back to the default.
      const tagRelayMax = Math.min(2000, Number.isFinite(tagRelayMaxSetting) && tagRelayMaxSetting >= 0 ? tagRelayMaxSetting : DEFAULT_MAX_TAG_RELAYS);
      const tagRelaysFrom = followedTags;
      // The short-video servers' posts, for Clips: followed also where AP_RELAY_ACTOR_URLS names relays of its own.
      const videoRelays = relaysOn ? videoServerRelays(process.env["AP_VIDEO_RELAY_HOSTS"], tagRelayBase) : [];
      apRelaySubscriptionService = new ApRelaySubscriptionService(
        relayRedis,
        queue!,
        {
          relayActorUrls: config.apRelayActorUrls,
          serverRelayActorUrls: config.apServerRelayActorUrls,
          isServerBlocked: isExcludedFromDiscovery,
          ...(tagRelaysOn || videoRelays.length ? {
            dynamicRelayActorUrls: async () => {
              const tags = tagRelaysOn ? await tagRelaysFrom.tags(tagRelayMax) : [];
              const urls = [...videoRelays, ...tags.map((tag) => fediBuzzTagRelay(tag, tagRelayBase))];
              // Swapped only after a good read: on an error the service keeps its last list, and so does this.
              const next = new Set<string>();
              for (const url of urls) {
                try { next.add(new URL(url).href); } catch { /* not a URL; never followed */ }
              }
              for (const url of dynamicRelayActorUris) if (!next.has(url)) dynamicRelayActorUris.delete(url);
              for (const url of next) dynamicRelayActorUris.add(url);
              return urls;
            },
          } : {}),
          // Popular Loops creators, for Clips (AP_FOLLOW_LOOPS_CREATORS=false follows none). They are picked by discovery,
          // which is set up further down, before the first pass; without it nothing is known, so nothing changes.
          ...(relaysOn && process.env["AP_FOLLOW_LOOPS_CREATORS"] !== "false" ? {
            followedAccounts: async () => {
              if (!loopsCreators) throw new Error("discovery is not set up");
              return loopsCreators.list();
            },
          } : {}),
          // Loops' relay is followed as an actor, like Loops servers do it.
          litePubRelayActorUrls: [...parseLitePubRelayActorUrls(process.env["AP_RELAY_ACTOR_URLS"]), LOOPS_RELAY_ACTOR_URL],
          localActorUri: relayLocalActorUri,
          domain: config.domain,
          resubscribeIntervalMs: config.apRelayResubscribeIntervalMs,
          userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/1.0 (ActivityPods)",
        },
        logger,
      );
      startupTasks.push({
        name: "start AP relay subscription service",
        start: async () => {
          await apRelaySubscriptionService!.start();
          logger.info("AP relay subscription service started", {
            relays: [...config.apRelayActorUrls, ...config.apServerRelayActorUrls],
            localActorUri: relayLocalActorUri,
          });
        },
      });
    } else if (config.apRelayActorUrls.length > 0 && !config.enableFedifyRuntimeIntegration) {
      logger.warn(
        "AP_RELAY_ACTOR_URLS configured but ENABLE_FEDIFY_RUNTIME_INTEGRATION is false — relay subscription disabled",
      );
    }

    // Initialize OpenSearch indexer (dedicated search indexer service)
    if (config.enableOpenSearchIndexer) {
      searchIndexerRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      searchIndexerRedis.on("error", (err: Error) =>
        logger.error("Search indexer Redis client error", { error: err.message }),
      );
      opensearchIndexer = createSearchIndexerService({
        redis: searchIndexerRedis as any,
        searchBackend: config.searchBackend,
        // Public starter packs and collections, for matching packs to interests (DISCOVERY_PACK_INDEX=false: none).
        packIndex: /^(false|off|0|no)$/i.test(process.env["DISCOVERY_PACK_INDEX"] ?? "")
          ? null
          : new PackIndex(searchIndexerRedis as any),
        packLinks: { observeActivity: (activity) => packLinks?.observeActivity(activity) },
      });
      startupTasks.push({
        name: "bootstrap OpenSearch indices and pipelines",
        start: async () => {
          const bootstrapConfig = createOpenSearchBootstrapConfig();
          const bootstrap = new OpenSearchBootstrapService(bootstrapConfig);
          try {
            await bootstrap.bootstrap();
          } finally {
            await bootstrap.close();
          }
        },
      });
      startupTasks.push({
        name: "start search indexer",
        start: async () => {
          await opensearchIndexer!.initialize();
          opensearchIndexer!.start().catch(err => {
            logger.error("Search indexer error", {
              backend: config.searchBackend,
              error: err.message,
            });
          });
          logger.info("Search indexer started", {
            backend: config.searchBackend,
          });
        },
      });
    }

    // Initialize outbound worker
    if (config.enableOutboundWorker) {
      outboundWorker = createOutboundWorker(queue, signingClient, redpanda, {
        capabilityGate,
        fedifyRuntimeIntegrationEnabled: config.enableFedifyRuntimeIntegration,
        ...(fedifyAdapter ? { adapter: fedifyAdapter } : {}),
        ...(followersSyncService ? {
          followersSyncService,
          domain: config.domain,
        } : {}),
      });
      startupTasks.push({
        name: "start outbound worker",
        start: async () => {
          launchFederationWorker("outbound", "outbound", () => outboundWorker!.start());
        },
      });
    }

    if (config.enableOutboxIntentWorker) {
      // Dedicated Redis connection for the sharedInbox cache so its error
      // handler never pollutes the queue or idempotency Redis clients.
      const sharedInboxCacheRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      sharedInboxCacheRedis.on("error", (err: Error) =>
        logger.error("SharedInbox cache Redis error", { error: err.message }),
      );
      const sharedInboxCache = new RemoteSharedInboxCache(
        sharedInboxCacheRedis,
        process.env["USER_AGENT"] || "Fedify-Sidecar/1.0 (ActivityPods)",
      );
      logger.info("Remote sharedInbox cache initialized");

      // Content terms also screen our own users' posts before they federate (ActivityPub and ATProto).
      contentTermScreen ??= startContentTermScreen(sharedInboxCacheRedis);

      outboxIntentWorker = createOutboxIntentWorker(queue, redpanda, {
        activityPubOutboundDeliveryPolicy,
        sharedInboxCache,
        contentTerms: contentTermScreen,
        onCommitted: observeCommitted,
        // Local public posts are also published to relays that accepted our
        // Follow, so relays can re-share them. AP_RELAY_PUBLISH=false turns
        // this off without dropping the relay subscription itself.
        // What goes to relays carries a Linked Data signature made by the
        // Pod (APDM_RELAY_LD_SIGNATURES=false on the backend sends it unsigned).
        ...(apRelaySubscriptionService && process.env["AP_RELAY_PUBLISH"] !== "false"
          ? { relayTargetProvider: apRelaySubscriptionService, relayActivitySigner: signingClient }
          : {}),
      });
      startupTasks.push({
        name: "start outbox intent worker",
        start: async () => {
          launchFederationWorker("outbox-intent", "outboxIntent", () => outboxIntentWorker!.start());
        },
      });
    }

    if (config.enableOriginReconciliation) {
      originReconciliationWorker = createOriginReconciliationWorker(queue, signingClient, {
        signerActorUri: config.apRelayLocalActorUri || `https://${config.domain}/users/relay`,
      });
      startupTasks.push({
        name: "start origin reconciliation worker",
        start: async () => {
          launchFederationWorker("origin-reconciliation", "originReconciliation", () => originReconciliationWorker!.start());
        },
      });
    }

    // Initialize inbound worker
    if (config.enableInboundWorker) {
      const sidecarActorPaths = new Set<string>();
      if (relayLocalActorPath) {
        sidecarActorPaths.add(relayLocalActorPath);
      }
      if (config.enableProviderActor) {
        // Register sender-URI paths for all provider actor identifiers.
        // The inbound worker uses these to detect activities whose *sender*
        // is a provider actor (e.g. relay-reflected or loopback) and fast-path
        // them to Stream2 without forwarding to ActivityPods.
        for (const id of ALL_PROVIDER_ACTOR_IDENTIFIERS) {
          sidecarActorPaths.add(`/users/${id}`);
        }
      }

      // Durable Redis idempotency guard — one dedicated connection so its
      // error handler never pollutes other Redis clients.
      const idempotencyRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      idempotencyRedis.on("error", (err: Error) =>
        logger.error("Inbound idempotency Redis error", { error: err.message }),
      );
      const inboundIdempotencyGuard = new InboundIdempotencyGuard(idempotencyRedis);
      logger.info("Inbound idempotency guard initialized");

      // Provider-level Announce aggregator — deduplicates boosts by (actor, object)
      // within a 24-hour window, on top of the activity-ID idempotency guard.
      const announceAggregatorRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      announceAggregatorRedis.on("error", (err: Error) =>
        logger.error("Announce aggregator Redis error", { error: err.message }),
      );
      const announceAggregator = new ProviderAnnounceGuard(announceAggregatorRedis);
      logger.info("Provider-level Announce aggregator initialized");

      const contentFingerprintRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      contentFingerprintRedis.on("error", (err: Error) =>
        logger.error("Content fingerprint Redis error", { error: err.message }),
      );
      const contentFingerprintStore = new ContentFingerprintGuard(contentFingerprintRedis);
      logger.info("Content fingerprint spam guard initialized");

      const domainReputationRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      domainReputationRedis.on("error", (err: Error) =>
        logger.error("Domain reputation Redis error", { error: err.message }),
      );
      domainReputationStore = new RedisDomainReputationStore(domainReputationRedis);
      logger.info("Domain reputation store initialized");

      // Content terms: the operator's words and hashtags that keep a post out (CONTENT_TERMS_ALWAYS_REJECT
      // always, CONTENT_TERMS_BY_USE when the post is sexual, CONTENT_TERMS report-only until
      // CONTENT_TERMS_MODE=enforce; CONTENT_TERMS_MODE=off).
      contentTermScreen ??= startContentTermScreen(domainReputationRedis);

      spamEvaluator = new SpamEvaluator(
        () => mrfAdminStore,
        contentFingerprintStore,
        domainReputationStore,
        contentTermScreen,
      );

      // Provider inbox event client — forwards non-Flag provider-directed AP
      // activities (Undo{Flag}, Accept, Reject, generic) to ActivityPods so the
      // operator can act on incoming federation signals.  Only active when the
      // provider actor is enabled and ACTIVITYPODS_URL + ACTIVITYPODS_TOKEN are set.
      const providerInboxEventClient = config.enableProviderActor &&
        process.env["ACTIVITYPODS_URL"] && process.env["ACTIVITYPODS_TOKEN"]
        ? new ActivityPodsProviderInboxEventClient({
            baseUrl: process.env["ACTIVITYPODS_URL"],
            bearerToken: process.env["ACTIVITYPODS_TOKEN"],
          })
        : undefined;

      if (providerInboxEventClient) {
        logger.info("Provider inbox event client initialized");
      }

      const providerActorUriSet = config.enableProviderActor
        ? buildProviderActorUriSet(config.domain)
        : undefined;

      // Relay Announce hydration — on by default; AP_RELAY_HYDRATION=false is
      // the escape hatch. LitePub relays send Announce{object: URL}; without
      // this, relayed posts reach Stream2 with no content to search.
      let relayAnnounceHydrator: RelayAnnounceHydrator | undefined;
      if (process.env["AP_RELAY_HYDRATION"] !== "false") {
        const relayHydrationRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
        relayHydrationRedis.on("error", (err: Error) =>
          logger.error("Relay hydration Redis error", { error: err.message }),
        );
        const positiveInt = (raw: string | undefined, fallback: number): number => {
          const value = Number.parseInt(raw ?? "", 10);
          return Number.isFinite(value) && value > 0 ? value : fallback;
        };
        const relayFetchService = createSidecarRemoteFetchService({
          rateLimitPrefix: "relay-hydrate",
          perDomainPerMinute: positiveInt(process.env["AP_RELAY_HYDRATION_PER_DOMAIN_PER_MINUTE"], 120),
          maxBytes: Math.max(1024, positiveInt(process.env["AP_RELAY_HYDRATION_MAX_BYTES"], 256 * 1024)),
          timeoutMs: Math.max(1000, positiveInt(process.env["AP_RELAY_HYDRATION_TIMEOUT_MS"], 15_000)),
        });
        relayAnnounceHydrator = new RelayAnnounceHydrator({
          fetch: (request) => relayFetchService.fetch(request),
          claims: new RedisRelayHydrationClaims(
            relayHydrationRedis,
            positiveInt(process.env["AP_RELAY_HYDRATION_DEDUPE_TTL_SECONDS"], 24 * 3600),
          ),
          maxInFlight: positiveInt(process.env["AP_RELAY_HYDRATION_MAX_IN_FLIGHT"], 8),
          onClaimError: (error) =>
            logger.warn("Relay hydration claim store error (fetching without dedupe)", {
              error: error instanceof Error ? error.message : String(error),
            }),
        });
        logger.info("Relay Announce hydration enabled");
      } else {
        logger.warn("Relay Announce hydration disabled (AP_RELAY_HYDRATION=false): relayed Announce{object: URL} will not be searchable");
      }
      const relayActorUris = new Set<string>();
      for (const url of [...config.apRelayActorUrls, ...config.apServerRelayActorUrls]) {
        try {
          relayActorUris.add(new URL(url).href);
        } catch {
          // validated upstream; ignore anything unparseable
        }
      }

      // Relay content goes to Memory only with a real shared secret, over
      // https or a private/loopback http hop; never with an empty secret.
      const memoryApWebhook = resolveMemoryApWebhookConfig({
        MEMORY_AP_WEBHOOK_URL: process.env["MEMORY_AP_WEBHOOK_URL"],
        AP_BRIDGE_SECRET: process.env["AP_BRIDGE_SECRET"],
      });
      if (!memoryApWebhook.enabled && memoryApWebhook.reason) {
        logger.error("Memory AP webhook forwarding disabled: fix the configuration to enable it", {
          reason: memoryApWebhook.reason,
        });
      }

      const deletedPostsPodUrl = process.env["ACTIVITYPODS_URL"];
      const deletedPostsPodToken = process.env["ACTIVITYPODS_TOKEN"];
      const deletedPostsClient = deletedPostsPodUrl && deletedPostsPodToken
        ? new FollowersSyncActivityPodsClient({ activityPodsUrl: deletedPostsPodUrl, activityPodsToken: deletedPostsPodToken })
        : null;

      inboundWorker = createInboundWorker(queue, redpanda, {
        ...(deletedPostsClient ? { deleteSharedPost: (actor: string, object: string) => deletedPostsClient.deleteSharedPost(actor, object) } : {}),
        stories: { receive: async (activity, actorUri) => (await stories?.receive(activity, actorUri)) ?? null },
        unaddressedPacks: { observe: async (activity, actor) => unaddressedPacks?.observe(activity, actor) },
        capabilityGate,
        keyFetchSigner: signInboundKeyFetch,
        keyFetchInstanceActorUri: inboundKeyFetchInstanceActorUri,
        ...(relayAnnounceHydrator ? { relayAnnounceHydrator } : {}),
        ...(relayActorUris.size > 0 ? { relayActorUris } : {}),
        dynamicRelayActorUris,
        fedifyRuntimeIntegrationEnabled: config.enableFedifyRuntimeIntegration,
        ...(fedifyAdapter ? { adapter: fedifyAdapter } : {}),
        ...(sidecarActorPaths.size > 0 ? { sidecarActorPaths } : {}),
        inboundIdempotencyGuard,
        announceAggregator,
        onReceived: observeReceived,
        ...(spamEvaluator ? { spamEvaluator } : {}),
        ...(memoryApWebhook.enabled ? {
          apRemoteWebhookUrl: memoryApWebhook.url,
          apRemoteWebhookSecret: memoryApWebhook.secret,
        } : {}),
        getMrfAdminStore: () => mrfAdminStore,
        getModerationBridgeStore: () => moderationBridgeStore,
        isRemovedObject: async (apObjectId: string) => moderationRemovedObjects?.has(apObjectId) ?? false,
        resolveWebIdForActorUri: async (actorUri: string) => {
          if (!identityRepo) return null;
          const binding = await identityRepo.getByActivityPubActorUri(actorUri);
          return binding?.webId ?? null;
        },
        ...(followersSyncService ? {
          followersSyncService,
          followersSyncSigningClient: signingClient,
          domain: config.domain,
        } : {}),
        ...(conversationBackfillService ? { conversationBackfillService } : {}),
        ...(conversationRecheck ? { conversationRecheck } : {}),
        originConfirmFetch: (request) => originConfirmFetchService.fetch(request),
        ...(originReconciliationService ? { originReconciliationService } : {}),
        ...(providerActorUriSet ? {
          providerActorUris: providerActorUriSet,
          providerActorInboxPaths: PROVIDER_ACTOR_INBOX_PATHS,
        } : {}),
        ...(providerInboxEventClient ? { providerInboxEventClient } : {}),
        ...(apRelaySubscriptionService
          ? {
              relayResponseHandler: (actorUri: string, activity: Record<string, unknown>) =>
                apRelaySubscriptionService!.handleRelayResponse(actorUri, activity),
            }
          : {}),
      });
      startupTasks.push({
        name: "start inbound worker",
        start: async () => {
          launchFederationWorker("inbound", "inbound", () => inboundWorker!.start());
        },
      });
    }

    if (config.enableMediaAssetSync) {
      mediaAssetSyncConsumer = new MediaAssetSyncConsumer(
        {
          brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092")
            .split(",")
            .map((broker) => broker.trim())
            .filter(Boolean),
          clientId: process.env["REDPANDA_CLIENT_ID"] || "fedify-sidecar",
          consumerGroupId: `${config.protocolBridgeConsumerGroupId}-media-assets`,
          mediaAssetTopic: config.mediaAssetTopic,
          activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"] || "http://localhost:3000",
          activityPodsBearerToken: process.env["ACTIVITYPODS_TOKEN"] || "",
        },
        {
          info: (message, meta) => logger.info(meta || {}, message),
          warn: (message, meta) => logger.warn(meta || {}, message),
          error: (message, meta) => logger.error(meta || {}, message),
        },
        async (event) => {
          const bindingUrl = event.bindings?.activitypub?.url;
          const activityId = bindingUrl || event.asset.canonicalUrl;
          const decision = await evaluateMediaSignalPolicy(mrfAdminStore, {
            activityId,
            originHost: bindingUrl ? new URL(bindingUrl).host : undefined,
            actorId: event.asset.ownerId,
            visibility: "public",
            signals: event.signals ?? null,
          });
          return withVisualReviewMark(decision, event.signals);
        },
      );
      startupTasks.push({
        name: "start media asset sync consumer",
        start: async () => {
          await mediaAssetSyncConsumer!.start();
          logger.info("Media asset sync consumer started", {
            topic: config.mediaAssetTopic,
          });
        },
      });
    }

    // Create HTTP server
    const app = Fastify({
      logger: false,
      trustProxy: true,
      bodyLimit: 1024 * 1024,  // 1MB
    });
    let xrpcServerForWebSocket: any = null;

    app.addHook("onRequest", async (request, reply) => {
      const locale = resolveLocale(request.headers["accept-language"]);
      applyLocaleHeaders(reply, locale);
    });

    installShutdownAdmission(app, shutdownState);

    // Admin routes answer only on the private network (Railway's *.railway.internal, a compose service name),
    // never through the public host. ADMIN_API_PUBLIC=true is the escape hatch.
    registerAdminPrivateOnlyGuard(
      app,
      federationBlockHosts(process.env, config.apRelayActorUrls).publicHosts,
      process.env["ADMIN_API_PUBLIC"] === "true",
    );

    // A delivery signed by a suspended server is refused before anything else: no body parse, no key fetch,
    // no queue write. The inbound worker checks the actor again (a relay can forward a suspended server's activity).
    app.addHook("onRequest", async (request, reply) => {
      if (request.method !== "POST") return;
      const path = request.url.split("?")[0] ?? "";
      if (!path.endsWith("/inbox") && path !== "/sharedInbox") return;
      const signerHost = inboundSignerHost(request.headers);
      if (signerHost && isFederationSuspended(signerHost, "ingress")) {
        return reply.code(403).send({ error: "Forbidden" });
      }
    });

    // Raw body parser for signature verification
    app.addContentTypeParser(
      ["application/activity+json", "application/ld+json", "application/json"],
      { parseAs: "string" },
      (req, body, done) => {
        done(null, body);
      }
    );
    parseInternalJsonBodies(app);

    // Link safety (Google Safe Browsing, or Web Risk by setting): link
    // previews skip listed pages, and pods and apps can ask about links.
    // Hash prefixes only; one Redis cache for every replica.
    {
      const linkSafety = linkSafetyFromEnv(process.env, {
        cache: redisLinkSafetyCache(new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379", { lazyConnect: true })),
      });
      configureLinkSafety(linkSafety);
      registerLinkSafetyRoutes(app, { bearerToken: process.env["ACTIVITYPODS_TOKEN"] ?? "", checker: linkSafety });
      logger.info("Link safety", { provider: linkSafety?.provider ?? "off (no API key)" });
    }

    // Health check endpoint
    app.get("/health", async () => {
      return {
        status: "ok",
        version: config.version,
        uptime: process.uptime(),
        startup: snapshotStartupState(),
        ...(queue ? { localQueueConsumerProgress: queue.getConsumerProgress() } : {}),
        localWorkerHandlerProgress: snapshotLocalHandlerProgress(),
        capabilities: providerCapabilitiesDocument.capabilities.map((cap) => ({
          id: cap.id,
          status: cap.status,
        })),
      };
    });

    if (config.enableProviderCapabilitiesEndpoint) {
      app.get("/.well-known/provider-capabilities", async (request, reply) => {
        const currentEtag = `"${providerCapabilitiesResponse.etag}"`;
        const ifNoneMatch = request.headers["if-none-match"];
        const normalizedIfNoneMatch = typeof ifNoneMatch === "string"
          ? ifNoneMatch.split(",").map((value) => value.trim())
          : [];

        if (normalizedIfNoneMatch.includes(currentEtag) || normalizedIfNoneMatch.includes(providerCapabilitiesResponse.etag)) {
          reply.code(304);
          reply.header("etag", currentEtag);
          reply.header("cache-control", "public, max-age=60, stale-while-revalidate=300");
          return reply.send();
        }

        reply.header("content-type", "application/json; charset=utf-8");
        reply.header("cache-control", "public, max-age=60, stale-while-revalidate=300");
        reply.header("etag", currentEtag);
        return reply.send(providerCapabilitiesResponse.body);
      });
    }

    if (config.enableEntryway) {
      const entrywayProviders = buildEntrywayProvidersFromEnv(process.env, {
        activityPodsUrl: process.env["ACTIVITYPODS_URL"],
        activityPodsToken: process.env["ACTIVITYPODS_TOKEN"],
        appClientId: process.env["ENTRYWAY_APP_CLIENT_ID"],
        origin: process.env["ENTRYWAY_APP_ORIGIN"] || `https://${config.domain}`,
        redirectUri: process.env["ENTRYWAY_REDIRECT_URI"],
      });

      if (entrywayProviders.length === 0) {
        throw new Error("ENABLE_ENTRYWAY requires at least one configured Entryway provider");
      }

      entrywayPostgres = await openEntrywayPostgres(process.env);

      const entrywayProviderClient = new ActivityPodsProvisioningClient({
        timeoutMs: config.entrywayRequestTimeoutMs,
        retryPolicy: {
          maxAttempts: config.entrywayRequestMaxAttempts,
          baseDelayMs: 150,
          maxDelayMs: 3_000,
        },
        userAgent: process.env["USER_AGENT"] || "ActivityPods-Entryway/1.0",
      });
      const entrywayService = new EntrywayProvisioningService({
        store: entrywayPostgres.store,
        providerRouter: new StaticEntrywayProviderRouter(entrywayProviders),
        providerClient: entrywayProviderClient,
        providerPreflight: new ProviderCapabilitiesPreflight(entrywayProviderClient),
        appBootstrapper: new ActivityPodsAppBootstrapClient({
          timeoutMs: config.entrywayAppBootstrapTimeoutMs,
          retryPolicy: {
            maxAttempts: config.entrywayAppBootstrapMaxAttempts,
            baseDelayMs: 150,
            maxDelayMs: 3_000,
          },
          userAgent: process.env["USER_AGENT"] || "ActivityPods-Entryway/1.0",
        }),
        ownerSessionProofVerifier: new ProviderJwksOwnerSessionProofVerifier(),
        verifier: new AccountBundleVerifier({
          timeoutMs: config.entrywayVerificationTimeoutMs,
          retryPolicy: {
            maxAttempts: config.entrywayVerificationMaxAttempts,
            baseDelayMs: 150,
            maxDelayMs: 2_500,
          },
          strict: config.entrywayVerificationStrict,
        }),
        fingerprintSecret: config.entrywayFingerprintSecret,
        staleProvisioningAfterMs: config.entrywayStaleProvisioningAfterMs,
      });

      registerEntrywayFastifyRoutes(app, {
        service: entrywayService,
        entrywayToken: config.entrywayToken,
        allowPublicResolve: config.entrywayPublicResolve,
      });

      entrywayRecoveryWorker = new EntrywayRecoveryWorker(
        entrywayService,
        {
          intervalMs: config.entrywayRecoveryIntervalMs,
          initialDelayMs: config.entrywayRecoveryInitialDelayMs,
          batchLimit: config.entrywayRecoveryBatchLimit,
        },
        {
          info: (message, meta) => logger.info(meta || {}, message),
          warn: (message, meta) => logger.warn(meta || {}, message),
          error: (message, meta) => logger.error(meta || {}, message),
        },
      );
      entrywayRecoveryWorker.start();

      logger.info("Entryway routes enabled", {
        providers: entrywayProviders.map((provider) => provider.providerId),
        publicResolve: config.entrywayPublicResolve,
        strictVerification: config.entrywayVerificationStrict,
        recoveryIntervalMs: config.entrywayRecoveryIntervalMs,
      });
    }

    // Readiness check endpoint
    app.get("/ready", async (_request, reply) => {
      if (!queue) {
        reply.code(503);
        return {
          status: "not_ready",
          reason: "Queue not initialized",
          startup: snapshotStartupState(),
        };
      }

      const startup = snapshotStartupState();
      if (startup.phase !== "ready") {
        reply.code(503);
        return {
          status: startup.phase === "failed" ? "startup_failed" : "starting",
          startup,
        };
      }
      
      const [
        outboundPending,
        inboundPending,
        outboxIntentPending,
        originReconcilePending,
        dlqInboundLen,
        dlqOutboundLen,
        dlqOutboxIntentLen,
        dlqOriginReconcileLen,
      ] = await Promise.all([
        queue.getPendingCount("outbound"),
        queue.getPendingCount("inbound"),
        queue.getPendingCount("outbox_intent"),
        queue.getPendingCount("origin_reconcile"),
        queue.getDlqLength("inbound"),
        queue.getDlqLength("outbound"),
        queue.getDlqLength("outbox_intent"),
        queue.getDlqLength("origin_reconcile"),
      ]);

      // Informational: a repository shard that is down fails AT repository
      // calls closed (503) but does not make the sidecar unready.
      const atprotoRepo = atprotoRepoReadiness ? await atprotoRepoReadiness.check() : null;

      return {
        status: "ready",
        startup,
        ...(atprotoRepo ? { atprotoRepo: { ready: atprotoRepo.ready, ...(atprotoRepo.reason ? { reason: atprotoRepo.reason } : {}) } } : {}),
        queues: {
          outbound: { pending: outboundPending },
          inbound: { pending: inboundPending },
          outboxIntent: { pending: outboxIntentPending },
          originReconcile: { pending: originReconcilePending },
          dlq: {
            inbound: dlqInboundLen,
            outbound: dlqOutboundLen,
            outboxIntent: dlqOutboxIntentLen,
            originReconcile: dlqOriginReconcileLen,
          },
        },
        admission: { outboxWebhook: config.enableOutboxWebhookAdmission },
        workers: {
          outbound: config.enableOutboundWorker,
          inbound: config.enableInboundWorker,
          outboxIntent: config.enableOutboxIntentWorker,
          originReconcile: config.enableOriginReconciliation,
          opensearch: config.enableOpenSearchIndexer,
        },
      };
    });

    // Metrics endpoint (Prometheus format)
    app.get("/metrics", async () => {
      if (!queue) {
        return "# Queue not initialized\n";
      }
      
      const {
        outboundPending,
        inboundPending,
        outboxIntentPending,
        originReconcilePending,
        outboundLength,
        inboundLength,
        outboxIntentLength,
        originReconcileLength,
        dlqInboundLength,
        dlqOutboundLength,
        dlqOutboxIntentLength,
        dlqOriginReconcileLength,
      } = await readQueueScrapeSnapshot(queue);

      promMetrics.queueDepth.set({ topic: "outbound" }, outboundLength);
      promMetrics.queueDepth.set({ topic: "inbound" }, inboundLength);
      promMetrics.queueDepth.set({ topic: "outbox_intent" }, outboxIntentLength);
      promMetrics.queueDepth.set({ topic: "origin_reconcile" }, originReconcileLength);
      const prometheusMetrics = (await renderPrometheusMetrics()).trimEnd();

      return [
        prometheusMetrics,
        `# HELP fedify_outbound_pending Number of pending outbound jobs`,
        `# TYPE fedify_outbound_pending gauge`,
        `fedify_outbound_pending ${outboundPending}`,
        `# HELP fedify_inbound_pending Number of pending inbound envelopes`,
        `# TYPE fedify_inbound_pending gauge`,
        `fedify_inbound_pending ${inboundPending}`,
        `# HELP fedify_outbox_intent_pending Number of pending outbox intents`,
        `# TYPE fedify_outbox_intent_pending gauge`,
        `fedify_outbox_intent_pending ${outboxIntentPending}`,
        `# HELP fedify_origin_reconcile_pending Number of pending origin reconciliation jobs`,
        `# TYPE fedify_origin_reconcile_pending gauge`,
        `fedify_origin_reconcile_pending ${originReconcilePending}`,
        `# HELP fedify_outbound_stream_length Total outbound stream length`,
        `# TYPE fedify_outbound_stream_length gauge`,
        `fedify_outbound_stream_length ${outboundLength}`,
        `# HELP fedify_inbound_stream_length Total inbound stream length`,
        `# TYPE fedify_inbound_stream_length gauge`,
        `fedify_inbound_stream_length ${inboundLength}`,
        `# HELP fedify_outbox_intent_stream_length Total outbox intent stream length`,
        `# TYPE fedify_outbox_intent_stream_length gauge`,
        `fedify_outbox_intent_stream_length ${outboxIntentLength}`,
        `# HELP fedify_origin_reconcile_stream_length Total origin reconciliation stream length`,
        `# TYPE fedify_origin_reconcile_stream_length gauge`,
        `fedify_origin_reconcile_stream_length ${originReconcileLength}`,
        `# HELP fedify_dlq_inbound_length Inbound DLQ entries (signature failures, validation errors)`,
        `# TYPE fedify_dlq_inbound_length gauge`,
        `fedify_dlq_inbound_length ${dlqInboundLength}`,
        `# HELP fedify_dlq_outbound_length Outbound DLQ entries (exhausted/deferred delivery jobs)`,
        `# TYPE fedify_dlq_outbound_length gauge`,
        `fedify_dlq_outbound_length ${dlqOutboundLength}`,
        `# HELP fedify_dlq_outbox_intent_length Outbox-intent DLQ entries`,
        `# TYPE fedify_dlq_outbox_intent_length gauge`,
        `fedify_dlq_outbox_intent_length ${dlqOutboxIntentLength}`,
        `# HELP fedify_dlq_origin_reconcile_length Origin reconciliation DLQ entries`,
        `# TYPE fedify_dlq_origin_reconcile_length gauge`,
        `fedify_dlq_origin_reconcile_length ${dlqOriginReconcileLength}`,
        `# HELP fedify_uptime_seconds Uptime in seconds`,
        `# TYPE fedify_uptime_seconds gauge`,
        `fedify_uptime_seconds ${Math.floor(process.uptime())}`,
        ...queue.renderConsumerProgressMetrics(),
        ...renderHandlerProgressMetrics(snapshotLocalHandlerProgress()),
        ...renderOAuthSecurityMetricsLines(),
      ].filter((line) => line.length > 0).join("\n") + "\n";
    });

    const openSearchReader = new OpenSearchNativeClient(openSearchClientOptions(readOpenSearchTransportConfig('reader')));

    const feedDefinitions: FeedDefinition[] = [
      {
        id: "urn:activitypods:feed:public-discovery:v1",
        kind: "discovery",
        visibility: "public",
        title: "Public Discovery",
        description: "Public relay and canonical-discovery feed skeletons",
        sourcePolicy: {
          includeStream1: false,
          includeStream2: true,
          includeCanonical: true,
          includeFirehose: false,
          includeUnified: true,
        },
        rankingPolicy: { mode: "ranked", providerHint: "search-feed-candidates" },
        hydrationShape: "card",
        realtimeCapable: true,
        supportsSse: true,
        supportsWebSocket: true,
        experimental: false,
        providerId: "search.candidates.v1",
      },
      {
        id: "urn:activitypods:feed:graph-personalized:v1",
        kind: "graph",
        visibility: "authenticated",
        title: "Graph Personalized",
        description: "Viewer-scoped graph feed skeletons",
        sourcePolicy: {
          includeStream1: true,
          includeStream2: true,
          includeCanonical: true,
          includeFirehose: false,
          includeUnified: true,
        },
        rankingPolicy: { mode: "blended", providerHint: "search-feed-candidates" },
        hydrationShape: "card",
        realtimeCapable: true,
        supportsSse: true,
        supportsWebSocket: true,
        experimental: false,
        providerId: "search.candidates.v1",
      },
      {
        id: "urn:activitypods:feed:topic:v1",
        kind: "topic",
        visibility: "public",
        title: "Topic",
        description: "Topic-filtered public feed skeletons",
        sourcePolicy: {
          includeStream1: false,
          includeStream2: true,
          includeCanonical: true,
          includeFirehose: false,
          includeUnified: true,
        },
        rankingPolicy: { mode: "blended", providerHint: "search-feed-candidates" },
        hydrationShape: "card",
        realtimeCapable: true,
        supportsSse: true,
        supportsWebSocket: true,
        experimental: false,
        providerId: "search.candidates.v1",
      },
    ];

    const feedRegistry = new FeedRegistry(feedDefinitions);
    const feedProvider = new OpenSearchFeedProvider(
      openSearchReader as any,
      new DefaultFeedCandidateService(openSearchReader as any),
    );
    const feedService = new DefaultPodFeedService(
      feedRegistry,
      new Map([["search.candidates.v1", feedProvider]]),
      {
        maxAttempts: 3,
        initialDelayMs: 150,
        maxDelayMs: 2_000,
      },
    );
    // Feed media for both networks: ours linked directly, everyone else's
    // through the media pipeline's proxy (processed copy, 45-day cache).
    const feedMediaLinker = new FeedMediaLinker({
      localOrigins: [
        process.env["ACTIVITYPODS_URL"] || "",
        config.atOauthResourceServerOrigin || "",
        ...(process.env["MEDIA_PUBLIC_ORIGINS"] || "").split(","),
      ].map((value) => value.trim()).filter(Boolean),
      pipelineBaseUrl: process.env["MEDIA_PIPELINE_BLOB_BASE_URL"] || undefined,
      pipelineToken: process.env["MEDIA_PIPELINE_BLOB_TOKEN"] || undefined,
      resolveLocalBlobUrl: async (did, cid) => feedAtMediaResolvers.localBlobUrl?.(did, cid) ?? null,
      resolvePdsEndpoint: async (did) => feedAtMediaResolvers.pdsEndpoint?.(did) ?? null,
      logger: { warn: (meta, message) => logger.warn(meta, message) },
    });
    const hydrationService = new DefaultPodHydrationService(
      new Map([
        [
          "default",
          new OpenSearchHydrator(openSearchReader as any, {}, feedMediaLinker),
        ],
      ]),
      {
        concurrency: 4,
        maxAttempts: 3,
        initialDelayMs: 150,
        maxDelayMs: 2_000,
      },
    );
    // The in-process feed streams (GET /internal/feed/stream and the feeds/* topics) have no reader: apps hear of
    // new posts over the Durable Streams protocol, from Memory. Off, nothing reads the topics for them and no copy
    // of each public post is kept in Valkey. Private notification streams don't use them.
    if (enablePublicFeedStreams) {
      // Build stream capabilities by scanning feed definitions for SSE/WS support per source.
      const sourceSseSupport = new Map<string, boolean>();
      const sourceWsSupport = new Map<string, boolean>();
      const sourceToPolicy: Array<[string, keyof typeof feedDefinitions[0]["sourcePolicy"]]> = [
        ["stream1", "includeStream1"],
        ["stream2", "includeStream2"],
        ["canonical", "includeCanonical"],
        ["firehose", "includeFirehose"],
        ["unified", "includeUnified"],
      ];
      for (const def of feedDefinitions) {
        for (const [source, policyKey] of sourceToPolicy) {
          if (def.sourcePolicy[policyKey]) {
            if (def.supportsSse) sourceSseSupport.set(source, true);
            if (def.supportsWebSocket) sourceWsSupport.set(source, true);
          }
        }
      }
      const streamCapabilities: DurableStreamCapability[] = (["stream1", "stream2", "canonical", "firehose", "unified"] as const)
        .filter((s) => sourceSseSupport.has(s) || sourceWsSupport.has(s))
        .map((s) => ({
          stream: s,
          supportsSse: sourceSseSupport.get(s) ?? false,
          supportsWebSocket: sourceWsSupport.get(s) ?? false,
          requiresAuthentication: false,
          replayCapable: false,
        }));
      streamSubscriptionService = new DurableStreamSubscriptionService({
        sidecarToken: config.sidecarToken,
        capabilityLookup: buildCapabilityLookup(streamCapabilities),
      });
      streamSubscriptionService.start();

      feedStreamKafkaConsumer = new FeedStreamKafkaConsumer(
        {
          brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092")
            .split(",")
            .map((b) => b.trim())
            .filter(Boolean),
          clientId: "fedify-feed-stream-consumer",
          groupId: process.env["FEED_STREAM_CONSUMER_GROUP_ID"] || "fedify-feed-stream-consumer-v1",
          stream1Topic: process.env["STREAM1_TOPIC"] || "ap.stream1.local-public.v1",
          stream2Topic: process.env["STREAM2_TOPIC"] || "ap.stream2.remote-public.v1",
          canonicalTopic: config.canonicalTopic,
          firehoseTopic: process.env["FIREHOSE_TOPIC"] || "ap.firehose.v1",
        },
        streamSubscriptionService,
      );
      void feedStreamKafkaConsumer.start().catch((err) => {
        logger.error("FeedStreamKafkaConsumer failed to start", {
          error: err instanceof Error ? err.message : String(err),
        });
      });

      unifiedFeedBridge = new UnifiedFeedBridge(
        {
          brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092")
            .split(",")
            .map((b) => b.trim())
            .filter(Boolean),
          clientId: "fedify-unified-feed-bridge",
          groupId: process.env["UNIFIED_FEED_BRIDGE_GROUP_ID"] || "fedify-unified-feed-bridge-v1",
          canonicalTopic: config.canonicalTopic,
          stream2Topic: process.env["STREAM2_TOPIC"] || "ap.stream2.remote-public.v1",
        },
        streamSubscriptionService,
      );
      void unifiedFeedBridge.start().catch((err) => {
        logger.error("UnifiedFeedBridge failed to start", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } else {
      logger.info("In-process feed streams are off (ENABLE_PUBLIC_FEED_STREAMS)");
    }

    const entitlementOverrides = buildEntitlementOverridesFromEnv(process.env);
    const checkStreamEntitlement = (
      transport: "sse" | "websocket",
      currentCount: number,
    ) => {
      const field = transport === "sse" ? "maxSseConnections" : "maxWsConnections";
      const result = checkCapabilityLimit(
        providerCapabilitiesDocument.entitlements.plan,
        "ap.feeds.realtime",
        field,
        currentCount,
        entitlementOverrides,
      );
      return { allowed: result.allowed, effectiveLimit: result.effectiveLimit };
    };

    const activityPodsClient = new ActivityPodsClient(process.env["ACTIVITYPODS_URL"] ?? "http://localhost:3000");

    registerFeedFastifyRoutes(app, {
      sidecarToken: config.sidecarToken,
      feedRegistry,
      feedService,
      hydrationService,
      viewershipHistoryClient: process.env["ACTIVITYPODS_INTERNAL_API_KEY"] ? activityPodsClient : undefined,
      streamSubscriptionService: streamSubscriptionService ?? undefined,
      capabilityGate,
      checkStreamEntitlement,
    });

    // Follow suggestions for interest hashtags (POST /internal/discovery/suggestions), used by Memory's
    // onboarding, and the followed-hashtag list the Pod provider keeps us told of (PUT /internal/followed-tags).
    if (queue && config.sidecarToken) {
      if (!remoteFetchCacheRedis) {
        remoteFetchCacheRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      }
      followedTags ??= new FollowedTags(remoteFetchCacheRedis as any);
      let suggestions: ReturnType<typeof createDiscovery> | null = null;
      const countsAp = createSidecarRemoteFetchService({
        rateLimitPrefix: "discovery-counts",
        // Up to four reads a post, and most are of posts on our own Pods.
        perDomainPerMinute: 240,
        // A Pod lists everyone who liked a post.
        maxBytes: 4 * 1024 * 1024,
        timeoutMs: 5000,
        // Authors are screened where a post is shown or passed on.
        screenAuthors: false,
      });
      const oldPostOriginals = new OldPostOriginals({
        podUrl: process.env["ACTIVITYPODS_URL"] ?? "http://localhost:3000",
        ap: createSidecarRemoteFetchService({
          rateLimitPrefix: "old-post-originals", perDomainPerMinute: 60, maxBytes: 1024 * 1024, timeoutMs: 5000, screenAuthors: false,
        }),
        statusGet: (url) => publicStatusList(url),
      });
      if (reactedPosts) {
        ownPosts = new OwnPosts({
          // An allowance of its own: a flood of likes can't use up what popular posts are read with.
          ap: createSidecarRemoteFetchService({
            rateLimitPrefix: "own-post-counts", perDomainPerMinute: 240, maxBytes: 4 * 1024 * 1024, timeoutMs: 5000, screenAuthors: false,
          }),
          originals: oldPostOriginals,
          redis: remoteFetchCacheRedis as any,
          isOurs,
          pass: async (post, counts, options) => (await inboundWorker?.passOwnPost(post, counts, options)) ?? false,
          logger,
        });
        broughtThreads = new BroughtThreads({
          ap: createSidecarRemoteFetchService({
            rateLimitPrefix: "brought-threads", perDomainPerMinute: 240, maxBytes: 4 * 1024 * 1024, timeoutMs: 5000, screenAuthors: false,
          }),
          redis: remoteFetchCacheRedis as any,
          isOurs,
          originals: oldPostOriginals,
          bring: async (uri) => (await ownPosts?.bring(uri)) ?? false,
          readOriginal: (uri) => { inboundWorker?.refreshConversation(uri); },
          logger,
        });
      }
      const userAgent = process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)";
      // Blocks and subject rules as they stand now, applied to every profile answer (a kept one included).
      const profileScreen: ProfileScreen = {
        // Discovery leaves out limited servers too, not only suspended ones.
        isDomainBlocked: (host) => isExcludedFromDiscovery(host)
          ? Promise.resolve(true)
          : queue ? queue.isDomainBlocked(host) : Promise.resolve(false),
        isDomainSuspended: (host) => queue ? queue.isDomainBlocked(host) : Promise.resolve(isFederationSuspended(host)),
        isSubjectRefused: async ({ url, actorUri, originHost }) => {
          const decision = await evaluateActivityPubSubjectPolicy(mrfAdminStore, {
            activityId: url,
            actorUri,
            actorWebId: actorUri,
            originHost,
          });
          return decision?.appliedAction === "reject" || decision?.appliedAction === "filter";
        },
      };
      const bridgedCopies = new RedisBridgedCopyStore(remoteFetchCacheRedis as any);
      const boundedQueue = queue;
      // Counts fallback and bridge-list reads share the existing cap, rather
      // than buying another per-host budget for a missing AP count.
      const publicStatusList = outsideList(userAgent, profileScreen,
        // Mastodon allows 300 requests in five minutes. All replicas together stay below that.
        (host) => boundedQueue.checkDomainRateLimit(`bridged-lists:${host}`, 50, 60), logger);
      const bridgedReactions = new BridgedReactions({
        appView: discoveryAppView(process.env, userAgent),
        getList: publicStatusList,
        cache: remoteFetchCacheRedis as any,
        onError: (error) => logger.warn("bridged reactions: could not be read", { error: error instanceof Error ? error.message : String(error) }),
      });
      countsRefresh = new CountsRefresh({
        // Allowances of their own, so pages being shown can't use up what a new like is read with.
        ownAp: createSidecarRemoteFetchService({
          rateLimitPrefix: "shown-counts-own", perDomainPerMinute: 240, maxBytes: 4 * 1024 * 1024, timeoutMs: 5000, screenAuthors: false,
        }),
        ap: createSidecarRemoteFetchService({
          rateLimitPrefix: "shown-counts", perDomainPerMinute: 60, maxBytes: 1024 * 1024, timeoutMs: 5000, screenAuthors: false,
        }),
        redis: remoteFetchCacheRedis as any,
        originals: oldPostOriginals,
        isOurs,
        statusGet: publicStatusList,
        bridged: { copies: bridgedCopies, reactions: bridgedReactions },
        pass: async (post, counts, original) => (await inboundWorker?.passOwnPost(post, counts, { onlyIfKnown: true, ...(original ? { original } : {}) })) ?? false,
        gone: async (uri) => { await inboundWorker?.passGone(uri); },
        logger,
      });
      try {
        const accountOf = async (webId: string) =>
          (await identityRepo?.getByWebId(webId)) ?? (await identityRepo?.getByActivityPubActorUri(webId)) ?? null;
        // Read side of the pack index the search indexer keeps (same Valkey).
        const packIndex = /^(false|off|0|no)$/i.test(process.env["DISCOVERY_PACK_INDEX"] ?? "")
          ? null
          : new PackIndex(remoteFetchCacheRedis as any);
        unaddressedPacks = packIndex && new UnaddressedPacks({
          ap: createSidecarRemoteFetchService({
            rateLimitPrefix: "unaddressed-packs", perDomainPerMinute: 30, maxBytes: 512 * 1024, timeoutMs: 5000,
          }),
          index: packIndex,
          cache: remoteFetchCacheRedis as any,
        });
        suggestions = createDiscovery({
          authorChoice,
          content: openSearchReader as any,
          ap: createSidecarRemoteFetchService({
            rateLimitPrefix: "discovery",
            // Checking one account takes about three reads, and a search can find a dozen on one large server.
            perDomainPerMinute: 90,
            maxBytes: 512 * 1024,
            timeoutMs: 5000,
          }),
          followsAp: createSidecarRemoteFetchService({
            rateLimitPrefix: "discovery-follows",
            perDomainPerMinute: 30,
            maxBytes: 512 * 1024,
            timeoutMs: 5000,
          }),
          podcastsAp: createSidecarRemoteFetchService({
            rateLimitPrefix: "discovery-podcasts",
            // One Castopod server can have thirty shows, and a read may be signed twice.
            perDomainPerMinute: 90,
            maxBytes: 512 * 1024,
            timeoutMs: 5000,
          }),
          creatorsAp: createSidecarRemoteFetchService({
            // Two dozen starter kits and two profiles for each place at most (MAX_CREATORS), all on one server, once a day.
            rateLimitPrefix: "loops-creators", perDomainPerMinute: 240, maxBytes: 512 * 1024, timeoutMs: 5000,
          }),
          cache: remoteFetchCacheRedis as any,
          relayTags: new RelayTagCounts(remoteFetchCacheRedis as any),
          relayPosts: new RelayPostCounts(remoteFetchCacheRedis as any),
          likedTogether: new LikedTogether(remoteFetchCacheRedis as any),
          reactedPosts: reactedPosts && {
            posts: reactedPosts,
            ap: countsAp,
          },
          bridgedCopies,
          ownLinks,
          isOurs,
          relayTagPosts: new RelayTagPosts(remoteFetchCacheRedis as any),
          relayLinks: new RelayLinkCounts(remoteFetchCacheRedis as any),
          relayLinkPosts: new RelayTagPosts(remoteFetchCacheRedis as any, { by: POSTS_BY_PAGE }),
          relayFeeds: new RelayFeedCounts(remoteFetchCacheRedis as any),
          ownFeeds: new OwnFeeds(remoteFetchCacheRedis as any),
          isOurAccount: async (did) => {
            const binding = await identityRepo?.getByAtprotoDid(did);
            return Boolean(binding && binding.atprotoSource !== "external");
          },
          // A feed that picks posts for its reader is asked as that account, once they said it may know them.
          readAsViewer: async (webId, nsid, params) => {
            const binding = await accountOf(webId);
            return atAppViewProxy && binding ? readAppViewAs(atAppViewProxy, binding, nsid, params) : null;
          },
          sendFeedback: async (webId, service, body) => {
            const binding = await accountOf(webId);
            return atAppViewProxy && binding ? sendFeedInteractionsAs(atAppViewProxy, binding, service, body) : null;
          },
          tagPostsRedis: remoteFetchCacheRedis as any,
          // A popular post is read from its author's own server, then goes to search and the app like any other.
          bringPost: async ({ protocol, uri }) => protocol === "at" ? atPostReader?.readPost(uri)
            : ownPosts && isOurs(uri) ? ownPosts.bring(uri) : inboundWorker?.readPost(uri),
          hasPost: async ({ protocol, uri }) => (await (protocol === "at" ? atPostReader?.passedOn(uri) : inboundWorker?.passedOn(uri))) ?? false,
          userAgent,
          profileScreen,
          bridgedReactions,
          packIndex,
          logger,
        });
        // Starter kits and collections nobody announces, by the links people share (DISCOVERY_PACK_LINKS=false: none).
        if (packIndex && !/^(false|off|0|no)$/i.test(process.env["DISCOVERY_PACK_LINKS"] ?? "")) {
          packLinks = new PackLinks({
            ap: createSidecarRemoteFetchService({
              rateLimitPrefix: "pack-links", perDomainPerMinute: 20, maxBytes: 512 * 1024, timeoutMs: 5000,
            }),
            index: packIndex,
            cache: remoteFetchCacheRedis as any,
            kits: suggestions.kits,
            logger: { warn: (message, meta) => logger.warn(meta || {}, message), info: (message, meta) => logger.info(meta || {}, message) },
          });
          packLinks.start();
        }
      } catch (error) {
        logger.error("Discovery suggestions are off: setup failed", { error: error instanceof Error ? error.message : String(error) });
      }
      // The directory of feeds takes a while to build the first time, so it is built before anyone asks.
      void suggestions?.feeds?.warm();
      suggestions?.clipVideos?.start();
      loopsCreators = suggestions?.loopsCreators ?? null;
      registerDiscoveryRoutes(app, {
        sidecarToken: config.sidecarToken,
        followedTags,
        onFollowedTagsChanged: () => apRelaySubscriptionService?.requestPass(),
        suggestions,
        logger,
      });
    }

    // A thread someone opened in an app: read again from its origin (replies and counts).
    registerConversationRefreshRoute(app, {
      token: config.sidecarToken,
      refresh: (postId) => {
        if (!postId.startsWith("at://")) {
          if (broughtThreads && isOurs(postId)) void broughtThreads.open(postId);
          return inboundWorker?.refreshConversation(postId) ?? "unavailable";
        }
        if (parseAtUri(postId)?.collection !== POST_COLLECTION) return "invalid";
        if (!atPostReader) return "unavailable";
        void atPostReader.open(postId).then((read) => { if (read === null) void conversationRecheck?.scheduleSoon("at", postId); });
        return "started";
      },
    });

    // Posts an app shows whose counts it read a while ago.
    registerCountsRefreshRoute(app, { token: config.sidecarToken, ask: countsRefresh && ((uris) => countsRefresh!.ask(uris)) });

    // Whom the people here follow, for an app that keeps those people's posts longer.
    const followsPodUrl = process.env["ACTIVITYPODS_URL"];
    const followsPodToken = process.env["ACTIVITYPODS_TOKEN"];
    const followsClient = followsPodUrl && followsPodToken
      ? new FollowersSyncActivityPodsClient({ activityPodsUrl: followsPodUrl, activityPodsToken: followsPodToken })
      : null;
    registerFollowedActorsRoute(app, { token: config.sidecarToken, read: followsClient && ((after) => followsClient.getFollowedActors(after)) });

    const enableFep3ab2Streaming = (process.env["ENABLE_FEP_3AB2_STREAMING"] ?? "true") !== "false";
    if (enableFep3ab2Streaming) {
      const activityPodsBaseUrl = process.env["ACTIVITYPODS_URL"] || "";
      const activityPodsToken = process.env["ACTIVITYPODS_TOKEN"] || "";
      const ticketSecret = process.env["FEP_3AB2_TICKET_SECRET"] || config.sidecarToken;
      if (activityPodsBaseUrl && activityPodsToken && ticketSecret) {
        const allowedOrigins = String(process.env["FEP_3AB2_ALLOWED_ORIGINS"] || "")
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean);
        const sameSiteRaw = String(process.env["FEP_3AB2_COOKIE_SAMESITE"] || "Lax").trim();
        const cookieSameSite = sameSiteRaw === "Strict" || sameSiteRaw === "None" ? sameSiteRaw : "Lax";
        fep3ab2Runtime = new Fep3ab2Runtime({
          app,
          streamSubscriptionService: streamSubscriptionService ?? undefined,
          redisUrl: process.env["REDIS_URL"] ?? "redis://localhost:6379",
          activityPodsBaseUrl,
          activityPodsToken,
          ticketSecret,
          publicBaseUrl: process.env["FEP_3AB2_PUBLIC_BASE_URL"],
          allowedOrigins,
          ticketTtlSec: Number.parseInt(process.env["FEP_3AB2_TICKET_TTL_SEC"] || "900", 10),
          heartbeatIntervalMs: Number.parseInt(process.env["FEP_3AB2_HEARTBEAT_INTERVAL_MS"] || "20000", 10),
          cookieName: process.env["FEP_3AB2_COOKIE_NAME"] || "ap_stream_ticket",
          cookiePath: process.env["FEP_3AB2_COOKIE_PATH"] || "/streaming",
          cookieSameSite,
          cookieSecure: process.env["FEP_3AB2_COOKIE_SECURE"] === "false" ? false : undefined,
          cookieDomain: process.env["FEP_3AB2_COOKIE_DOMAIN"] || undefined,
          prefix: process.env["FEP_3AB2_REDIS_PREFIX"] || "fep3ab2",
          privateRealtimeChannel:
            process.env["FEP_3AB2_PRIVATE_REALTIME_CHANNEL"] || "fep3ab2:private-events",
          replayTtlSec: Number.parseInt(process.env["FEP_3AB2_REPLAY_TTL_SEC"] || "900", 10),
          replayMaxEvents: Number.parseInt(process.env["FEP_3AB2_REPLAY_MAX_EVENTS"] || "500", 10),
          replayMaxIndexSize: Number.parseInt(process.env["FEP_3AB2_REPLAY_MAX_INDEX_SIZE"] || "10000", 10),
          maxPendingReplayPublishes:
            Number.parseInt(process.env["FEP_3AB2_MAX_PENDING_REPLAY_PUBLISHES"] || "2048", 10),
          maxStreamBufferBytes:
            Number.parseInt(process.env["FEP_3AB2_MAX_STREAM_BUFFER_BYTES"] || "1048576", 10),
          accountEvents: AccountEventsToMemory.from(resolveMemoryAtWebhookConfig(process.env), process.env, logger) ?? undefined,
        });
        await fep3ab2Runtime.start();
      } else {
        logger.warn(
          "FEP-3ab2 streaming routes were not started because ACTIVITYPODS_URL or ACTIVITYPODS_TOKEN is missing",
        );
      }
    }

    if (config.enableMrfAdminApi || config.enableMrfPolicyRuntime) {
      const registration = await registerMrfAdminIntegration({
        app,
        logger,
        enabled: true,
        registerAdminRoutes: config.enableMrfAdminApi,
        bootstrapProfile: config.mrfBootstrapProfile,
        adminToken: config.mrfAdminToken,
        storeMode: config.mrfAdminStore,
        redisUrl: process.env["REDIS_URL"] ?? "redis://localhost:6379",
        redisPrefix: config.mrfAdminRedisPrefix,
      });
      mrfAdminRedisClient = registration.redisClient;
      mrfAdminStore = registration.store;
    }

    // Server-wide domain blocks, read by the Pod provider (starter packs drop accounts on blocked domains).
    if (config.sidecarToken) {
      registerServerDomainBlockRoute(app, { sidecarToken: config.sidecarToken, getStore: () => mrfAdminStore, logger });
      listsInForce = new ListsInForce({
        blocks: () => federationBlockService,
        words: () => (contentTermScreen ??= startContentTermScreen()),
        store: () => mrfAdminStore,
        logger,
      });
      registerListsInForceRoute(app, { sidecarToken: config.sidecarToken, lists: listsInForce });
      listsInForce.start();
      // What another server delivers straight to a Pod gets the checks of the inbound worker.
      if (inboundWorker) {
        const worker = inboundWorker;
        registerInboundScreenRoute(app, {
          sidecarToken: config.sidecarToken,
          screen: (activity, actorUri, requestId) => worker.screenDelivered(activity, actorUri, requestId),
          logger,
        });
      }
      // Starter packs written to the curator's own ATProto repo (list, list items, starterpack), called by the Pod
      // provider. ENABLE_STARTER_PACK_ATPROTO_SYNC=false answers every pack "skipped".
      registerStarterPackAtSyncRoute(app, {
        sidecarToken: config.sidecarToken,
        enabled: process.env["ENABLE_STARTER_PACK_ATPROTO_SYNC"] !== "false",
        atprotoEnabled: config.enableXrpcServer,
        getSync: () => starterPackAtSync,
        logger: {
          warn: (message, meta) => logger.warn(meta || {}, message),
          error: (message, meta) => logger.error(meta || {}, message),
        },
      });
      // An owner's moderation lists (named mute / block lists in their Pod) written to their own ATProto repo
      // (list + list items, purpose modlist), called by the Pod provider. ENABLE_MODERATION_LIST_ATPROTO_SYNC=false
      // answers every list "skipped".
      registerModerationListAtSyncRoute(app, {
        sidecarToken: config.sidecarToken,
        enabled: process.env["ENABLE_MODERATION_LIST_ATPROTO_SYNC"] !== "false",
        atprotoEnabled: config.enableXrpcServer,
        getSync: () => moderationListAtSync,
        logger: {
          warn: (message, meta) => logger.warn(meta || {}, message),
          error: (message, meta) => logger.error(meta || {}, message),
        },
      });
      // Bluesky chat for an account's ActivityPods apps, called by the Pod provider once it has checked the app's
      // Chat permission (AT_CHAT_PROXY_ENABLED=false turns chat off here too).
      registerAtChatInternalRoute(app, {
        sidecarToken: config.sidecarToken,
        getChatProxy: () => atChatProxy,
        // An ActivityPods account's WebID is its actor URI; either finds its binding.
        getIdentity: async (webId) =>
          identityRepo
            ? (await identityRepo.getByWebId(webId)) ?? (await identityRepo.getByActivityPubActorUri(webId))
            : null,
      });
      // Other people's starter packs and collections, read from their origin (called by the Memory API).
      registerReferenceListOptOutRoute(app, {
        sidecarToken: config.sidecarToken,
        getOptOut: () => referenceListOptOut,
        logger: { warn: (message, meta) => logger.warn(meta || {}, message) },
      });
      const packAppView = discoveryAppView(process.env, process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)");
      registerRemoteStarterPackRoute(app, {
        sidecarToken: config.sidecarToken,
        getOriginals: () => originalAccounts,
        getReader: () => {
          const at = remotePackAt;
          const apFetch = remotePackApFetch;
          if (!remotePackCache || (!at && !apFetch)) return null;
          return new RemoteStarterPackReader({
            cache: remotePackCache,
            // Blocks and subject rules as they stand now, applied to every answer (a remembered one included).
            screen: {
              isDomainBlocked: (host) => isExcludedFromDiscovery(host)
                ? Promise.resolve(true)
                : queue ? queue.isDomainBlocked(host) : Promise.resolve(false),
              isSubjectRefused: async ({ url, actorUri, originHost }) => {
                const decision = await evaluateActivityPubSubjectPolicy(mrfAdminStore, {
                  activityId: url,
                  actorUri,
                  actorWebId: actorUri,
                  originHost,
                });
                return decision?.appliedAction === "reject" || decision?.appliedAction === "filter";
              },
            },
            ...(apFetch ? { apFetch } : {}),
            ...(at ? {
              fetchProvenRecord: (did: string, collection: string, rkey: string) => at.fetchProvenRecord(did, collection, rkey),
              listOriginRecords: (did: string, collection: string, options: { cursor?: string; limit?: number }) =>
                at.listOriginRecords(did, collection, options),
              appView: packAppView,
            } : {}),
            ...(packHandleResolver ? { resolveHandle: packHandleResolver } : {}),
            shortLink: blueskyShortLink(process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)"),
            ...(originalAccounts ? { originals: originalAccounts.originals.bind(originalAccounts) } : {}),
            logger: { warn: (message, meta) => logger.warn(meta || {}, message) },
          });
        },
        logger: {
          warn: (message, meta) => logger.warn(meta || {}, message),
          error: (message, meta) => logger.error(meta || {}, message),
        },
      });
      // Labeler labels and label definitions for apps (Memory, Paper): Bluesky and Blacksky by default,
      // or the labelers the app names. Self-labels come from the search index's copy of the record.
      try {
        const labelDocuments = new OpenSearchDocumentStore(openSearchReader as any, { requestTimeoutMs: 800 });
        const labelerRepoReader = new HttpAtRemoteRepoReader({
          resolvePdsEndpoint: async (did) => feedAtMediaResolvers.pdsEndpoint?.(did) ?? null,
          timeoutMs: 3_000,
          maxResponseBytes: 256 * 1024,
        });
        registerAppLabelRoutes(app, {
          sidecarToken: config.sidecarToken,
          defaultLabelers: resolveDefaultAtLabelers(process.env["AT_DEFAULT_LABELER_DIDS"]),
          lookup: new AppLabelLookup({
            readSelfLabels: async (recordUris) => {
              const docs = await labelDocuments.fetchByIdentifiers({
                stableIds: new Set(), canonicalUris: new Set(), activityPubObjectIds: new Set(), atUris: new Set(recordUris),
              });
              const out = new Map<string, { selfLabels: string[]; cid: string | null }>();
              for (const doc of docs) {
                const uri = doc.isDeleted === false ? doc.at?.uri : undefined;
                if (typeof uri !== "string" || !recordUris.includes(uri)) continue;
                // The indexed version's CID goes with its labels, so a CID-pinned subject only
                // takes labels from that same version.
                const cid = typeof doc.at?.cid === "string" && doc.at.cid.length > 0 ? doc.at.cid : null;
                out.set(uri, { selfLabels: doc.sourceSafety?.selfLabels ?? [], cid });
              }
              return out;
            },
          }),
          definitions: new LabelerDefinitionsReader({
            getRecord: (did, collection, rkey) => labelerRepoReader.getRecord(did, collection, rkey),
            // Below the repo reader's in-flight cap, so up to 20 uncached labelers queue here
            // instead of being refused there (and wrongly backed off).
            maxConcurrentReads: labelerReadConcurrencyFor(labelerRepoReader.maxRequestsInFlight),
          }),
          logger: { error: (message, meta) => logger.error(meta || {}, message) },
        });
      } catch (error) {
        logger.error({ error: error instanceof Error ? error.message : String(error) }, "App label routes are off: setup failed");
      }
    }

    // Domain reputation admin routes — registered independently of MRF admin so
    // the domain blocklist is always manageable even when MRF is in dry-run mode.
    if (config.mrfAdminToken && domainReputationStore) {
      registerSpamDomainAdminRoutes(app, domainReputationStore, config.mrfAdminToken);
    }

    // Public streams other apps and servers subscribe to, by protocol (GET /streams/v1).
    try {
      publicStreams = startPublicStreams({
        app,
        redisUrl: process.env["REDIS_URL"] ?? "redis://localhost:6379",
        brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092").split(",").map((b) => b.trim()).filter(Boolean),
        topics: {
          "ap.firehose": process.env["FIREHOSE_TOPIC"] || process.env["REDPANDA_FIREHOSE_TOPIC"] || "ap.firehose.v1",
          "ap.tombstones": process.env["TOMBSTONE_TOPIC"] || process.env["REDPANDA_TOMBSTONE_TOPIC"] || "ap.tombstones.v1",
          "at.commit": config.protocolBridgeAtCommitTopic,
          "at.ingress": config.protocolBridgeAtVerifiedIngressTopic,
          canonical: config.canonicalTopic,
        },
        adminToken: config.mrfAdminToken,
        sidecarToken: config.sidecarToken,
      });
    } catch (error) {
      logger.error({ error: error instanceof Error ? error.message : String(error) }, "[PublicStreams] Setup failed; public streams are off");
    }

    // Server block-list admin routes (status, report, refresh, held for review, allow list, manual blocks).
    if (config.mrfAdminToken && federationBlockService) {
      registerFederationBlockAdminRoutes(app, { service: federationBlockService, adminToken: config.mrfAdminToken });
    }

    // How much data this server exchanges with other servers and apps, for the provider's Bandwidth card.
    if (federationTraffic) {
      const meter = federationTraffic;
      meter.watch(app.server);
      app.get("/internal/admin/traffic", async (request, reply) => {
        reply.header("cache-control", "no-store");
        if (!hasAdminToken(request, config.mrfAdminToken)) return reply.code(401).send({ error: "Unauthorized" });
        return { traffic: await meter.read() };
      });
    }

    // Whose uploads the files on the CDN are. ATProto starts later, so the route reads it when called.
    registerBlobHolderAdminRoute(app, {
      source: () => blobHolderSource,
      isAuthorized: (request) => hasAdminToken(request, config.mrfAdminToken),
    });

    // Content-term report (what each term caught or would catch). The screen may start later (ATProto
    // ingestion without the ActivityPub workers), so the route reads it when called.
    if (config.mrfAdminToken) {
      registerContentTermAdminRoutes(app, { screen: () => contentTermScreen, adminToken: config.mrfAdminToken });
    }

    // Keyword rules admin routes — CRUD over the keyword-filter module's rules list.
    if (config.mrfAdminToken && mrfAdminStore) {
      registerKeywordRulesAdminRoutes(app, mrfAdminStore, config.mrfAdminToken);
    }

    // Raw (sidecar-native) inbox ingress: verifies the HTTP Signature (RFC 9421
    // or draft-cavage) before answering, so a sender whose delivery fails
    // verification hears 401 and one we could not judge hears 503 and retries.
    const ingressKeyDocumentLoader = queue
      ? new InboundKeyDocumentLoader({
          cache: {
            get: (url) => queue!.getCachedActorDoc(url),
            set: (url, document, ttlSeconds) => queue!.cacheActorDoc(url, document, ttlSeconds),
          },
          userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/1.0 (ActivityPods)",
          // The sender is waiting on this answer: keep the key fetch well
          // inside common delivery timeouts (Mastodon allows ~10 s).
          timeoutMs: Math.min(
            lenientPositiveInt(process.env["REQUEST_TIMEOUT_MS"], 30_000),
            INGRESS_KEY_FETCH_TIMEOUT_MS,
          ),
          maxResponseBytes: 1024 * 1024,
          // One fetch, redirects and a slow body included, stays inside the sender's wait.
          totalTimeoutMs: INGRESS_KEY_FETCH_TIMEOUT_MS,
          cacheTtlMs: lenientPositiveInt(process.env["ACTOR_CACHE_TTL_MS"], 3_600_000),
          signer: signInboundKeyFetch,
          instanceActorUri: inboundKeyFetchInstanceActorUri,
        })
      : null;
    const ingressVerifier = config.inboundVerifyBeforeAccept && ingressKeyDocumentLoader
      ? new InboundIngressVerifier({
          loader: ingressKeyDocumentLoader,
          timeWindowMs: lenientPositiveInt(process.env["INBOUND_SIGNATURE_TIME_WINDOW_MS"], 3_600_000),
          maxInFlight: lenientPositiveInt(process.env["INBOUND_VERIFY_MAX_IN_FLIGHT"], 128),
          deadlineMs: lenientPositiveInt(process.env["INBOUND_VERIFY_DEADLINE_MS"], DEFAULT_VERIFY_DEADLINE_MS),
          activityPodsUrl: process.env["ACTIVITYPODS_URL"] || "http://localhost:3000",
          localActorOrigins: localActorOriginsFromEnv(process.env),
          ...(config.domain ? { domain: config.domain } : {}),
        })
      : null;
    if (!config.inboundVerifyBeforeAccept) {
      logger.warn("INBOUND_VERIFY_BEFORE_ACCEPT=false: raw inbox deliveries are accepted before their signature is checked");
    }
    const enqueueRawInboundRequest = createRawInboundIngressHandler({
      getQueue: () => queue,
      verifier: ingressVerifier,
      sendQueueCapacityResponse,
    });

    const enqueueVerifiedBenchmarkInboundRequest = async (
      request: FastifyRequest,
      reply: FastifyReply,
      path: string,
    ): Promise<void> => {
      const locale = resolveLocale(request.headers["accept-language"]);
      if (!queue) {
        reply.status(503).send({
          error: "Service unavailable",
          message: translateLocale(locale, "common.serviceUnavailable"),
        });
        return;
      }

      const authHeader = (request.headers["authorization"] as string) || "";
      if (!bearerTokenMatches(authHeader, config.sidecarToken)) {
        reply.status(401).send({
          error: "Unauthorized",
          message: translateLocale(locale, "common.unauthorized"),
        });
        return;
      }

      let activity: Record<string, unknown>;
      let serializedBody: string;
      if (typeof request.body === "string") {
        try {
          activity = JSON.parse(request.body) as Record<string, unknown>;
          serializedBody = request.body;
        } catch {
          reply.status(400).send({
            error: "Invalid JSON body",
            message: translateLocale(locale, "common.invalidJsonBody"),
          });
          return;
        }
      } else if (request.body && typeof request.body === "object" && !Array.isArray(request.body)) {
        activity = request.body as Record<string, unknown>;
        serializedBody = JSON.stringify(activity);
      } else {
        reply.status(400).send({
          error: "Invalid JSON body",
          message: translateLocale(locale, "common.invalidJsonBody"),
        });
        return;
      }

      const verifiedActorUri = typeof activity["actor"] === "string" ? activity["actor"] : null;
      if (!verifiedActorUri) {
        reply.status(400).send({
          error: "Missing string actor field",
          message: translateLocale(locale, "common.missingStringActorField"),
        });
        return;
      }

      const envelope = createVerifiedInboundEnvelope({
        path,
        body: serializedBody,
        remoteIp: request.ip,
        verifiedActorUri,
        headers: {
          "x-sidecar-benchmark": "1",
        },
      });

      await queue.enqueueInbound(envelope);
      reply.status(202).send({ accepted: true, envelopeId: envelope.envelopeId });
    };

    const isAuthorizedSidecarInternalRequest = (request: FastifyRequest): boolean => {
      const authHeader = (request.headers["authorization"] as string) || "";
      return bearerTokenMatches(authHeader, config.sidecarToken);
    };

    if (config.enableApInteropMediaFixtures) {
      app.route({
        method: ["GET", "HEAD"],
        url: "/interop-fixtures/:fixtureName",
        handler: async (request, reply) => {
          const { fixtureName } = request.params as { fixtureName: string };
          const response = resolveApInteropMediaFixtureResponse(
            fixtureName,
            typeof request.headers.range === "string" ? request.headers.range : undefined,
          );
          if (!response) {
            const locale = resolveLocale(request.headers["accept-language"]);
            reply.status(404).send({
              error: "Not Found",
              message: translateLocale(locale, "common.notFound"),
            });
            return;
          }

          recordApInteropMediaFixtureAccess(fixtureName, {
            method: request.method,
            receivedAt: Date.now(),
            userAgent: typeof request.headers["user-agent"] === "string"
              ? request.headers["user-agent"]
              : undefined,
            remoteAddress: typeof request.headers["x-forwarded-for"] === "string"
              ? request.headers["x-forwarded-for"]
              : request.ip,
            range: typeof request.headers.range === "string" ? request.headers.range : undefined,
            accept: typeof request.headers.accept === "string" ? request.headers.accept : undefined,
          });

          for (const [headerName, headerValue] of Object.entries(response.headers)) {
            reply.header(headerName, headerValue);
          }
          reply.status(response.statusCode);
          reply.send(request.method === "HEAD" ? undefined : response.body);
        },
      });

      app.get("/internal/interop/fixtures/:fixtureName/accesses", async (request, reply) => {
        const locale = resolveLocale(request.headers["accept-language"]);
        if (!isAuthorizedSidecarInternalRequest(request)) {
          reply.status(401).send({
            error: "Unauthorized",
            message: translateLocale(locale, "common.unauthorized"),
          });
          return;
        }

        const { fixtureName } = request.params as { fixtureName: string };
        const accesses = listApInteropMediaFixtureAccesses(fixtureName);
        reply.send({
          fixtureName,
          count: accesses.length,
          accesses,
        });
      });

      app.delete("/internal/interop/fixtures/:fixtureName/accesses", async (request, reply) => {
        const locale = resolveLocale(request.headers["accept-language"]);
        if (!isAuthorizedSidecarInternalRequest(request)) {
          reply.status(401).send({
            error: "Unauthorized",
            message: translateLocale(locale, "common.unauthorized"),
          });
          return;
        }

        const { fixtureName } = request.params as { fixtureName: string };
        resetApInteropMediaFixtureAccesses(fixtureName);
        reply.status(204).send();
      });
    }

    // Shared inbox uses Fedify as the primary verifier/router when enabled.
    // Actor-specific inboxes stay on the sidecar-native verifier so the sidecar
    // never needs local private keys to satisfy Fedify's authenticated
    // document-loading path.
    if (!fedifyAdapter) {
      app.post("/inbox", async (request, reply) => {
        await enqueueRawInboundRequest(request, reply, "/inbox");
      });
    }

    // /sharedInbox is another name for the provider's shared inbox. It is queued
    // under its own path because the sender signed "(request-target): post
    // /sharedInbox"; verifying it as "/inbox" would refuse every copy. The
    // inbound worker passes it to ActivityPods as the shared inbox (/inbox),
    // which works out which Pods it is for. This route is unconditional: when
    // Fedify is active it handles "/inbox" directly; "/sharedInbox" goes through
    // the sidecar-native raw path, which verifies the signature itself.
    app.post("/sharedInbox", async (request, reply) => {
      await enqueueRawInboundRequest(request, reply, "/sharedInbox");
    });

    app.post("/users/:username/inbox", async (request, reply) => {
      const { username } = request.params as { username: string };
      await enqueueRawInboundRequest(request, reply, `/users/${username}/inbox`);
    });

    // Internal benchmark-only ingress that enqueues a trusted envelope while
    // preserving the downstream target inbox path for ActivityPods forwarding.
    app.post("/internal/bench/users/:username/inbox", async (request, reply) => {
      const { username } = request.params as { username: string };
      await enqueueVerifiedBenchmarkInboundRequest(
        request,
        reply,
        `/users/${username}/inbox`,
      );
    });

    app.post("/internal/bench/:username/inbox", async (request, reply) => {
      const { username } = request.params as { username: string };
      await enqueueVerifiedBenchmarkInboundRequest(
        request,
        reply,
        `/${username}/inbox`,
      );
    });

    // What someone has up in Stories now, for their profile. The Pod asks.
    app.post("/internal/stories/of", async (request, reply) => {
      if (!bearerTokenMatches(request.headers["authorization"], config.sidecarToken)) return reply.status(401).send({ error: "unauthorized" });
      let did: unknown;
      try {
        did = ((typeof request.body === "string" ? JSON.parse(request.body) : request.body) as { did?: unknown } | null)?.did;
      } catch {
        did = null;
      }
      if (typeof did !== "string" || !/^did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253})$/u.test(did)) {
        return reply.status(400).send({ error: "invalid-request" });
      }
      const found = await stories?.ofAccount(did);
      return found ? reply.send({ stories: found }) : reply.status(503).send({ error: "unavailable" });
    });

    // ── Provider actor well-known paths ────────────────────────────────────────
    // Registered BEFORE the legacy /:username/inbox wildcard so that the literal
    // /actor path is not accidentally captured by that wildcard.
    if (config.enableProviderActor) {
      // GET /actor — Mastodon instance-actor compatibility alias.
      // Served directly (not via redirect) so strict AP implementations that
      // do not follow redirects on actor fetches still receive the document.
      // The actor id field always points to the canonical /users/provider URI.
      // When Fedify is not active, fall back to a 301 redirect (same semantics
      // as before; the adapter is always present in production when the provider
      // actor is enabled, because enableProviderActor requires either
      // ENABLE_MODERATION_BRIDGE_API or ENABLE_MRF_ADMIN_API which in turn
      // require the Fedify runtime).
      if (fedifyAdapter) {
        registerFedifyActorAlias(app, fedifyAdapter, "/actor", `/users/${PROVIDER_ACTOR_IDENTIFIER}`);
      } else {
        app.get("/actor", async (_request, reply) => {
          reply.redirect(`/users/${PROVIDER_ACTOR_IDENTIFIER}`, 301);
        });
      }

      // POST /actor/inbox — explicit route for POST /actor/inbox.
      // Some servers may construct the inbox URL from /actor directly rather
      // than following the canonical /users/provider document.  Normalises to
      // /actor/inbox in the queue so the inbound worker can classify it via
      // PROVIDER_ACTOR_INBOX_PATHS.
      app.post("/actor/inbox", async (request, reply) => {
        await enqueueRawInboundRequest(request, reply, "/actor/inbox");
      });
    }
    // ───────────────────────────────────────────────────────────────────────────

    // Legacy compatibility alias. Canonical actor documents advertise
    // /users/:identifier/inbox, but we keep this fallback route to avoid
    // breaking older callers during the Fedify ingress migration.
    app.post("/:username/inbox", async (request, reply) => {
      const { username } = request.params as { username: string };
      await enqueueRawInboundRequest(request, reply, `/${username}/inbox`);
    });

    // Native rollback observation webhook — durable indexing/event-log only.
    // It accepts no delivery targets and marks the resulting durable intent so
    // OutboxIntentWorker returns before any recipient normalization or fan-out.
    app.post("/webhook/outbox-observation", async (request, reply) => {
      const authHeader = (request.headers["authorization"] as string) || "";
      if (!bearerTokenMatches(authHeader, config.sidecarToken)) {
        reply.status(401).send({ error: "Unauthorized" });
        return;
      }

      let body: Record<string, unknown> | null = null;
      if (typeof request.body === "string") {
        try {
          const parsed = JSON.parse(request.body) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          }
        } catch {
          body = null;
        }
      } else if (request.body && typeof request.body === "object" && !Array.isArray(request.body)) {
        body = request.body as Record<string, unknown>;
      }

      const actorUri = body?.["actorUri"];
      const activity = body?.["activity"];
      if (
        typeof actorUri !== "string"
        || actorUri.trim().length === 0
        || actorUri !== actorUri.trim()
        || !activity
        || typeof activity !== "object"
        || Array.isArray(activity)
        || (body && (Object.hasOwn(body, "remoteTargets") || Object.hasOwn(body, "deliveryTargets")))
      ) {
        reply.status(400).send({ error: "Bad Request" });
        return;
      }

      const eventIdHeader = request.headers["x-event-id"];
      const eventSchemaHeader = request.headers["x-event-schema"];
      if (
        typeof eventIdHeader !== "string"
        || eventIdHeader.trim().length === 0
        || eventIdHeader !== eventIdHeader.trim()
        || eventIdHeader.length > 256
        || eventSchemaHeader !== "ap.outbox.committed.v1"
      ) {
        reply.status(400).send({
          error: "Observation identity is missing or invalid",
          code: "OUTBOX_OBSERVATION_IDENTITY_INVALID",
        });
        return;
      }

      if (!queue || !config.enableOutboxWebhookAdmission) {
        reply.status(503).send({ error: "Service unavailable" });
        return;
      }

      const bodyRecord = body as Record<string, unknown>;
      const activityRecord = activity as Record<string, unknown>;
      const activityIdValue = bodyRecord["activityId"];
      const activityId = typeof activityIdValue === "string" && activityIdValue.trim().length > 0
        ? activityIdValue
        : typeof activityRecord["id"] === "string" && activityRecord["id"].trim().length > 0
          ? activityRecord["id"]
          : null;
      if (!activityId) {
        reply.status(400).send({
          error: "activityId is required when activity.id is not present.",
          code: "OUTBOX_OBSERVATION_ACTIVITY_ID_MISSING",
        });
        return;
      }

      const metaValue = bodyRecord["meta"];
      const normalizedMeta = metaValue && typeof metaValue === "object" && !Array.isArray(metaValue)
        ? metaValue
        : undefined;

      const outboxIntentPending = await queue.getPendingCount("outbox_intent");
      const outboxIntentLength = await queue.getStreamLength("outbox_intent");
      const backpressure = evaluateOutboundWebhookBackpressure(
        { pendingCount: outboxIntentPending, streamLength: outboxIntentLength },
        outboundWebhookBackpressureConfig,
      );
      if (backpressure.reject) {
        if (backpressure.retryAfterSeconds) {
          reply.header("retry-after", backpressure.retryAfterSeconds.toString());
        }
        reply.status(503).send({
          error: "Outbox observation queue is under backpressure",
          reason: backpressure.reason,
          retryAfterSeconds: backpressure.retryAfterSeconds,
        });
        return;
      }

      const intent = createOutboxIntent({
        intentId: `apdm-observation:${eventIdHeader}`,
        activityId,
        actorUri,
        activity: JSON.stringify(activityRecord),
        targets: [],
        ...(normalizedMeta ? { meta: normalizedMeta } : {}),
        bridgeHints: { observationOnly: true },
      });
      try {
        await queue.enqueueOutboxIntent(intent);
      } catch (error) {
        if (sendQueueCapacityResponse(reply, error)) return;
        throw error;
      }
      reply.status(202).send({
        accepted: true,
        intentId: intent.intentId,
        jobCount: 0,
        observationOnly: true,
      });
    });

    // Remote reads for ActivityPods: the pod's dereferences of remote actors,
    // objects and collections (and its /proxy endpoint) come through here, so
    // they get the egress policy, blocks, subject rules and rate limits.
    if (config.sidecarToken) {
      const remoteFetchPerDomainPerMinute = Math.max(1, Number(process.env["REMOTE_FETCH_PER_DOMAIN_PER_MINUTE"] ?? 300) || 300);
      const remoteFetchService = createSidecarRemoteFetchService({
        // Its own counter: heavy reading must not use up delivery's per-domain budget.
        rateLimitPrefix: "fetch",
        perDomainPerMinute: remoteFetchPerDomainPerMinute,
        maxBytes: Math.max(1024, Number(process.env["REMOTE_FETCH_MAX_BYTES"] ?? 1024 * 1024) || 1024 * 1024),
        timeoutMs: Math.max(1000, Number(process.env["REMOTE_FETCH_TIMEOUT_MS"] ?? 10_000) || 10_000),
      });
      const localActorOrigins = (process.env["REMOTE_FETCH_LOCAL_ACTOR_ORIGINS"] ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      remotePackApFetch = (request) => remoteFetchService.fetch(request);
      // The remote-fetch Redis is there whatever else is enabled, so ActivityPub-only deployments read packs too.
      if (remoteFetchCacheRedis) remotePackCache = remoteFetchCacheRedis as unknown as RemoteStarterPackReaderCache;
      registerRemoteFetchRoute(app, {
        service: remoteFetchService,
        token: config.sidecarToken,
        localActorOrigins: localActorOrigins.length > 0
          ? localActorOrigins
          : [process.env["ACTIVITYPODS_URL"] ?? "http://localhost:3000", `https://${config.domain}`],
      });
      // Memory keeps fediverse posts itself and asks for their media links here, whether or not feeds are on.
      registerMediaLinkRoute(app, {
        token: config.sidecarToken,
        linker: new FeedMediaLinker({
          localOrigins: [
            process.env["ACTIVITYPODS_URL"] || "",
            ...localActorOrigins,
            ...(process.env["MEDIA_PUBLIC_ORIGINS"] || "").split(","),
          ].map((value) => value.trim()).filter(Boolean),
          pipelineBaseUrl: process.env["MEDIA_PIPELINE_BLOB_BASE_URL"] || undefined,
          pipelineToken: process.env["MEDIA_PIPELINE_BLOB_TOKEN"] || undefined,
          logger: { warn: (meta, message) => logger.warn(meta, message) },
        }),
      });
    }

    // Outbound webhook — receives delivery work from ActivityPods
    app.post("/webhook/outbox", async (request, reply) => {
      const requestStartedAt = Date.now();
      const authHeader = (request.headers["authorization"] as string) || "";
      if (!bearerTokenMatches(authHeader, config.sidecarToken)) {
        promMetrics.outboundWebhookRequestsTotal.inc({ status: "unauthorized" });
        reply.status(401).send({ error: "Unauthorized" });
        return;
      }
      let body: Record<string, unknown> | null = null;
      if (typeof request.body === "string") {
        try {
          const parsed = JSON.parse(request.body) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          }
        } catch {
          body = null;
        }
      } else if (request.body && typeof request.body === "object" && !Array.isArray(request.body)) {
        body = request.body as Record<string, unknown>;
      }

      const actorUri = body?.["actorUri"];
      const activity = body?.["activity"];
      const remoteTargets = body?.["remoteTargets"];
      if (
        typeof actorUri !== "string"
        || actorUri.length === 0
        || !activity
        || typeof activity !== "object"
        || Array.isArray(activity)
        || !Array.isArray(remoteTargets)
      ) {
        promMetrics.outboundWebhookRequestsTotal.inc({ status: "invalid" });
        reply.status(400).send({ error: "Bad Request" });
        return;
      }

      const bodyRecord = body as Record<string, unknown>;
      const activityRecord = activity as Record<string, unknown>;
      const metaValue = bodyRecord["meta"];
      const normalizedMeta = metaValue && typeof metaValue === "object" && !Array.isArray(metaValue)
        ? metaValue
        : undefined;

      if (!queue || !config.enableOutboxWebhookAdmission) {
        promMetrics.outboundWebhookRequestsTotal.inc({ status: "unavailable" });
        reply.status(503).send({ error: "Service unavailable" });
        return;
      }

      try {
        // Decide shared-inbox use here, while the whole recipient set is
        // known: the durable intent keeps one target per shared inbox.
        const normalizedTargets = normalizeAndDedupeOutboundTargets(
          remoteTargets,
          { ...outboundWebhookBackpressureConfig, sharedInboxMinRecipients: outboundSharedInboxMinRecipients },
        );
        const authoritativeIntentId = validateApdmWebhookIdentity({
          normalizedTargets,
          headerIntentId: request.headers["x-apdm-intent-id"],
          meta: normalizedMeta,
        });
        promMetrics.outboundWebhookTargetCount.observe(normalizedTargets.inputTargetCount);
        if (normalizedTargets.invalidTargetCount > 0) {
          promMetrics.outboundWebhookTargetsDedupedTotal.inc(
            { reason: "invalid" },
            normalizedTargets.invalidTargetCount,
          );
        }
        if (normalizedTargets.duplicateTargetCount > 0) {
          promMetrics.outboundWebhookTargetsDedupedTotal.inc(
            { reason: "duplicate" },
            normalizedTargets.duplicateTargetCount,
          );
        }

        const activityIdValue = bodyRecord["activityId"];
        const activityId = typeof activityIdValue === "string" && activityIdValue.trim().length > 0
          ? activityIdValue
          : typeof activityRecord["id"] === "string" && activityRecord["id"].trim().length > 0
            ? activityRecord["id"]
            : null;
        if (!activityId) {
          throw new OutboundWebhookValidationError(
            "OUTBOUND_ACTIVITY_ID_MISSING",
            400,
            "activityId is required when activity.id is not present.",
          );
        }

        const [outboundPending, outboundLength, outboxIntentPending, outboxIntentLength] = await Promise.all([
          queue.getPendingCount("outbound"),
          queue.getStreamLength("outbound"),
          queue.getPendingCount("outbox_intent"),
          queue.getStreamLength("outbox_intent"),
        ]);
        const backpressure = evaluateOutboundWebhookBackpressure(
          {
            pendingCount: Math.max(outboundPending, outboxIntentPending),
            streamLength: Math.max(outboundLength, outboxIntentLength),
          },
          outboundWebhookBackpressureConfig,
        );

        if (backpressure.reject) {
          promMetrics.outboundWebhookRequestsTotal.inc({ status: "backpressure" });
          promMetrics.outboundWebhookBackpressureRejectionsTotal.inc({
            reason: backpressure.reason ?? "pending",
          });
          if (backpressure.retryAfterSeconds) {
            reply.header("retry-after", backpressure.retryAfterSeconds.toString());
          }
          reply.status(503).send({
            error: "Outbound delivery queue is under backpressure",
            reason: backpressure.reason,
            retryAfterSeconds: backpressure.retryAfterSeconds,
          });
          return;
        }

        const bridgeValue = bodyRecord["bridge"];
        const activityPubHints =
          bridgeValue && typeof bridgeValue === "object" && !Array.isArray(bridgeValue)
            ? (bridgeValue as Record<string, unknown>)["activityPubHints"]
            : undefined;
        const bridgeHints = activityPubHints && typeof activityPubHints === "object" && !Array.isArray(activityPubHints)
          ? activityPubHints as Record<string, unknown>
          : undefined;
        const intent = createOutboxIntent({
          ...(authoritativeIntentId ? { intentId: authoritativeIntentId } : {}),
          activityId,
          actorUri,
          activity: JSON.stringify(activityRecord),
          targets: normalizedTargets.targets,
          ...(normalizedMeta ? { meta: normalizedMeta } : {}),
          ...(bridgeHints ? { bridgeHints } : {}),
        });

        await queue.enqueueOutboxIntent(intent);

        const queueingLatencySeconds = (Date.now() - requestStartedAt) / 1000;
        promMetrics.outboundWebhookQueueingLatency.observe(queueingLatencySeconds);
        promMetrics.outboundWebhookRequestsTotal.inc({ status: "accepted" });

        reply.status(202).send({
          accepted: true,
          intentId: intent.intentId,
          jobCount: normalizedTargets.targets.length,
          inputTargetCount: normalizedTargets.inputTargetCount,
          duplicateTargetCount: normalizedTargets.duplicateTargetCount,
          invalidTargetCount: normalizedTargets.invalidTargetCount,
          queueingLatencyMs: Math.round(queueingLatencySeconds * 1000),
        });
      } catch (error) {
        if (error instanceof OutboundWebhookValidationError) {
          promMetrics.outboundWebhookRequestsTotal.inc({ status: "invalid" });
          reply.status(error.statusCode).send({
            error: error.message,
            code: error.code,
          });
          return;
        }
        if (isRedisStreamCapacityError(error)) {
          promMetrics.outboundWebhookRequestsTotal.inc({ status: "backpressure" });
          sendQueueCapacityResponse(reply, error);
          return;
        }
        promMetrics.outboundWebhookRequestsTotal.inc({ status: "error" });
        logger.error("Outbound webhook processing failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        const locale = resolveLocale(request.headers["accept-language"]);
        reply.status(500).send({
          error: "Internal server error",
          message: translateLocale(locale, "common.internalServerError"),
        });
      }
    });

    // -----------------------------------------------------------------------
    // Fedify 2.x HTTP routes (WebFinger, NodeInfo, actor documents)
    // Only registered when the runtime integration flag is on.
    // -----------------------------------------------------------------------
    // FEP-8fcf partial followers collection endpoint — must be registered
    // before the Fedify catch-all so it takes priority over Fedify's own
    // /users/:id/followers dispatcher.
    if (followersSyncService) {
      registerFollowersSyncRoutes(app, {
        service: followersSyncService,
        domain: config.domain,
        userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)",
        requestTimeoutMs: Number.parseInt(process.env["REQUEST_TIMEOUT_MS"] || "30000", 10),
      });
      logger.info("FEP-8fcf followers_synchronization endpoint registered");
    }

    // FEP-eb48 hashtag tag document endpoint — must be before the Fedify
    // catch-all to ensure /tags/:tag routes are handled here.
    registerHashtagRoutes(app, {
      domain: config.domain,
      searchBaseUrl: process.env["HASHTAG_SEARCH_BASE_URL"] || undefined,
    });
    logger.info("FEP-eb48 hashtag document endpoint registered (/tags/:tag)");

    // FEP-c648 blocked collection endpoint — registered before the Fedify
    // catch-all so /users/:id/blocked takes priority.
    registerBlockedCollectionRoutes(app, {
      activityPodsUrl: process.env["ACTIVITYPODS_URL"] ?? "http://activitypods:3000",
      activityPodsToken: process.env["ACTIVITYPODS_TOKEN"] ?? "",
      domain: config.domain,
      userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)",
      requestTimeoutMs: Number.parseInt(process.env["REQUEST_TIMEOUT_MS"] || "30000", 10),
    });
    logger.info("FEP-c648 blocked collection endpoint registered");

    registerMutedCollectionRoutes(app, {
      activityPodsUrl: process.env["ACTIVITYPODS_URL"] ?? "http://activitypods:3000",
      activityPodsToken: process.env["ACTIVITYPODS_TOKEN"] ?? "",
      domain: config.domain,
      userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)",
      requestTimeoutMs: Number.parseInt(process.env["REQUEST_TIMEOUT_MS"] || "30000", 10),
    });
    logger.info("Muted collection endpoint registered");

    registerKeyPackagesRoutes(app, {
      activityPodsUrl: process.env["ACTIVITYPODS_URL"] ?? "http://activitypods:3000",
      activityPodsToken: process.env["ACTIVITYPODS_TOKEN"] ?? "",
      domain: config.domain,
      userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)",
      requestTimeoutMs: Number.parseInt(process.env["REQUEST_TIMEOUT_MS"] || "30000", 10),
    });
    logger.info("AP E2EE MLS key packages endpoint registered");

    registerMlsMessagesRoutes(app, {
      activityPodsUrl: process.env["ACTIVITYPODS_URL"] ?? "http://activitypods:3000",
      activityPodsToken: process.env["ACTIVITYPODS_TOKEN"] ?? "",
      domain: config.domain,
      userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)",
      requestTimeoutMs: Number.parseInt(process.env["REQUEST_TIMEOUT_MS"] || "30000", 10),
    });
    logger.info("AP E2EE MLS messages endpoint registered");

    if (fedifyAdapter) {
      registerFedifyRoutes(app, fedifyAdapter);
      logger.info(
        "Fedify HTTP routes registered (WebFinger, NodeInfo, actor dispatch, verified inbox ingress)",
      );
    }

    // -----------------------------------------------------------------------
    // Phase 7: AT XRPC Server
    // Wire all /xrpc/* routes and the subscribeRepos WebSocket endpoint onto
    // the already-listening Fastify app.
    //
    // Hosted repositories live on the Pod repository shards (PodRepoClient):
    // commits are made and signed there, never in the sidecar.
    // -----------------------------------------------------------------------
    // atSessionSecret was resolved (fail closed) before any listener started.

    if (config.enableXrpcServer) {
      try {
        const { DefaultAtXrpcServer } = await import("./at-adapter/xrpc/AtXrpcServer.js");

        // ---- Shared Redis client for AT adapter stores ----
        const atRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
        atRedisClient = atRedis;
        atRedis.on("error", (err: Error) =>
          logger.error("AT Redis client error", { error: err.message }),
        );

        if (externalAtIngestionSource !== "disabled") {
          externalAtModeGate = new RedisExternalAtModeGate(atRedis);
          await externalAtModeGate.start(externalAtIngestionSource, () => {
            logger.error("External AT ingestion mode authority was lost");
            // The marker is no longer renewed and expires by TTL. Stop
            // external intake now; graceful shutdown may stall on other
            // services well past that TTL.
            externalAtIngestionFence.fence();
            void shutdown("external-ingestion-mode-lost");
          });
          logger.info("External AT ingestion mode admitted", {
            mode: externalAtIngestionSource,
          });
        }

        // ---- Identity binding repository ----
        identityRepo = new RedisIdentityBindingRepository(atRedis);
        const observedAtIdentityStore = new RedisObservedAtIdentityStore(atRedis);
        const observedAtIdentityResolver = new HttpAtIdentityResolver({
          timeoutMs: config.externalPdsTimeoutMs,
          maxAttempts: config.externalPdsMaxAttempts,
          failedResolutionCacheTtlMs: 60_000,
          redisCache: atRedis,
          redisCacheTtlSeconds: config.didDocCacheTtlSeconds,
        });
        feedAtMediaResolvers.pdsEndpointNow = async (did: string) => (await observedAtIdentityResolver.resolveDocument(did)).pdsEndpoint ?? null;
        feedAtMediaResolvers.pdsEndpoint = async (did: string) => (await feedAtMediaResolvers.pdsEndpointNow?.(did).catch(() => null)) ?? null;
        // Reads for other people's starter packs, from each creator's own PDS (blocked PDS hosts never contacted).
        remotePackAt = new HttpAtSyncRebuilder({
          repoRegistry: new RedisAtprotoRepoRegistry(atRedis),
          identityResolver: observedAtIdentityResolver,
          timeoutMs: config.externalPdsTimeoutMs,
          maxAttempts: config.externalPdsMaxAttempts,
          isBlockedHost: (host) => queue ? queue.isDomainBlocked(host) : Promise.resolve(false),
        });
        packHandleResolver = (handle) => observedAtIdentityResolver.resolveHandleToDid(handle);
        const atIdentityObservationService = new AtIdentityObservationService(
          observedAtIdentityStore,
          identityRepo,
          observedAtIdentityResolver,
          {
            warn: (message, meta) => logger.warn(meta || {}, message),
          },
        );

        if (config.mrfAdminToken) {
          registerAtIdentityObservabilityFastifyRoutes(app, {
            adminToken: config.mrfAdminToken,
            store: observedAtIdentityStore,
          });
        }

        // ---- Repo / alias stores ----
        const memorySamePosts = samePostsEndpoint(resolveMemoryAtWebhookConfig(process.env), process.env);
        if (memorySamePosts) {
          samePostsToMemory = new SamePostsToMemory({
            redis: atRedis,
            ...memorySamePosts,
            logger: { info: (message, meta) => logger.info(meta || {}, message), warn: (message, meta) => logger.warn(meta || {}, message) },
          });
        }
        const aliasStore   = new RedisAtAliasStore(atRedis, samePostsToMemory?.alias);
        const postLinks = new RedisPostLinkStore(atRedis, samePostsToMemory?.link);
        samePostsToMemory?.start(aliasStore, postLinks).catch((error: unknown) => logger.warn("Memory was not told about earlier posts", {
          error: error instanceof Error ? error.message : String(error),
        }));
        // Aliases written before each had a key by its record. Again after ten
        // minutes, for any a replica on the previous version wrote meanwhile.
        const indexAliasRecords = () => aliasStore.indexRecords().then(
          (added) => logger.info("ATProto aliases have their record keys", { added }),
          (error: unknown) => logger.warn("Could not give every ATProto alias its record key", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        void indexAliasRecords();
        setTimeout(() => void indexAliasRecords(), 10 * 60_000).unref();
        // Sync state of verified *remote* repositories (external ingress) only.
        // Hosted repositories keep no head here: it lives on their shard.
        const repoRegistry = new RedisAtprotoRepoRegistry(atRedis);
        remotePackCache ??= atRedis as unknown as RemoteStarterPackReaderCache;

        // ---- Handle resolution ----
        const handleResolutionReader = new DefaultHandleResolutionReader(identityRepo);

        // ---- Pod repository service ----
        // Every hosted account's ATProto repository lives on its repository
        // shard (activity-pods atproto-repo, ATPROTO_REPO_SHARDS). Commits,
        // records and CAR exports all come from there; the sidecar keeps no
        // repository state. The readiness gate fails repository reads and
        // writes closed (503) while the shards are not reachable.
        const podRepo = createPodRepoClientFromEnv(process.env, {
          logger: { warn: (message, meta) => logger.warn(meta || {}, message) },
        });
        const repoReadiness = new AtprotoRepositoryReadiness(podRepo);
        atprotoRepoReadiness = repoReadiness;
        startupTasks.push({
          name: "check ATProto repository service",
          start: async () => {
            // Reported, not fatal: ActivityPub keeps working while a shard is
            // down, and every repository read or write fails closed meanwhile.
            const readiness = await repoReadiness.check();
            if (readiness.ready) {
              logger.info({ shards: readiness.shards.map((shard) => shard.shardId) }, "ATProto repository service ready");
            } else {
              logger.warn(
                { reason: readiness.reason, shards: readiness.shards },
                "ATProto repository service not ready; repository reads and writes answer 503 until it is",
              );
            }
          },
        });

        // ---- Firehose (Phase 3) ----
        // Every subscribeRepos frame is made and numbered by the Pod sequencer
        // (ATPROTO_SEQUENCER_SHARD) and forwarded byte for byte. One tail loop
        // per process follows it and fans out to every subscriber; a cursor is
        // backfilled from the sequencer itself. While the sequencer is not
        // reachable subscribers wait (fail closed) and startup goes on.
        const sequencerClient = new PodSequencerClient({
          podRepo,
          shardId: config.atSequencerShard,
        });
        const firehoseSubscriptions = new SequencerFirehoseSubscriptionManager(sequencerClient, {
          maxConcurrentBackfills: config.atFirehoseMaxConcurrentBackfills,
          logger: {
            info: (message, meta) => logger.info(meta || {}, message),
            warn: (message, meta) => logger.warn(meta || {}, message),
          },
        });
        atFirehoseSubscriptions = firehoseSubscriptions;
        const sequencerTail = new PodSequencerTail({
          source: sequencerClient,
          onFrame: (frame) => {
            firehoseSubscriptions.publish(frame);
            // As the reference PDS: each sequenced write may ask the relays to crawl (at most every 20 minutes).
            relayCrawlRequester?.notifyOfUpdate();
          },
          onReset: (reason) => firehoseSubscriptions.reset(reason),
          logger: {
            info: (message, meta) => logger.info(meta || {}, message),
            warn: (message, meta) => logger.warn(meta || {}, message),
            error: (message, meta) => logger.error(meta || {}, message),
          },
        });
        atSequencerTail = sequencerTail;

        // ---- Session service ----
        const sessionSecret = atSessionSecret;
        const sessionEndpointEnabled = true;
        let sessionService: any = undefined;
        let accountResolverForSession: any = undefined;
        let passwordVerifierForSession: any = undefined;
        let sessionRevocationStore: SessionRevocationStore | undefined = undefined;
        let oauthTokenVerifier: OAuthAccessTokenVerifier | undefined = undefined;
        let identityBindingSyncService: HttpIdentityBindingSyncService | undefined = undefined;
        if (sessionEndpointEnabled) {
          const sessionFamilyStateStore = new RedisSessionFamilyStateStore(atRedis);
          sessionRevocationStore = new RedisSessionRevocationStore(atRedis);
          const tokenService    = new DefaultAtSessionTokenService({
            secret: sessionSecret,
            sessionStateStore: sessionFamilyStateStore,
            revocationStore: sessionRevocationStore,
          });
          identityBindingSyncService = config.atLocalFixture
            ? undefined
            : new HttpIdentityBindingSyncService({
                backendBaseUrl: process.env["ACTIVITYPODS_URL"]!,
                bearerToken: process.env["ACTIVITYPODS_TOKEN"]!,
                identityBindingRepository: identityRepo,
                logger,
              });

          if (identityBindingSyncService) {
          logger.info("AT identity sync enabled", {
              backendBaseUrl: process.env["ACTIVITYPODS_URL"],
            });
          }

          const accountResolver = new DefaultAtAccountResolver(
            identityRepo,
            identityBindingSyncService,
            logger,
          );

          // Local fixture mode: bypass ActivityPods auth (dev/test only)
          const passwordVerifier = config.atLocalFixture
            ? new LocalAtPasswordVerifier()
            : createHttpAtPasswordVerifier({
                baseUrl: process.env["ACTIVITYPODS_URL"] ?? "http://localhost:3000",
                token:   process.env["ACTIVITYPODS_TOKEN"] ?? "",
              });

          accountResolverForSession  = accountResolver;
          passwordVerifierForSession = passwordVerifier;
          sessionService = new DefaultAtSessionService(
            accountResolver,
            passwordVerifier,
            tokenService,
          );
        }

        // ---- Event publisher adapter ----
        // All AT-native writes and ingress audit events should hit the same
        // RedPanda-backed event bus implementation so we keep a single durable
        // audit path and avoid silent write-side drops.
        atEventPublisher = new RedpandaEventPublisher({
          brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092")
            .split(",")
            .map((broker) => broker.trim())
            .filter(Boolean),
          clientId: `${process.env["REDPANDA_CLIENT_ID"] || "fedify-sidecar"}-events`,
          compression: (process.env["REDPANDA_COMPRESSION"] || "zstd") as
            | "none"
            | "gzip"
            | "snappy"
            | "lz4"
            | "zstd",
          connectionTimeoutMs: Number.parseInt(
            process.env["REDPANDA_CONNECTION_TIMEOUT"] || "10000",
            10,
          ),
          requestTimeoutMs: Number.parseInt(
            process.env["REDPANDA_REQUEST_TIMEOUT"] || "30000",
            10,
          ),
          source: "fedify-sidecar.at-native",
          ...(config.enableAtExternalFirehose ? {
            largeRawFirehoseTopic: config.atExternalFirehoseRawTopic,
          } : {}),
        });
        const eventPublisherAdapter: EventPublisher = atEventPublisher;

        // ---- Projection worker ----
        // Real blob CIDs (CIDv1 raw sha2-256); bytes stored once in the media
        // pipeline's hash-keyed bucket when it is configured, Redis otherwise.
        const blobStoreSelection    = createAtBlobStoreFromEnv(process.env, atRedis);
        const blobStore             = blobStoreSelection.store;
        if (blobStoreSelection.warning) {
          logger.warn({ atBlobStore: blobStoreSelection.kind }, blobStoreSelection.warning);
        } else {
          logger.info({ atBlobStore: blobStoreSelection.kind }, "AT blob store ready");
        }
        // Blob lifecycle per the ATProto blob spec: uploads are temporary until a
        // record references them, unreferenced ones are dropped after a grace
        // period, takedowns stop serving. Bytes no account or ActivityPub asset
        // uses are deleted from the media bucket.
        const blobLifecycle = new AtBlobLifecycle(blobStore, atRedis as unknown as BlobLifecycleIndex, {
          temporaryTtlSeconds: Number(process.env["AT_BLOB_TEMP_TTL_SECONDS"]) || undefined,
          ...(blobStore instanceof MediaPipelineAtBlobStore ? { janitor: blobStore } : {}),
        });
        blobHolderSource = {
          lifecycle: blobLifecycle,
          webIdOf: async (did) => {
            const binding = await identityRepo?.getByAtprotoDid(did);
            return binding && !isExternalAtprotoBinding(binding) ? binding.webId : null;
          },
        };
        const blobSweepTimer = setInterval(() => {
          blobLifecycle.sweepExpiredTemporary().catch((error: unknown) => {
            logger.warn({ error: error instanceof Error ? error.message : String(error) }, "AT temporary blob sweep failed");
          });
        }, 10 * 60_000);
        blobSweepTimer.unref();
        // A deleted account's blobs: its repository is gone, so drop its blob
        // references and delete the bytes nothing else uses (as the reference
        // PDS does since atproto #6173). Off with AT_BLOB_ACCOUNT_DELETION_SWEEP=false.
        if (process.env["AT_BLOB_ACCOUNT_DELETION_SWEEP"] !== "false") {
          atAccountDeletionBlobSweeper = new AccountDeletionBlobSweeper({
            source: sequencerClient,
            lifecycle: blobLifecycle,
            state: new RedisAccountDeletionSweepState(atRedis, config.atSequencerShard),
            logger: {
              info: (message, meta) => logger.info(meta || {}, message),
              warn: (message, meta) => logger.warn(meta || {}, message),
              error: (message, meta) => logger.error(meta || {}, message),
            },
          });
          atAccountDeletionBlobSweeper.start();
        }
        feedAtMediaResolvers.localBlobUrl = async (did: string, cid: string) => {
          const binding = await identityRepo?.getByAtprotoDid(did);
          if (!binding || isExternalAtprotoBinding(binding)) return null;
          if ((await blobLifecycle.access(did, cid)) !== "ok") return null;
          const meta = await blobStore.getBlobMetadata(did, cid);
          const cdnUrl = meta && blobStore.publicUrl ? await blobStore.publicUrl(cid, meta.mimeType) : null;
          if (cdnUrl) return cdnUrl;
          const origin = binding.atprotoPdsEndpoint ?? config.atOauthResourceServerOrigin;
          if (!origin) return null;
          const url = new URL("/xrpc/com.atproto.sync.getBlob", origin);
          url.searchParams.set("did", did);
          url.searchParams.set("cid", cid);
          return url.toString();
        };
        const blobReferenceMapper   = new DefaultBlobReferenceMapper();
        const blobUploadService     = new DefaultAtBlobUploadService(blobStore, blobReferenceMapper, blobLifecycle);
        const profileMediaStore     = new RedisBridgeProfileMediaStore(atRedis, {
          ttlSeconds: config.protocolBridgeProfileMediaTtlSec,
        });
        const postMediaStore        = new RedisBridgePostMediaStore(atRedis, {
          ttlSeconds: config.protocolBridgePostMediaTtlSec,
        });
        const bridgeRasterImageClient = new ActivityPubBridgeProfileMediaClient({
          activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"] || "http://localhost:3000",
          bearerToken: process.env["ACTIVITYPODS_TOKEN"] || "",
          timeoutMs: config.protocolBridgeProfileMediaTimeoutMs,
          maxMediaBytes: config.protocolBridgeProfileMediaMaxBytes,
        });
        const bridgeAttachmentMediaClient = new ActivityPubBridgeMediaClient({
          activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"] || "http://localhost:3000",
          bearerToken: process.env["ACTIVITYPODS_TOKEN"] || "",
          timeoutMs: config.protocolBridgeAttachmentMediaTimeoutMs,
          maxMediaBytes: config.protocolBridgeAttachmentMediaMaxBytes,
        });
        const profileMediaResolver  = config.enableProtocolBridgeApToAt
          ? new AtprotoProfileMediaResolver(
              profileMediaStore,
              bridgeRasterImageClient,
              blobUploadService,
              {
                warn: (message, meta) => logger.warn(meta || {}, message),
                error: (message, meta) => logger.error(meta || {}, message),
              },
            )
          : { resolveAvatarBlob: async () => null, resolveBannerBlob: async () => null };
        const attachmentMediaResolver = new StoredAttachmentMediaResolver(postMediaStore, {
          warn: (message, meta) => logger.warn(meta || {}, message),
        });
        const rkeyService          = new DefaultAtRkeyService();
        const recordRefResolver    = new DefaultAtRecordRefResolver(aliasStore);
        const subjectResolver      = new DefaultAtSubjectResolver(identityRepo);
        const targetAliasResolver  = new DefaultAtTargetAliasResolver(aliasStore);
        // Set once they are built, further down.
        let followAllowlist: AtLocalFollowObserver | null = null;
        let blockRelations: AtBlockRelationService | null = null;
        const repoCommitService    = new AtRepoCommitService(
          podRepo,
          aliasStore,
          eventPublisherAdapter,
          repoReadiness,
          {
            follows: { observeLocalFollow: async (observation) => { await followAllowlist?.observeLocalFollow(observation); } },
            blocks: { replaced: async (records) => { await blockRelations?.replaced(records); } },
          },
        );
        // Starter packs and moderation lists look up remote members' Bridgy Fed accounts the same way (one cache).
        const listMemberBridgedResolver = new BridgedActorDidResolver({
          redis: atRedis,
          userAgent: process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)",
        });
        originalAccounts = new OriginalAccounts({
          appView: discoveryAppView(process.env, process.env["USER_AGENT"] || "Fedify-Sidecar/5.0 (ActivityPods)"),
          resolveDocument: (did) => observedAtIdentityResolver.resolveDocument(did),
          readActor: async (url) => {
            const read = await remotePackApFetch?.({ url, accept: "application/activity+json" });
            if (read?.ok) return read.body as Record<string, unknown> | null;
            if (read && read.status >= 400 && read.status < 500 && read.status !== 429) return null;
            throw new Error("the actor could not be read");
          },
          bridged: listMemberBridgedResolver,
          logger: { warn: (message, meta) => logger.warn(meta || {}, message) },
        });
        moderationListAtSync = new ModerationListAtSync({
          redis: atRedis,
          identityRepo,
          commitWriter: repoCommitService,
          podRepo,
          bridgedResolver: listMemberBridgedResolver,
          blobLifecycle,
          logger: { warn: (message, meta) => logger.warn(meta || {}, message) },
        });
        starterPackAtSync = new StarterPackAtSync({
          redis: atRedis,
          identityRepo,
          commitWriter: repoCommitService,
          podRepo,
          bridgedResolver: listMemberBridgedResolver,
          blobLifecycle,
          avatars: new StarterPackAvatarResolver(bridgeRasterImageClient, blobUploadService, {
            warn: (message, meta) => logger.warn(meta || {}, message),
          }),
          resolveHandle: (handle) => observedAtIdentityResolver.resolveHandleToDid(handle),
          logger: { warn: (message, meta) => logger.warn(meta || {}, message) },
        });
        referenceListOptOut = new ReferenceListOptOut({
          identityRepo,
          commitWriter: repoCommitService,
          podRepo,
          fetchProvenRecord: (did, collection, rkey) => remotePackAt!.fetchProvenRecord(did, collection, rkey),
          noted: async (pack, did, left) => {
            if (remotePackCache) await noteListLeft(remotePackCache, pack, did, left);
          },
        });

        const projectionWorker = new DefaultAtProjectionWorker(
          new DefaultAtProjectionPolicy(),
          identityRepo,
          repoCommitService,
          new DefaultProfileRecordSerializer(),
          new DefaultPostRecordSerializer(),
          new DefaultStandardDocumentRecordSerializer(),
          rkeyService,
          aliasStore,
          eventPublisherAdapter,
          {
            mediaResolver:       profileMediaResolver,
            facetBuilder:        new DefaultFacetBuilder(),
            embedBuilder:        new DefaultEmbedBuilder(
              new DefaultImageEmbedBuilder(blobUploadService, attachmentMediaResolver),
              new DefaultVideoEmbedBuilder(blobUploadService, attachmentMediaResolver),
            ),
            recordRefResolver,
            subjectResolver,
            targetAliasResolver,
            blobLifecycle,
            followSerializer:    new DefaultFollowRecordSerializer(),
            likeSerializer:      new DefaultLikeRecordSerializer(),
            repostSerializer:    new DefaultRepostRecordSerializer(),
          },
        );

        // ---- Write gateway ----
        const resultStore   = new RedisAtWriteResultStore({
          redis: atRedis,
          resultTtlSec: Number.isFinite(config.atWriteResultTtlSec)
            ? config.atWriteResultTtlSec
            : 120,
          keyPrefix: config.atWriteResultKeyPrefix,
          channelPrefix: config.atWriteResultChannelPrefix,
        });
        writeResultStore = resultStore;
        // ---- ATProto blocks (app.bsky.graph.block) ----
        // Records which accounts block ours or are blocked by ours (our own
        // write path + verified network commits), refuses interactions across
        // a block at write time, and tells ActivityPods about every change.
        // AT_BLOCK_ENFORCEMENT=false turns the write-time refusal off.
        const atBlockLogger = {
          info: (message: string, meta?: Record<string, unknown>) => logger.info(meta || {}, message),
          warn: (message: string, meta?: Record<string, unknown>) => logger.warn(meta || {}, message),
        };
        let atBlockNotifier: AtBlockPodNotifier | undefined;
        if (process.env["ACTIVITYPODS_URL"] && process.env["ACTIVITYPODS_TOKEN"]) {
          try {
            atBlockNotifier = new AtBlockPodNotifier({
              activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"],
              bearerToken: process.env["ACTIVITYPODS_TOKEN"],
            });
          } catch (error) {
            logger.warn(
              { error: error instanceof Error ? error.message : String(error) },
              "ATProto block notices to ActivityPods are off",
            );
          }
        }
        // Block lists (app.bsky.graph.listblock) and blocks of remote accounts read from their own repos:
        // no AppView, the list owner's / blocker's PDS from its DID document, https only, through the shared
        // egress policy, bounded and cached. AT_BLOCK_REMOTE_CHECK=false stops the lazy remote-repo reads.
        const atRemoteRepoReader = new HttpAtRemoteRepoReader({
          resolvePdsEndpoint: async (did: string) =>
            (await observedAtIdentityResolver.resolveDocument(did)).pdsEndpoint,
        });
        const atListSubscriptions = new RedisAtListBlockSubscriptionStore(atRedis);
        let onListMembershipChange: (change: import("./at-adapter/blocks/AtListMembershipResolver.js").AtListMembershipChange) => Promise<void> =
          async () => undefined;
        const atListMembership = new AtListMembershipResolver({
          reader: atRemoteRepoReader,
          onChange: (change) => onListMembershipChange(change),
          logger: atBlockLogger,
        });
        const atRemoteBlockChecker = new AtRemoteBlockChecker({
          reader: atRemoteRepoReader,
          lists: atListMembership,
          logger: atBlockLogger,
        });
        const atBlockRelations = new AtBlockRelationService({
          store: new RedisAtBlockRelationStore(atRedis),
          listSubscriptions: atListSubscriptions,
          lists: atListMembership,
          remoteChecker: atRemoteBlockChecker,
          identityRepo,
          ...(atBlockNotifier ? { notifier: atBlockNotifier } : {}),
          logger: atBlockLogger,
        });
        blockRelations = atBlockRelations;
        onListMembershipChange = (change) => atBlockRelations.handleListMembershipChange(change);
        // Keep the lists our accounts subscribe to fresh (the TTL is 15 minutes).
        const atListRefreshTimer = setInterval(() => {
          void atListSubscriptions
            .allLists()
            .then((lists) => atListMembership.refresh(lists))
            .catch((error: unknown) => {
              logger.warn(
                { error: error instanceof Error ? error.message : String(error) },
                "ATProto block-list refresh failed",
              );
            });
        }, Math.max(60_000, Number(process.env["AT_BLOCK_LIST_REFRESH_MS"]) || 10 * 60_000));
        atListRefreshTimer.unref?.();
        void atBlockRelations
          .backfillFromAliases(aliasStore)
          .then(({ recorded }) => {
            if (recorded > 0) logger.info({ recorded }, "ATProto block records backfilled from local repos");
          })
          .catch((error: unknown) => {
            logger.warn(
              { error: error instanceof Error ? error.message : String(error) },
              "ATProto block backfill failed",
            );
          });

        // Relay intake relevance: only repos local accounts follow, records
        // that reference local accounts, standard.site documents, and later
        // deletes of those records are verified. AT_INGRESS_RELEVANCE=all restores verify-everything.
        const atIngressRelevance = buildAtIngressRelevance({
          mode: resolveAtIngressRelevanceMode(process.env["AT_INGRESS_RELEVANCE"]),
          redis: atRedis as any,
          identities: identityRepo,
          interactionTtlSeconds: Math.max(
            60,
            Number.parseInt(process.env["AT_INGRESS_INTERACTION_TTL_SEC"] || `${7 * 24 * 60 * 60}`, 10) ||
              7 * 24 * 60 * 60,
          ),
          // standard.site long-form posts come in from every repo;
          // AT_INGRESS_STANDARD_SITE=false limits them to followed repos.
          standardSite: !/^(false|off|0|no)$/i.test(process.env["AT_INGRESS_STANDARD_SITE"] ?? ""),
          // Bluesky starter pack records come in from every repo for interest matching;
          // AT_INGRESS_STARTER_PACKS=false limits them to followed repos.
          starterPacks: !/^(false|off|0|no)$/i.test(process.env["AT_INGRESS_STARTER_PACKS"] ?? ""),
          // New posts with a followed hashtag come in from every relay we read;
          // AT_INGRESS_FOLLOWED_TAGS=false limits intake to followed repos again.
          followedTags: followedTags && !/^(false|off|0|no)$/i.test(process.env["AT_INGRESS_FOLLOWED_TAGS"] ?? "")
            ? (() => {
                const snapshot = new FollowedTagSnapshot(followedTags, { logger: { warn: (message, meta) => logger.warn(meta || {}, message) } });
                snapshot.start();
                return snapshot;
              })()
            : null,
          // A capped sample of posts on the onboarding topics, for search and suggestions; see discovery/TopicSample.
          topicSample: topicSampleFromEnv(atRedis as any, process.env, { warn: (message, meta) => logger.warn(meta || {}, message) }),
          logger: { warn: (message, meta) => logger.warn(meta || {}, message) },
        });
        followAllowlist = atIngressRelevance.followAllowlist ?? null;
        if (atIngressRelevance.followAllowlist && config.enableAtExternalFirehose) {
          void atIngressRelevance.followAllowlist
            .backfillFromAliases(aliasStore)
            .then(({ recorded }) => {
              if (recorded > 0) logger.info({ recorded }, "AT relay intake allowlist backfilled from local follows");
            })
            .catch((error: unknown) => {
              logger.warn(
                { error: error instanceof Error ? error.message : String(error) },
                "AT relay intake allowlist backfill failed",
              );
            });
        }

        const writeService  = new DefaultCanonicalClientWriteService({
          projectionWorker,
          aliasStore,
          resultStore,
          identityRepo,
          profileMediaStore,
          postMediaStore,
          blockObserver: atBlockRelations,
          ...(atIngressRelevance.followAllowlist
            ? { followObserver: atIngressRelevance.followAllowlist }
            : {}),
        });
        // Collections we translate go the canonical way; any other app's records are kept in the repo as they are.
        const ownFeeds = new OwnFeeds(atRedis as any);
        const writeGateway  = new UnprojectedRecordWriteGateway(new DefaultAtWriteGateway({
          // Our users' posts from ATProto clients get the same content terms as those from ActivityPub.
          contentTerms: () => (contentTermScreen ??= startContentTermScreen()),
          normalizer:  new DefaultAtWriteNormalizer(),
          policyGate:  new DefaultAtWritePolicyGate(identityRepo, aliasStore, {
            blockRelations: atBlockRelations,
            logger: atBlockLogger,
            // A like/repost record in the caller's own repo can be deleted even with no alias here.
            recordExists: (did, collection, rkey) => repoCommitService.recordExists(did, collection, rkey),
          }),
          writeService,
          resultStore,
          identityBindingSyncService,
          logger,
        }), podRepo, identityRepo, blobLifecycle, atRedis,
          // A feed someone here publishes, with any app, is offered on the Feeds page.
          (uri, change) => (change === "deleted" ? ownFeeds.removed(uri) : ownFeeds.published(uri))
            .catch((error) => logger.warn({ error: error instanceof Error ? error.message : String(error) }, "own feeds: could not be noted")),
          () => (contentTermScreen ??= startContentTermScreen()));
        const atBlockWriteService = new AtBlockWriteService({
          writeGateway,
          identityRepo,
          aliasStore,
          repo: repoCommitService,
          identityResolver: observedAtIdentityResolver,
          lists: atListMembership,
          listSubscriptions: atListSubscriptions,
        });
        // For trending feeds: who likes a feed across everything the relays send, and who follows one here. AT_INGRESS_FEED_COUNTS=false turns it off.
        const relayFeedCounts = /^(false|off|0|no)$/i.test(process.env["AT_INGRESS_FEED_COUNTS"] ?? "")
          ? undefined
          : new RelayFeedCounts(atRedis as any, { logger: { warn: (message, meta) => logger.warn(meta || {}, message) } });
        relayFeedCounts?.start();
        // Preferences (app.bsky.actor.get/putPreferences) are kept here, privately, per hosted account.
        const atPreferencesStore = new RedisAtActorPreferencesStore(atRedis);
        const atPreferencesService = new AtActorPreferencesService({
          store: atPreferencesStore,
          defaultLabelers: resolveDefaultAtLabelers(process.env["AT_DEFAULT_LABELER_DIDS"]),
          identityRepo,
          ...(atBlockNotifier ? { notifier: atBlockNotifier } : {}),
          ...(relayFeedCounts ? { onFeedFollowed: (did: string, uri: string) => relayFeedCounts.followed(did, uri) } : {}),
          logger: atBlockLogger,
        });
        // Mutes (app.bsky.graph.muteActor & co.) are the owner's private Settings mutes at ActivityPods.
        let atPodMuteClient: HttpAtPodMuteClient | undefined;
        if (process.env["ACTIVITYPODS_URL"] && process.env["ACTIVITYPODS_TOKEN"]) {
          try {
            atPodMuteClient = new HttpAtPodMuteClient({
              activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"],
              bearerToken: process.env["ACTIVITYPODS_TOKEN"],
            });
          } catch (error) {
            logger.warn(
              { error: error instanceof Error ? error.message : String(error) },
              "ATProto mutes are off (no usable ActivityPods internal endpoint)",
            );
          }
        }
        // Bookmarks (app.bsky.bookmark.*) are the owner's private bookmarks in their Pod; post views come from the
        // AppView by URI alone.
        let atBookmarkService: AtBookmarkService | undefined;
        if (process.env["ACTIVITYPODS_URL"] && process.env["ACTIVITYPODS_TOKEN"]) {
          try {
            let posts: AppViewPostViewReader | undefined;
            try {
              posts = new AppViewPostViewReader({
                appViewUrl: process.env["AT_BOOKMARK_APPVIEW_URL"]
                  || process.env["AT_THREAD_BACKFILL_APPVIEW_URL"]
                  || "https://public.api.bsky.app",
              });
            } catch (error) {
              logger.warn(
                { error: error instanceof Error ? error.message : String(error) },
                "ATProto bookmarks list without post views (no usable AppView URL)",
              );
            }
            atBookmarkService = new AtBookmarkService({
              pod: new HttpAtPodBookmarkClient({
                activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"],
                bearerToken: process.env["ACTIVITYPODS_TOKEN"],
              }),
              identityRepo,
              ...(posts ? { posts } : {}),
              logger: atBlockLogger,
            });
          } catch (error) {
            logger.warn(
              { error: error instanceof Error ? error.message : String(error) },
              "ATProto bookmarks are off (no usable ActivityPods internal endpoint)",
            );
          }
        }
        // com.atproto.identity PLC methods (goat account plc ...): ActivityPods holds the rotation key, mails the
        // code, signs only allowlisted changes and submits them; without its internal endpoint they are not served.
        let atPlcIdentityXrpc: AtPlcIdentityXrpc | undefined;
        let atAccountServerXrpc: AtAccountServerXrpc | undefined;
        if (process.env["ACTIVITYPODS_URL"] && process.env["ACTIVITYPODS_TOKEN"]) {
          try {
            const podIdentity = new HttpAtPodPlcIdentityClient({
              activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"],
              bearerToken: process.env["ACTIVITYPODS_TOKEN"],
            });
            atPlcIdentityXrpc = new AtPlcIdentityXrpc({
              pod: podIdentity,
              accountStatus: async (did) => (await identityRepo?.getByAtprotoDid(did))?.status ?? null,
              logger: atBlockLogger,
            });
            const bindingSync = identityBindingSyncService;
            if (identityRepo && bindingSync) {
              atAccountServerXrpc = new AtAccountServerXrpc({
                pod: podIdentity,
                identityRepo,
                signServiceAuth: (req) => signingClient.signAtprotoServiceAuth(req),
                syncAccount: (canonicalAccountId) => bindingSync.syncByCanonicalAccountId(canonicalAccountId),
                blobs: blobLifecycle,
                preferenceCount: async (did) => (await atPreferencesStore.get(did))?.length ?? 0,
                logger: atBlockLogger,
              });
            }
          } catch (error) {
            logger.warn(
              { error: error instanceof Error ? error.message : String(error) },
              "ATProto PLC identity methods are off (no usable ActivityPods internal endpoint)",
            );
          }
        }
        const atPrivateStateXrpc = new AtPrivateStateXrpc({
          preferences: atPreferencesService,
          ...(atPodMuteClient
            ? {
                mutes: new AtMuteService({
                  pod: atPodMuteClient,
                  identityRepo,
                  resolveActor: (actor) => atBlockWriteService.resolveSubjectDid(actor),
                  handleOf: async (did) => {
                    const handle = (await observedAtIdentityResolver.resolveDocument(did)).handle;
                    return handle && handle !== "handle.invalid" ? handle : null;
                  },
                  // Mute lists: Settings mutes entries naming a Bluesky moderation list.
                  resolveList: (list) => atBlockWriteService.resolveListUri(list),
                  lists: atListMembership,
                  listRecords: atRemoteRepoReader,
                }),
              }
            : {}),
          ...(atBookmarkService ? { bookmarks: atBookmarkService } : {}),
          logger: atBlockLogger,
        });
        registerAtBlockInternalRoutes(app, {
          bearerToken: process.env["ACTIVITYPODS_TOKEN"] || "",
          writeService: atBlockWriteService,
          relations: atBlockRelations,
          identityRepo,
          tellBlocksChanged: blocksChangedToMemory(resolveMemoryAtWebhookConfig(process.env)),
          preferences: atPreferencesService,
          listMembers: {
            resolveListUri: (input) => atBlockWriteService.resolveListUri(input),
            resolve: (listUri) => atListMembership.resolve(listUri),
          },
          logger: atBlockLogger,
        });

        if (
          config.enableProtocolBridgeApToAt ||
          config.enableProtocolBridgeAtToAp
        ) {
          const ownActions = new RedisOwnActionStore(atRedis);
          const { translationContext, projectionContext } = createProtocolBridgeContexts(
            identityRepo,
            aliasStore,
            {
              postLinks,
              ownActions,
              localPdsOrigin: config.atOauthResourceServerOrigin,
              // Card images of our own posts: our pinned copy (CardImagePins).
              // On whenever the pipeline's internal API is configured;
              // CARD_IMAGE_PINS=false keeps the page's own image URL instead.
              ...(process.env["CARD_IMAGE_PINS"] !== "false" &&
              process.env["MEDIA_PIPELINE_BLOB_BASE_URL"] &&
              process.env["MEDIA_PIPELINE_BLOB_TOKEN"]
                ? {
                    cardImages: (() => {
                      // Failed releases wait in Redis (shared by every replica)
                      // and are retried until the pipeline takes them.
                      const pins = new CardImagePins({
                        pipelineBaseUrl: process.env["MEDIA_PIPELINE_BLOB_BASE_URL"],
                        token: process.env["MEDIA_PIPELINE_BLOB_TOKEN"],
                        retryStore: redisReleaseRetryStore(
                          new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379"),
                        ),
                        logger: {
                          warn: (message: string, meta?: Record<string, unknown>) => logger.warn(message, meta),
                        },
                      });
                      pins.start();
                      return pins;
                    })(),
                  }
                : {}),
              localBlobPublicUrl: async (did: string, cid: string) => {
                if (!blobStore.publicUrl || (await blobLifecycle.access(did, cid)) !== "ok") return null;
                const meta = await blobStore.getBlobMetadata(did, cid);
                return meta ? blobStore.publicUrl(cid, meta.mimeType) : null;
              },
              // Interactions with a bridged post go to the bridge's copy on
              // the network the post wasn't written on (Bridgy Fed).
              bridgedTargets: (() => {
                const bridgedCopies = new RedisBridgedCopyStore(
                  atRedis as unknown as ConstructorParameters<typeof RedisBridgedCopyStore>[0],
                );
                return createBridgedTargetResolver({
                  store: bridgedCopies,
                  isLocalDid: async (did: string) => !!(await identityRepo?.getByAtprotoDid(did)),
                  checker: new BridgedAccountChecker({
                    store: bridgedCopies,
                    resolveHandle: async (did: string) =>
                      (await observedAtIdentityResolver.resolveDocument(did).catch(() => null))?.handle ?? null,
                    getJson: async (url: string) => {
                      const response = await safeGet(url, {
                        headers: { accept: "application/jrd+json, application/json" },
                        timeoutMs: 3_000,
                        maxBytes: 64 * 1024,
                        maxRedirects: 0,
                      });
                      if (!response || response.statusCode !== 200 || response.truncated) return null;
                      try {
                        const parsed = JSON.parse(response.body.toString("utf8"));
                        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
                      } catch {
                        return null;
                      }
                    },
                  }),
                });
              })(),
              ...(config.enableProtocolBridgeApToAt
                ? {
                    activityResolver: new ActivityPubBridgeActivityResolverClient({
                      activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"] || "http://localhost:3000",
                      bearerToken: process.env["ACTIVITYPODS_TOKEN"] || "",
                      timeoutMs: config.protocolBridgeActivityResolutionTimeoutMs,
                    }),
                  }
                : {}),
            },
          );
          const projectionLedger = new RedisProjectionLedger(atRedis, {
            ttlSeconds: config.protocolBridgeLedgerTtlSec,
          });
          const allowAllPolicy = {
            evaluate: async () => ({ allowed: true }),
          };
          const bridgeAtWritePort = new AtprotoWriteGatewayPort(
            writeGateway,
            accountResolverForSession,
            config.enableProtocolBridgeApToAt
              ? {
                  attachmentMediaResolver: new AtprotoAttachmentMediaResolver(
                    bridgeAttachmentMediaClient,
                    blobUploadService,
                    {
                      warn: (message, meta) => logger.warn(meta || {}, message),
                      error: (message, meta) => logger.error(meta || {}, message),
                    },
                  ),
                  linkPreviewThumbResolver: new AtprotoLinkPreviewThumbResolver(
                    bridgeRasterImageClient,
                    blobUploadService,
                    {
                      warn: (message, meta) => logger.warn(meta || {}, message),
                      error: (message, meta) => logger.error(meta || {}, message),
                    },
                  ),
                  // An edit patches the stored post record so it keeps what ATProto locks.
                  recordReader: new PodRepoRecordReader(handleResolutionReader, podRepo),
                  logger: {
                    warn: (message, meta) => logger.warn(meta || {}, message),
                  },
                }
              : undefined,
          );
          const bridgeApPublishPort = config.enableProtocolBridgeAtToAp
            ? new EventPublisherActivityPubPort(
                eventPublisherAdapter,
                {
                  outboundResolver: new ActivityPubBridgeOutboundResolverClient({
                    activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"] || "http://localhost:3000",
                    bearerToken: process.env["ACTIVITYPODS_TOKEN"] || "",
                    timeoutMs: config.protocolBridgeOutboundResolutionTimeoutMs,
                  }),
                  deliveryPolicy: activityPubOutboundDeliveryPolicy,
                },
              )
            : undefined;
          const bridgeApIngressForwarder = config.enableProtocolBridgeAtToAp
            ? new ActivityPubBridgeIngressClient({
                activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"] || "http://localhost:3000",
                bearerToken: process.env["ACTIVITYPODS_TOKEN"] || "",
                timeoutMs: config.protocolBridgeIngressTimeoutMs,
              })
            : undefined;

          canonicalPublisher = config.enableCanonicalEventLog && atEventPublisher
            ? new CanonicalIntentPublisher(atEventPublisher, config.canonicalTopic)
            : undefined;

          // The DLQ stays test-only until its restricted Redpanda topic exists.
          // The durable acknowledgment is on by default: ActivityPods commits each
          // notification to its Postgres record before answering, so the offset
          // moves only on that receipt. REQUIRE_CANONICAL_NOTIFICATION_PG_ACK=false
          // turns it off (only for a Pod provider without that record).
          const canonicalPreviewDisposable = process.env["NODE_ENV"] === "test" &&
            process.env["PAPER_CANONICAL_NOTIFY_DISPOSABLE"] === "confirmed";
          const enableCanonicalDlq = process.env["ENABLE_CANONICAL_NOTIFICATION_DLQ"] === "true";
          const requireCanonicalPgAck = process.env["REQUIRE_CANONICAL_NOTIFICATION_PG_ACK"] !== "false";
          if (enableCanonicalDlq && !canonicalPreviewDisposable) {
            throw new Error("Canonical notification dead-letter topic not released");
          }

          const canonicalNotificationConsumer = config.enableCanonicalNotifications && atEventPublisher
            ? new CanonicalNotificationConsumer(
                {
                  brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092")
                    .split(",")
                    .map((broker) => broker.trim())
                    .filter(Boolean),
                  clientId: process.env["REDPANDA_CLIENT_ID"] || "fedify-sidecar",
                  consumerGroupId: `${config.protocolBridgeConsumerGroupId}-canonical-notifications`,
                  canonicalTopic: config.canonicalTopic,
                  activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"] || "http://localhost:3000",
                  activityPodsBearerToken: process.env["ACTIVITYPODS_TOKEN"] || "",
                  enableDeadLetter: enableCanonicalDlq,
                  requireDurablePgAck: requireCanonicalPgAck,
                },
                {
                  info: (message, meta) => logger.info(meta || {}, message),
                  warn: (message, meta) => logger.warn(meta || {}, message),
                  error: (message, meta) => logger.error(meta || {}, message),
                },
              )
            : undefined;

          const ownPublishing: OwnPostPublisherDeps | null = config.enableOwnAtPostsToFediverse
            ? {
                pod: new ActivityPubBridgeIngressClient({
                  activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"] || "http://localhost:3000",
                  bearerToken: process.env["ACTIVITYPODS_TOKEN"] || "",
                  // The Pod stores, signs and hands the post over for delivery before it answers.
                  timeoutMs: Math.max(config.protocolBridgeIngressTimeoutMs, 20_000),
                }),
                links: postLinks,
                ledger: projectionLedger,
                projectors: new CanonicalToActivityPubProjector({
                  noteLinkPreviewMode: config.protocolBridgeApNoteLinkPreviewMode,
                }),
                translationContext,
                projectionContext,
                failures: atRedis,
                gates: new PodRepoRecordReader(handleResolutionReader, podRepo),
                logger: {
                  info: (message, meta) => logger.info(meta || {}, message),
                  warn: (message, meta) => logger.warn(meta || {}, message),
                },
              }
            : null;
          const localDids = identityRepo ? new IdentityBindingLocalAtDidDirectory(identityRepo) : null;
          const isLocalDid = localDids ? async (did: string) => (await localDids.localDidStatus(did)) !== null : undefined;
          const ownActionPublisher = ownPublishing && config.enableOwnAtActionsToFediverse
            ? new OwnActionPublisher({ ...ownPublishing, actions: ownActions })
            : undefined;
          // The posts an account that moves here brings along. OLD_POSTS_TO_FEDIVERSE=false turns it off.
          if (ownPublishing && identityRepo && process.env["OLD_POSTS_TO_FEDIVERSE"] !== "false") {
            const bindings = identityRepo;
            oldPostsPublisher = new OldPostsPublisher({
              redis: atRedis,
              repo: podRepo,
              publishing: ownPublishing,
              ...(ownActionPublisher ? { profile: ownActionPublisher } : {}),
              didOf: async (canonicalAccountId) =>
                (await bindings.getByCanonicalAccountId(canonicalAccountId))?.atprotoDid ?? null,
              logger: {
                info: (message, meta) => logger.info(meta || {}, message),
                warn: (message, meta) => logger.warn(meta || {}, message),
              },
            });
          }
          protocolBridgeRuntime = new ProtocolBridgeRuntime({
            config: {
              brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092")
                .split(",")
                .map((broker) => broker.trim())
                .filter(Boolean),
              clientId: process.env["REDPANDA_CLIENT_ID"] || "fedify-sidecar",
              consumerGroupId: config.protocolBridgeConsumerGroupId,
              apSourceTopic: config.protocolBridgeApSourceTopic,
              atCommitTopic: config.protocolBridgeAtCommitTopic,
              atVerifiedIngressTopic: config.protocolBridgeAtVerifiedIngressTopic,
              apIngressTopic: config.protocolBridgeApIngressTopic,
              enableApToAt: config.enableProtocolBridgeApToAt,
              enableAtToAp: config.enableProtocolBridgeAtToAp,
            },
            translationContext,
            apToAtWorker: config.enableProtocolBridgeApToAt
              ? new ApToAtProjectionWorker(
                  new ActivityPubToCanonicalTranslator(),
                  new CanonicalToAtprotoProjector(),
                  allowAllPolicy,
                  projectionLedger,
                  bridgeAtWritePort,
                  projectionContext,
                  undefined,
                  canonicalPublisher,
                  {
                    info: (message, meta) => logger.info(meta || {}, message),
                    warn: (message, meta) => logger.warn(meta || {}, message),
                    error: (message, meta) => logger.error(meta || {}, message),
                  },
                )
              : undefined,
            atToApWorker: config.enableProtocolBridgeAtToAp
              ? new AtToApProjectionWorker(
                  new AtprotoToCanonicalTranslator(),
                  new CanonicalToActivityPubProjector({
                    noteLinkPreviewMode: config.protocolBridgeApNoteLinkPreviewMode,
                  }),
                  allowAllPolicy,
                  projectionLedger,
                  bridgeApPublishPort!,
                  projectionContext,
                  undefined,
                  canonicalPublisher,
                  atIdentityObservationService,
                )
              : undefined,
            apIngressForwarder: bridgeApIngressForwarder,
            atSubjectIndex: new RedisAtSubjectIndex(atRedis, { ...(isLocalDid ? { isLocalDid } : {}) }),
            ...(isLocalDid ? { isLocalDid } : {}),
            ownPosts: ownPublishing ? new OwnPostPublisher(ownPublishing) : undefined,
            ownActions: ownActionPublisher,
            canonicalNotificationConsumer,
            // Off with ENABLE_CANONICAL_EVENT_LOG or ENABLE_CANONICAL_NOTIFICATIONS=false.
            canonicalPublisher: canonicalNotificationConsumer ? canonicalPublisher : undefined,
            logger: {
              info: (message, meta) => logger.info(meta || {}, message),
              warn: (message, meta) => logger.warn(meta || {}, message),
              error: (message, meta) => logger.error(meta || {}, message),
            },
          });
        }

        // ---- OAuth Authorization Server + metadata/route bridge ----
        if (config.enableAtprotoOauth) {
          const oauthParStore = new OAuthParStore(atRedis);
          const oauthCodeStore = new OAuthAuthorizationCodeStore(atRedis);
          const oauthRefreshStore = new OAuthRefreshTokenStore(atRedis);
          const oauthGrantStore = new OAuthGrantStore(atRedis);
          const oauthNonceStore = new OAuthDpopNonceStore(atRedis);
          const oauthConsentChallengeStore = new OAuthConsentChallengeStore(atRedis);
          const oauthRateLimitStore = new OAuthRateLimitStore(atRedis);
          const oauthKeyManager = new OAuthAsKeyManager(atRedis);
          const oauthClientMetadataFetcher = new OAuthClientMetadataFetcher(
            config.atOauthClientMetadataTimeoutMs,
            config.atOauthClientMetadataMaxAttempts,
            config.atOauthAllowLocalhostHttpDiscovery,
          );
          const oauthExternalDiscoveryBroker = new OAuthExternalDiscoveryBroker({
            timeoutMs: config.atOauthExternalDiscoveryTimeoutMs,
            maxAttempts: config.atOauthExternalDiscoveryMaxAttempts,
            allowLocalhostHttp: config.atOauthAllowLocalhostHttpDiscovery,
          });

          const oauthAuthorizationServer = new OAuthAuthorizationServer({
            issuer: config.atOauthIssuer,
            authorizationServerOrigin: config.atOauthAuthorizationServerOrigin,
            resourceServerOrigin: config.atOauthResourceServerOrigin,
            keyManager: oauthKeyManager,
            clientMetadataFetcher: oauthClientMetadataFetcher,
            parStore: oauthParStore,
            codeStore: oauthCodeStore,
            refreshStore: oauthRefreshStore,
            grantStore: oauthGrantStore,
            nonceStore: oauthNonceStore,
            // A password reset or change signs OAuth apps out too, not only password sessions.
            ...(sessionRevocationStore ? { revocationStore: sessionRevocationStore } : {}),
            scopeExpander: new OAuthScopeExpander({
              resolveDidDocument: async (did) =>
                (await observedAtIdentityResolver.resolveDocument(did).catch(() => null))?.didDocument ?? null,
            }),
          });
          await oauthAuthorizationServer.initialize();

          const dpopVerifier = new DpopVerifier(oauthNonceStore);

          const localOauthTokenVerifier = new OAuthTokenVerifier({
            issuer: config.atOauthIssuer,
            resourceServerOrigin: config.atOauthResourceServerOrigin,
            keyManager: oauthKeyManager,
            dpopVerifier,
            nonceFactory: () => oauthAuthorizationServer.mintDpopNonce(),
            ...(sessionRevocationStore ? { revocationStore: sessionRevocationStore } : {}),
          });

          oauthTokenVerifier = localOauthTokenVerifier;

          if (process.env["ACTIVITYPODS_URL"] && process.env["ACTIVITYPODS_TOKEN"]) {
            const backendOauthTokenVerifier = new BackendIntrospectionTokenVerifier({
              introspectionUrl: `${process.env["ACTIVITYPODS_URL"].replace(/\/$/, '')}/api/internal/oauth/introspect`,
              introspectionBearerToken: process.env["ACTIVITYPODS_TOKEN"],
              dpopVerifier,
              nonceFactory: () => oauthAuthorizationServer.mintDpopNonce(),
              identityBindings: identityRepo,
              timeoutMs: config.atOauthBackendIntrospectionTimeoutMs,
              maxAttempts: config.atOauthBackendIntrospectionMaxAttempts,
            });

            oauthTokenVerifier = new CompositeOAuthTokenVerifier([
              localOauthTokenVerifier,
              backendOauthTokenVerifier,
            ]);
          }

          registerOAuthRoutes(app, {
            authorizationServer: oauthAuthorizationServer,
            dpopVerifier,
            sessionService,
            externalDiscoveryBroker: oauthExternalDiscoveryBroker,
            consentChallengeStore: oauthConsentChallengeStore,
            rateLimitStore: oauthRateLimitStore,
            rateLimits: config.atOauthRouteRateLimits,
          });

          logger.info("AT OAuth routes registered", {
            issuer: config.atOauthIssuer,
            authorizationServerOrigin: config.atOauthAuthorizationServerOrigin,
            resourceServerOrigin: config.atOauthResourceServerOrigin,
            routeRateLimits: config.atOauthRouteRateLimits,
          });
        }

        // ---- Internal ATProto sign-out (trusted backend-only path) ----
        // ActivityPods calls this when the owner resets or changes their
        // password (every session of the account) or removes an app password
        // (only the sessions made with it). Every ATProto password session
        // issued up to now for that account or credential stops working,
        // access and refresh tokens alike.
        app.post('/api/internal/atproto/sessions/revoke', async (request, reply) => {
          const authHeader = (request.headers.authorization as string | undefined) ?? '';
          // An unset ACTIVITYPODS_TOKEN must close this endpoint, not open it to `Bearer `.
          if (!bearerTokenMatches(authHeader, process.env['ACTIVITYPODS_TOKEN'])) {
            reply.status(401).send({ error: 'Unauthorized' });
            return;
          }

          if (!sessionRevocationStore) {
            reply.status(503).send({ error: 'Session service unavailable' });
            return;
          }

          let rawBody: Record<string, unknown> | undefined;
          if (typeof request.body === 'string') {
            try {
              const parsed = JSON.parse(request.body);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                rawBody = parsed as Record<string, unknown>;
              }
            } catch {
              rawBody = undefined;
            }
          } else if (request.body && typeof request.body === 'object' && !Array.isArray(request.body)) {
            rawBody = request.body as Record<string, unknown>;
          }

          const canonicalAccountId = typeof rawBody?.['canonicalAccountId'] === 'string'
            ? rawBody['canonicalAccountId'].trim()
            : '';
          const credential = rawBody?.['credential'];
          if (!canonicalAccountId || canonicalAccountId.length > 2048) {
            reply.status(400).send({ error: 'canonicalAccountId is required' });
            return;
          }
          if (credential !== undefined && !isSessionCredential(credential)) {
            reply.status(400).send({ error: 'credential must be "password" or "app:<id>"' });
            return;
          }

          try {
            await sessionRevocationStore.revoke(canonicalAccountId, credential);
          } catch (err) {
            logger.error('AT session sign-out failed', { error: (err as Error)?.message });
            reply.status(503).send({ error: 'Session sign-out unavailable' });
            return;
          }
          reply.status(200).send({ ok: true });
        });

        // The pictures and video of a post that an account's app writes on Bluesky, read from the account's Pod.
        registerAtPostMediaRoute(app, {
          token: process.env['ACTIVITYPODS_TOKEN'] ?? '',
          uploads: blobUploadService,
          getIdentity: async (canonicalAccountId) => identityRepo ? identityRepo.getByCanonicalAccountId(canonicalAccountId) : null,
          logger: { error: (meta, message) => logger.error(meta, message) },
        });

        // The pictures, videos and preferences of an account that moves here from another server, sent by its Pod.
        registerAtMoveInRoutes(app, {
          token: process.env['ACTIVITYPODS_TOKEN'] ?? '',
          blobs: blobLifecycle,
          preferences: atPreferencesService,
          repoStatus: (did) => podRepo.getRepoStatus(did),
          maxBlobBytes: AT_BLOB_MAX_BYTES,
          addOldPosts: async (canonicalAccountId, options) => oldPostsPublisher?.add(canonicalAccountId, options),
          logger: { error: (meta, message) => logger.error(meta, message) },
        });

        // ---- Internal AT session mint (trusted backend-only path) ----
        // Used by ActivityPods dashboard/services to obtain a short-lived
        // AT access token for managed accounts without requiring an app password.
        app.post('/api/internal/atproto/session', async (request, reply) => {
          const authHeader = (request.headers.authorization as string | undefined) ?? '';
          // An unset ACTIVITYPODS_TOKEN must close this endpoint, not open it to `Bearer `.
          if (!bearerTokenMatches(authHeader, process.env['ACTIVITYPODS_TOKEN'])) {
            reply.status(401).send({ error: 'Unauthorized' });
            return;
          }

          if (!sessionService) {
            reply.status(503).send({ error: 'Session service unavailable' });
            return;
          }

          let rawBody: Record<string, unknown> | undefined;
          if (typeof request.body === 'string') {
            try {
              const parsed = JSON.parse(request.body);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                rawBody = parsed as Record<string, unknown>;
              }
            } catch {
              rawBody = undefined;
            }
          } else if (request.body && typeof request.body === 'object' && !Array.isArray(request.body)) {
            rawBody = request.body as Record<string, unknown>;
          }

          const canonicalAccountId = typeof rawBody?.['canonicalAccountId'] === 'string'
            ? rawBody['canonicalAccountId'].trim()
            : '';

          if (!canonicalAccountId) {
            reply.status(400).send({ error: 'canonicalAccountId is required' });
            return;
          }

          if (!identityRepo) {
            reply.status(503).send({ error: 'Identity repository unavailable' });
            return;
          }

          const binding = await identityRepo.getByCanonicalAccountId(canonicalAccountId);
          if (!binding || !binding.atprotoDid || !binding.atprotoHandle) {
            reply.status(404).send({ error: 'ATProto identity binding not found' });
            return;
          }

          if (isExternalAtprotoBinding(binding)) {
            // Linked outside accounts are retired; never mint for them.
            reply.status(403).send({ error: 'Linked accounts are no longer supported; migrate the account into this server' });
            return;
          }

          const accessJwt = await sessionService.mintAccessToken({
            canonicalAccountId,
            did: binding.atprotoDid,
            handle: binding.atprotoHandle,
            scope: 'full',
          });

          reply.status(200).send({
            accessJwt,
            did: binding.atprotoDid,
            handle: binding.atprotoHandle,
          });
        });

        // ---- Assemble XRPC server ----
        // Deployment alignment self-check: surface obvious misconfigs of
        // the PDS hostname advertised in com.atproto.server.describeServer
        // before the server starts taking traffic.
        assertAtPdsHostnameValid(config.atPdsHostname, logger);

        const xrpcServer = new DefaultAtXrpcServer({
          podRepo,
          repoReadiness,
          blobStore,
          blobLifecycle,
          accountStatus: async (did: string) => {
            const binding = await identityRepo?.getByAtprotoDid(did);
            // A binding still pointing at an outside PDS (retired linking, not yet
            // detached) is not hosted here: answer as for any unknown repo.
            if (binding && isExternalAtprotoBinding(binding)) throw XrpcErrors.repoNotFound(did);
            return binding?.status ?? null;
          },
          ...(blobStore.publicUrl ? { blobPublicUrl: (cid: string, mimeType: string) => blobStore.publicUrl!(cid, mimeType) } : {}),
          blobRedirectToPublicCopy: process.env["AT_BLOB_GETBLOB_REDIRECT"] !== "false",
          uploadBlobMaxBytes: Number(process.env["AT_BLOB_UPLOAD_MAX_BYTES"]) || AT_BLOB_MAX_BYTES,
          rejectLocationMetadata: process.env["AT_BLOB_REJECT_LOCATION_METADATA"] !== "false",
          handleResolutionReader,
          lookUpOutsideHandle: (handle) => observedAtIdentityResolver.resolveHandleToDid(handle),
          firehoseSubscriptions,
          identityRepo,
          serverConfig: {
            hostname:             config.atPdsHostname,
            availableUserDomains: parseAvailableUserDomains(process.env["AT_HANDLE_DOMAINS"], config.atPdsHostname),
            inviteCodeRequired:   parseInviteCodeRequired(process.env["AT_INVITE_CODE_REQUIRED"]),
            acceptsNewAccounts:   false,
          },
          didDocumentLookup: async (did: string) =>
            (await observedAtIdentityResolver.resolveDocument(did).catch(() => null))?.didDocument ?? null,
          sessionService,
          accountResolver: accountResolverForSession,
          passwordVerifier: passwordVerifierForSession,
          writeGateway,
        });

        // The spaces endpoints, once built below: moderators' takedowns in spaces go through them.
        let moderationSpaces: AtSpaceXrpc | null = null;
        let moderationSpaceAuthority: SpaceAuthority | null = null;
        registerAtXrpcRoutes(app, {
          xrpcServer,
          sessionService,
          oauthTokenVerifier,
          capabilityGate,
          ...(atPrivateStateXrpc ? { privateState: atPrivateStateXrpc } : {}),
          ...(atPlcIdentityXrpc ? { plcIdentity: atPlcIdentityXrpc } : {}),
          ...(atAccountServerXrpc ? { accountServer: atAccountServerXrpc } : {}),
          // Permissioned spaces (com.atproto.space.*): our accounts' own repos in spaces, kept in each Pod, and the
          // notice to the space host after each write. On by default; AT_SPACES_ENABLED=false turns it off.
          ...(process.env["AT_SPACES_ENABLED"] === "false"
            ? {}
            : (() => {
                // Spaces our accounts govern: members' notices, syncing services' credentials and their notices.
                const spaceSyncers = new SpaceSyncers({ redis: atRedis, logger });
                spaceSyncers.start();
                const resolveSpaceDidDocument = async (did: string, fresh: boolean) => {
                  if (fresh) await observedAtIdentityResolver.invalidate(did).catch(() => undefined);
                  return (await observedAtIdentityResolver.resolveDocument(did).catch(() => null))?.didDocument ?? null;
                };
                let spaceAuthority: SpaceAuthority | undefined;
                const spaceNotifier = new SpaceRepoNotifier({
                  redis: atRedis,
                  resolvePdsEndpoint: async (did) =>
                    (await observedAtIdentityResolver.resolveDocument(did).catch(() => null))?.pdsEndpoint ?? null,
                  isLocalAccount: async (did) => {
                    const binding = await identityRepo!.getByAtprotoDid(did).catch(() => null);
                    return Boolean(binding && !isExternalAtprotoBinding(binding));
                  },
                  accountStatus: async (did) => {
                    const binding = await identityRepo!.getByAtprotoDid(did);
                    if (!binding) return "gone";
                    return binding.status === "suspended" || binding.status === "deactivated" ? "held" : "active";
                  },
                  signServiceAuth: (req) => signingClient.signAtprotoServiceAuth(req),
                  deliverLocal: async (update) => {
                    if (!spaceAuthority) throw new Error("The space authority is not ready");
                    await spaceAuthority.processRepoUpdate(update);
                  },
                  logger,
                });
                spaceNotifier.start();
                const isLocalAtAccount = async (did: string) => {
                  const binding = await identityRepo!.getByAtprotoDid(did).catch(() => null);
                  return Boolean(binding && !isExternalAtprotoBinding(binding));
                };
                const spaceCredentials = new SpaceCredentials({
                  redis: atRedis,
                  resolveDidDocument: resolveSpaceDidDocument,
                  isLocalAccount: isLocalAtAccount,
                });
                spaceAuthority = new SpaceAuthority({
                  podRepo,
                  identityRepo: identityRepo!,
                  credentials: spaceCredentials,
                  syncers: spaceSyncers,
                  redis: atRedis,
                  resolveDidDocument: resolveSpaceDidDocument,
                  signCredential: (req) => signingClient.signAtprotoSpaceCredential(req),
                  signServiceAuth: (req) => signingClient.signAtprotoServiceAuth(req),
                  attestations: new ClientAttestationVerifier({ redis: atRedis }),
                  releaseBlobs: (did, change) => atSpaceXrpc.applyBlobs(did, change),
                  revoker: new SpaceCredentialRevoker({
                    redis: atRedis,
                    podRepo,
                    isLocalAccount: async (did) => {
                      const binding = await identityRepo!.getByAtprotoDid(did).catch(() => null);
                      return Boolean(binding && !isExternalAtprotoBinding(binding));
                    },
                    resolvePdsEndpoint: async (did) =>
                      (await observedAtIdentityResolver.resolveDocument(did).catch(() => null))?.pdsEndpoint ?? null,
                    signServiceAuth: (req) => signingClient.signAtprotoServiceAuth(req),
                    logger,
                  }),
                  logger,
                });
                const atSpaceXrpc: AtSpaceXrpc = new AtSpaceXrpc({
                    podRepo,
                    blobs: createSpaceBlobs(blobLifecycle, blobStore),
                    identityRepo: identityRepo!,
                    notifier: spaceNotifier,
                    credentials: spaceCredentials,
                    signDelegation: (req) => signingClient.signAtprotoSpaceDelegation(req),
                    authority: spaceAuthority,
                    screenRecord: async (record, uri) =>
                      (await (contentTermScreen ??= startContentTermScreen()).screenLocalAtproto(record, null, [], uri))
                        ?.appliedAction === "reject",
                    logger,
                  });
                moderationSpaces = atSpaceXrpc;
                moderationSpaceAuthority = spaceAuthority;
                return { spaces: atSpaceXrpc };
              })()),
          // Bluesky direct messages: chat.bsky.* goes to the chat service
          // with a service-auth token, the way Bluesky's own PDS does it.
          // On by default; AT_CHAT_PROXY_ENABLED=false turns it off.
          ...(process.env["AT_CHAT_PROXY_ENABLED"] === "false"
            ? {}
            : {
                chatProxy: (atChatProxy = new AtChatProxy({
                  signServiceAuth: (req) => signingClient.signAtprotoServiceAuth(req),
                  ...(process.env["AT_CHAT_SERVICE_DIDS"]
                    ? {
                        serviceDids: process.env["AT_CHAT_SERVICE_DIDS"]
                          .split(",")
                          .map((value) => value.trim())
                          .filter(Boolean),
                      }
                    : {}),
                })),
              }),
          // Reports made in the Bluesky app, and Paper's reports about Bluesky
          // accounts and posts: passed on to the labeler they are for.
          // On by default; AT_REPORT_PROXY_ENABLED=false turns it off.
          ...(process.env["AT_REPORT_PROXY_ENABLED"] === "false"
            ? {}
            : { reportProxy: createReportProxy({ signServiceAuth: (req) => signingClient.signAtprotoServiceAuth(req) }) }),
          // The Bluesky app's reads (timeline, threads, profiles, search,
          // notifications): app.bsky.* goes to Bluesky's AppView with a
          // service-auth token, as a PDS does. Preferences, mutes and bookmarks
          // stay here. On by default; AT_APPVIEW_PROXY_ENABLED=false turns it off.
          ...(process.env["AT_APPVIEW_PROXY_ENABLED"] === "false"
            ? {}
            : (() => {
                const appViewProxy = atAppViewProxy = createAppViewProxy({
                  signServiceAuth: (req) => signingClient.signAtprotoServiceAuth(req),
                  ...(process.env["AT_APPVIEW_SERVICE_DIDS"]
                    ? {
                        serviceDids: process.env["AT_APPVIEW_SERVICE_DIDS"]
                          .split(",")
                          .map((value) => value.trim())
                          .filter(Boolean),
                      }
                    : {}),
                });
                // The Bluesky app's notification list from the account's own Pod, the same list as every
                // other app. On by default; AT_POD_NOTIFICATIONS=false leaves it to the AppView.
                let notifications: AtNotificationXrpc | undefined;
                if (
                  process.env["AT_POD_NOTIFICATIONS"] !== "false" &&
                  process.env["ACTIVITYPODS_URL"] &&
                  process.env["ACTIVITYPODS_TOKEN"]
                ) {
                  try {
                    notifications = new AtNotificationXrpc({
                      pod: new HttpAtPodNotificationClient({
                        activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"],
                        bearerToken: process.env["ACTIVITYPODS_TOKEN"],
                      }),
                      appView: appViewProxy,
                      records: atRemoteRepoReader,
                      logger: {
                        warn: (meta, message) => logger.warn(meta, message),
                      },
                    });
                  } catch (error) {
                    logger.warn(
                      { error: error instanceof Error ? error.message : String(error) },
                      "Bluesky apps get Bluesky's notification list (no usable ActivityPods internal endpoint)",
                    );
                  }
                }
                // Mutes kept in the Pod, marked on the AppView's profile views so the Bluesky app hides them.
                const viewerMutes = atPodMuteClient
                  ? new AtViewerMutes({
                      source: atPodMuteClient,
                      lists: atListMembership,
                      logger: { warn: (meta, message) => logger.warn(meta, message) },
                    })
                  : undefined;
                return {
                  appViewProxy,
                  ...(notifications ? { notifications } : {}),
                  ...(viewerMutes ? { viewerMutes } : {}),
                };
              })()),
        });
        // Account and blob takedowns for this PDS; disabled without a token.
        registerAtAdminSubjectStatusRoutes(app, {
          adminToken: process.env["AT_ADMIN_BEARER_TOKEN"] || "",
          blobLifecycle,
          identityRepo,
        });
        xrpcServerForWebSocket = xrpcServer;

        // The XRPC routes exist: follow the sequencer (non-blocking; an
        // unreachable sequencer only delays frames) and plan relay crawls.
        sequencerTail.start();
        logger.info({ sequencerShard: config.atSequencerShard }, "ATProto firehose follows the Pod sequencer");

        // ---- Relay crawl (com.atproto.sync.requestCrawl) ----
        const crawlConfig = resolveRelayCrawlConfig({
          env: process.env,
          hostname: config.atPdsHostname,
          localFixture: config.atLocalFixture,
        });
        if (crawlConfig.ignoredRelays.length > 0) {
          logger.warn({ ignoredRelays: crawlConfig.ignoredRelays }, "ATPROTO_CRAWL_RELAYS entries that are not public hostnames were ignored");
        }
        if (crawlConfig.enabled) {
          const requester = new RelayCrawlRequester({
            hostname: crawlConfig.hostname,
            relays: crawlConfig.relays,
            logger: {
              info: (message, meta) => logger.info(meta || {}, message),
              warn: (message, meta) => logger.warn(meta || {}, message),
            },
          });
          relayCrawlRequester = requester;
          // Started once the HTTP server listens; the first round waits for the sequencer to answer.
          startRelayCrawl = () => requester.start(() => sequencerTail.whenReady());
          logger.info({ relays: crawlConfig.relays, hostname: crawlConfig.hostname }, "Relay crawl requests enabled");
        } else {
          logger.info({ reason: crawlConfig.disabledReason }, "Relay crawl requests disabled");
        }

        if (config.enableModerationBridgeApi) {
          const moderationRegistration = await registerModerationBridgeIntegration({
            app,
            logger,
            enabled: config.enableModerationBridgeApi,
            adminToken: config.mrfAdminToken,
            storeMode: config.mrfAdminStore,
            redisUrl: process.env["REDIS_URL"] ?? "redis://localhost:6379",
            redisPrefix: config.moderationBridgeRedisPrefix,
            identityBindingRepository: identityRepo,
            labelerDid: config.moderationLabelerDid,
            labelerSigningKeyHex: config.moderationLabelerSigningKeyHex || undefined,
            atAdminXrpcBaseUrl: config.moderationAtAdminXrpcBaseUrl || undefined,
            atAdminBearerToken: config.moderationAtAdminBearerToken || undefined,
            atAdminTimeoutMs: Number.isFinite(config.moderationAtAdminTimeoutMs)
              ? Math.max(1_000, config.moderationAtAdminTimeoutMs)
              : 5_000,
            activityPodsBaseUrl: process.env["ACTIVITYPODS_URL"] || undefined,
            activityPodsBearerToken: process.env["ACTIVITYPODS_TOKEN"] || undefined,
            activityPodsTimeoutMs: 5_000,
            activityPodsRetries: 3,
            activityPodsRetryBaseMs: 100,
            activityPodsRetryMaxMs: 2_000,
            internalBridgeToken: process.env["ACTIVITYPODS_TOKEN"] || undefined,
            canonicalPublisher,
            activityPubReportForwardingService: activityPubReportForwardingService || undefined,
            atprotoReportForwardingService: atprotoReportForwardingService || undefined,
            mediaTakedowns: {
              pipelineBaseUrl: process.env["MEDIA_PIPELINE_BLOB_BASE_URL"] || undefined,
              pipelineToken: process.env["MEDIA_PIPELINE_BLOB_TOKEN"] || undefined,
              setLocalBlobTakedown: async (did: string, cid: string, ref: string | null) => {
                const binding = await identityRepo?.getByAtprotoDid(did);
                if (!binding || isExternalAtprotoBinding(binding)) return false;
                await blobLifecycle.setTakedown(did, cid, ref);
                return true;
              },
            },
            postTakedowns: {
              localApHosts: [config.domain, process.env["ACTIVITYPODS_PUBLIC_URL"], process.env["ACTIVITYPODS_URL"]]
                .flatMap((value) => {
                  if (!value) return [];
                  try {
                    return [new URL(value.includes("://") ? value : `https://${value}`).host.toLowerCase()];
                  } catch {
                    return [];
                  }
                }),
              hostedAccount: async (did: string) => {
                const binding = await identityRepo?.getByAtprotoDid(did);
                if (!binding || isExternalAtprotoBinding(binding)) return null;
                return {
                  did,
                  canonicalAccountId: binding.canonicalAccountId,
                  webId: binding.webId,
                  ...(binding.atprotoHandle ? { handle: binding.atprotoHandle } : {}),
                };
              },
              // As the account's own com.atproto.repo.deleteRecord: the ActivityPub copy is deleted too.
              deleteHostedRecord: async (account, collection, rkey) => {
                if (!(await repoCommitService.recordExists(account.did, collection, rkey))) return false;
                await writeGateway.deleteRecord(
                  { repo: account.did, collection, rkey },
                  {
                    did: account.did,
                    canonicalAccountId: account.canonicalAccountId,
                    handle: account.handle ?? account.did,
                    scope: "full",
                  },
                );
                return true;
              },
              deleteHostedSpaceRecord: async (account, space, collection, rkey) => {
                if (!moderationSpaces) throw new Error("Spaces are off on this server");
                return moderationSpaces.moderatorDeleteRecord(account, space, collection, rkey);
              },
              setHostedSpaceHidden: async (account, space, hidden) => {
                const result = await podRepo.spaceCall(account.did, "spaceSetHidden", { space, hidden });
                moderationSpaces?.forgetSpaceHidden(space);
                // A hidden space keeps no outstanding read credential.
                if (hidden && result["changed"] === true) await moderationSpaceAuthority?.revokeCredentials(account, space, undefined);
                return { changed: result["changed"] === true };
              },
              removeFromSearch: async (stableDocId: string) => {
                if (!opensearchIndexer) return false;
                await opensearchIndexer.removeForModeration(stableDocId);
                return true;
              },
            },
          });
          moderationBridgeRedisClient = moderationRegistration.redisClient;
          moderationBridgeStore = moderationRegistration.store;
          moderationRemovedObjects = moderationRegistration.removedRemoteObjects;
        }

        if (activityPubReportForwardingService && config.enableActivityPubReportForwarder) {
          canonicalActivityPubReportForwarder = new CanonicalActivityPubReportForwarder(
            {
              brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092")
                .split(",")
                .map((broker) => broker.trim())
                .filter(Boolean),
              clientId: process.env["REDPANDA_CLIENT_ID"] || "fedify-sidecar",
              consumerGroupId: `${config.protocolBridgeConsumerGroupId}-canonical-ap-report-forwarder`,
              canonicalTopic: config.canonicalTopic,
            },
            activityPubReportForwardingService,
            {
              info: (message, meta) => logger.info(meta || {}, message),
              warn: (message, meta) => logger.warn(meta || {}, message),
              error: (message, meta) => logger.error(meta || {}, message),
            },
          );
          startupTasks.push({
            name: "start canonical ActivityPub report forwarder",
            start: async () => {
              await canonicalActivityPubReportForwarder!.start();
              logger.info("Canonical ActivityPub report forwarder started", {
                moderationActorUri,
                canonicalTopic: config.canonicalTopic,
              });
            },
          });
        }

        if (atprotoReportForwardingService && config.enableAtprotoReportForwarder) {
          canonicalAtprotoReportForwarder = new CanonicalAtprotoReportForwarder(
            {
              brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092")
                .split(",")
                .map((broker) => broker.trim())
                .filter(Boolean),
              clientId: process.env["REDPANDA_CLIENT_ID"] || "fedify-sidecar",
              consumerGroupId: `${config.protocolBridgeConsumerGroupId}-canonical-atproto-report-forwarder`,
              canonicalTopic: config.canonicalTopic,
            },
            atprotoReportForwardingService,
            {
              info: (message, meta) => logger.info(meta || {}, message),
              warn: (message, meta) => logger.warn(meta || {}, message),
              error: (message, meta) => logger.error(meta || {}, message),
            },
          );
          startupTasks.push({
            name: "start canonical ATProto report forwarder",
            start: async () => {
              await canonicalAtprotoReportForwarder!.start();
              logger.info("Canonical ATProto report forwarder started", {
                canonicalTopic: config.canonicalTopic,
              });
            },
          });
        }

        if (!config.atLocalFixture) {
          identityWarmupService = new IdentityWarmupService({
            backendBaseUrl: process.env["ACTIVITYPODS_URL"]!,
            bearerToken: process.env["ACTIVITYPODS_TOKEN"]!,
            identityBindingRepository: identityRepo,
            cursorStore: new RedisIdentityWarmCursorStore(atRedis),
            logger,
            intervalMs: config.identityWarmIntervalMs,
            batchLimit: config.identityWarmBatchLimit,
          });
        }

        startupTasks.push({
          name: "start AT runtime backplane",
          start: async () => {
            await atEventPublisher!.connect();

            if (config.enableAtExternalFirehose) {
              try {
                const externalFirehoseSources = parseAtExternalFirehoseSources(
                  process.env["AT_EXTERNAL_FIREHOSE_SOURCES"],
                );
                // No fetchImpl: the default client reaches public addresses only
                // (a DID document can name any host as its PDS).
                const externalIdentityResolver = new HttpAtIdentityResolver({
                  timeoutMs: config.externalPdsTimeoutMs,
                  maxAttempts: config.externalPdsMaxAttempts,
                  failedResolutionCacheTtlMs: 60_000,
                  // Documents are dropped on #identity events and refetched once
                  // when a signature fails, so they can be kept longer than 30 s.
                  didDocumentCacheTtlMs: 5 * 60_000,
                  didDocumentCacheMaxEntries: 20_000,
                  ...(atRedisClient ? {
                    redisCache: atRedisClient,
                    redisCacheTtlSeconds: config.didDocCacheTtlSeconds,
                  } : {}),
                });
                const externalCommitVerifier = new ProductionAtCommitVerifier({
                  identityResolver: externalIdentityResolver,
                  repoRegistry,
                });
                // Hashtags across everything the relays send, for trending; AT_INGRESS_TAG_COUNTS=false turns it off.
                const relayTagCounts = /^(false|off|0|no)$/i.test(process.env["AT_INGRESS_TAG_COUNTS"] ?? "")
                  ? undefined
                  : new RelayTagCounts(atRedis as any, { logger: { warn: (message, meta) => logger.warn(meta || {}, message) } });
                relayTagCounts?.start();
                const relayTagPosts = relayTagCounts && new RelayTagPosts(atRedis as any, { logger: { warn: (message, meta) => logger.warn(meta || {}, message) } });
                relayTagPosts?.start();
                // Likes and reposts across everything the relays send, for popular posts; AT_INGRESS_POST_COUNTS=false turns it off.
                const relayPostCounts = /^(false|off|0|no)$/i.test(process.env["AT_INGRESS_POST_COUNTS"] ?? "")
                  ? undefined
                  : new RelayPostCounts(atRedis as any, { logger: { warn: (message, meta) => logger.warn(meta || {}, message) } });
                relayPostCounts?.start();
                // Videos the same people like, for Clips; AT_INGRESS_LIKED_TOGETHER=false turns it off.
                const likedTogether = /^(false|off|0|no)$/i.test(process.env["AT_INGRESS_LIKED_TOGETHER"] ?? "")
                  ? undefined
                  : new LikedTogether(atRedis as any, { logger: { info: (message, meta) => logger.info(meta || {}, message), warn: (message, meta) => logger.warn(meta || {}, message) } });
                void likedTogether?.start();
                // Web pages posts link to across everything the relays send, for trending links and who talks about one; AT_INGRESS_LINK_COUNTS=false turns it off.
                const relayLinks = /^(false|off|0|no)$/i.test(process.env["AT_INGRESS_LINK_COUNTS"] ?? "")
                  ? undefined
                  : {
                    counts: new RelayLinkCounts(atRedis as any, { logger: { warn: (message, meta) => logger.warn(meta || {}, message) } }),
                    posts: new RelayTagPosts(atRedis as any, { by: POSTS_BY_PAGE, logger: { warn: (message, meta) => logger.warn(meta || {}, message) } }),
                  };
                relayLinks?.counts.start();
                relayLinks?.posts.start();
                const packOptOuts = process.env["ACTIVITYPODS_URL"] && process.env["ACTIVITYPODS_TOKEN"]
                  ? new PackOptOutObserver({
                    getSync: () => starterPackAtSync,
                    tellPod: packLeftNotifier(process.env["ACTIVITYPODS_URL"], process.env["ACTIVITYPODS_TOKEN"]),
                    logger: { warn: (message, meta) => logger.warn(meta || {}, message) },
                  })
                  : null;
                const externalIngressBootstrap = buildAtExternalFirehoseBootstrap({
                  runtimeConfig: {
                    brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092")
                      .split(",")
                      .map((broker) => broker.trim())
                      .filter(Boolean),
                    clientId: process.env["REDPANDA_CLIENT_ID"] || "fedify-sidecar",
                    consumerGroupId: config.atExternalFirehoseConsumerGroupId,
                    rawTopic: config.atExternalFirehoseRawTopic,
                    sources: externalFirehoseSources,
                    verifyConcurrency: Number.parseInt(process.env["AT_INGRESS_VERIFY_CONCURRENCY"] ?? "", 10) || 32,
                  },
                  redis: atRedis as any,
                  eventPublisher: eventPublisherAdapter,
                  repoRegistry,
                  commitVerifier: externalCommitVerifier,
                  logger: {
                    info: (message, meta) => logger.info(meta || {}, message),
                    warn: (message, meta) => logger.warn(meta || {}, message),
                    error: (message, meta) => logger.error(meta || {}, message),
                  },
                  identityResolver: externalIdentityResolver,
                  syncRebuilderOptions: {
                    timeoutMs: config.externalPdsTimeoutMs,
                    maxAttempts: config.externalPdsMaxAttempts,
                    isBlockedHost: (host) => queue ? queue.isDomainBlocked(host) : Promise.resolve(false),
                  },
                  // AT_INGRESS_BACKGROUND_RESYNC=false re-syncs inside intake batches again; what is
                  // already queued is still finished in the background.
                  backgroundResync: {
                    enabled: !/^(false|off|0|no)$/i.test(process.env["AT_INGRESS_BACKGROUND_RESYNC"] ?? ""),
                  },
                  threadBackfill: {
                    // With AT_INGRESS_RELEVANCE=all every post arrives anyway.
                    enabled: process.env["AT_THREAD_BACKFILL"] !== "false"
                      && resolveAtIngressRelevanceMode(process.env["AT_INGRESS_RELEVANCE"]) !== "all",
                    appViewUrl: process.env["AT_THREAD_BACKFILL_APPVIEW_URL"] ?? "https://public.api.bsky.app",
                    // Local accounts' posts reach us through our own PDS path.
                    ...(identityRepo ? {
                      isLocalDid: (() => {
                        const directory = new IdentityBindingLocalAtDidDirectory(identityRepo);
                        return async (did: string) => (await directory.localDidStatus(did)) !== null;
                      })(),
                    } : {}),
                    constellationUrl: process.env["AT_THREAD_BACKFILL_CONSTELLATION_URL"] || null,
                    limits: {
                      maxPosts: Number.parseInt(process.env["AT_THREAD_BACKFILL_MAX_POSTS"] ?? "", 10) || undefined,
                      threadCooldownSeconds: Number.parseInt(process.env["AT_THREAD_BACKFILL_THREAD_COOLDOWN_SECONDS"] ?? "", 10) || undefined,
                      postCooldownSeconds: Number.parseInt(process.env["AT_THREAD_BACKFILL_POST_COOLDOWN_SECONDS"] ?? "", 10) || undefined,
                      maxConcurrentPasses: Number.parseInt(process.env["AT_THREAD_BACKFILL_MAX_PASSES"] ?? "", 10) || undefined,
                    },
                    onEvent: (event) => {
                      if (event.kind === "post") promMetrics.atThreadBackfillPosts.inc({ outcome: event.outcome, route: event.route });
                      else promMetrics.atThreadBackfillPasses.inc({ outcome: event.outcome });
                    },
                  },
                  // Without the AP inbound worker there is no full spam evaluator; ATProto posts still get the
                  // operator's content terms through one that runs only those.
                  spamEvaluator: spamEvaluator ?? new SpamEvaluator(() => null, null, null,
                    contentTermScreen ??= startContentTermScreen()),
                  relevancePolicy: atIngressRelevance.policy,
                  tagCounts: relayTagCounts,
                  postCounts: relayPostCounts,
                  likedTogether,
                  tagPosts: relayTagPosts,
                  feedCounts: relayFeedCounts,
                  // Finding packs people link to doesn't depend on counting links for Trending.
                  links: relayLinks || packLinks ? {
                    counts: {
                      observe: (did, blocks) => {
                        relayLinks?.counts.observe(did, blocks);
                        packLinks?.observeBlocks(blocks);
                      },
                    },
                    posts: { observe: (did, blocks, ops) => relayLinks?.posts.observe(did, blocks, ops) },
                  } : undefined,
                  // AT_INGRESS_PREFILTER=false queues every relay frame again and filters afterwards.
                  prefilter: !/^(false|off|0|no)$/i.test(process.env["AT_INGRESS_PREFILTER"] ?? ""),
                  // AT_RELAY_SINGLE=false listens to every configured relay at once instead of one with backups.
                  singleRelay: !/^(false|off|0|no)$/i.test(process.env["AT_RELAY_SINGLE"] ?? ""),
                  relayIdleMs: envPositiveInt("AT_RELAY_IDLE_SECONDS", 60) * 1000,
                  conversationRecheck,
                  commitObserver: {
                    observeVerifiedCommit: (commit) => {
                      void packOptOuts?.observe(commit);
                      return atBlockRelations.observe({
                        repoDid: commit.did,
                        operation: commit.operation,
                        collection: commit.collection,
                        rkey: commit.rkey,
                        record: commit.record,
                        source: "network",
                      });
                    },
                  },
                });

                requireVerifiedExternalFirehoseReady(externalIngressBootstrap);
                if (externalIngressBootstrap.kind === "ready" && externalAtIngestionFence.isFenced) {
                  logger.warn("External AT firehose intake not started: ingestion mode authority was lost");
                } else if (externalIngressBootstrap.kind === "ready") {
                  await externalIngressBootstrap.runtime.start();
                  atPostReader = externalIngressBootstrap.threadBackfill;
                  const memoryAt = resolveMemoryAtWebhookConfig(process.env);
                  if (memoryAt.enabled) {
                    atIngressToMemory = new AtIngressToMemory({
                      brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092").split(",").map((broker) => broker.trim()).filter(Boolean),
                      clientId: process.env["REDPANDA_CLIENT_ID"] || "fedify-sidecar",
                      groupId: process.env["MEMORY_AT_CONSUMER_GROUP_ID"] || "fedify-at-ingress-to-memory-v1",
                      topic: config.protocolBridgeAtVerifiedIngressTopic,
                      url: memoryAt.url,
                      secret: memoryAt.secret,
                      onDelivered: (outcome, events) => promMetrics.memoryAtWebhookEvents.inc({ outcome }, events),
                    }, { info: (message, meta) => logger.info(meta || {}, message), warn: (message, meta) => logger.warn(meta || {}, message) });
                    atIngressToMemory.start().catch((error) => logger.error("ATProto posts are not passed on to Memory: the consumer did not start", {
                      error: error instanceof Error ? error.message : String(error),
                    }));
                  } else if (memoryAt.reason) {
                    logger.error("ATProto posts are not passed on to Memory: fix the configuration", { reason: memoryAt.reason });
                  }
                  atExternalFirehoseRuntime = externalIngressBootstrap.runtime;
                  if (!externalAtIngestionFence.registerSyncIntake(atExternalFirehoseRuntime)) {
                    logger.warn("External AT firehose intake stopped: ingestion mode authority was lost during startup");
                  } else {
                    logger.info(
                      {
                        enableAtExternalFirehose: true,
                        sourceCount: externalIngressBootstrap.sources.length,
                        rawTopic: config.atExternalFirehoseRawTopic,
                        consumerGroupId: config.atExternalFirehoseConsumerGroupId,
                        relevance: externalIngressBootstrap.relevancePolicy.mode,
                      },
                      "External AT firehose intake started",
                    );
                  }
                } else {
                  logger.warn(
                    {
                      enableAtExternalFirehose: true,
                      sourceCount: externalIngressBootstrap.sources.length,
                      rawTopic: config.atExternalFirehoseRawTopic,
                      consumerGroupId: config.atExternalFirehoseConsumerGroupId,
                      bootstrapStatus: externalIngressBootstrap.kind,
                      bootstrapReason: externalIngressBootstrap.reason,
                    },
                    `External AT firehose intake requested but not started: ${externalIngressBootstrap.message}`,
                  );
                }
              } catch (error: unknown) {
                // Do not claim a healthy application when the explicitly
                // selected authoritative source failed to start.
                logger.error({
                  enableAtExternalFirehose: true,
                  errorCode: error instanceof Error ? error.name : "UNKNOWN",
                }, "External verified AT firehose startup failed");
                throw new Error("External verified AT firehose startup failed", {cause: error});
              }
            }

            if (stories) {
              const storyConsumer = (name: string, topic: string, select: typeof storyEventsOf) => new AtIngressToMemory({
                brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092").split(",").map((broker) => broker.trim()).filter(Boolean),
                clientId: process.env["REDPANDA_CLIENT_ID"] || "fedify-sidecar",
                groupId: `fedify-${name}-v1`,
                topic,
                url: "",
                secret: "",
                select,
                forwarder: stories!,
                to: { name: "the Pod", clientId: name },
              }, { info: (message, meta) => logger.info(meta || {}, message), warn: (message, meta) => logger.warn(meta || {}, message) });
              storyConsumers = [
                storyConsumer("own-stories-to-pod", config.protocolBridgeAtCommitTopic, ownStoryEventsOf),
                ...(atExternalFirehoseRuntime ? [storyConsumer("stories-to-pod", config.protocolBridgeAtVerifiedIngressTopic, storyEventsOf)] : []),
              ];
              for (const consumer of storyConsumers) {
                consumer.start().catch((error) => logger.error("Stories are not passed on to the Pod: a consumer did not start", {
                  error: error instanceof Error ? error.message : String(error),
                }));
              }
            }

            // Outside accounts' posts reach Memory from at.ingress.v1; our own accounts' only stand in at.commit.v1.
            const memoryOwnAt = resolveMemoryAtWebhookConfig(process.env);
            if (memoryOwnAt.enabled && !/^(false|off|0|no)$/iu.test(process.env["MEMORY_OWN_AT_POSTS"]?.trim() ?? "")) {
              ownAtPostsToMemory = new AtIngressToMemory({
                brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092").split(",").map((broker) => broker.trim()).filter(Boolean),
                clientId: process.env["REDPANDA_CLIENT_ID"] || "fedify-sidecar",
                groupId: "fedify-own-at-posts-to-memory-v1",
                topic: config.protocolBridgeAtCommitTopic,
                url: memoryOwnAt.url,
                secret: memoryOwnAt.secret,
                select: ownPostsForMemory,
                onDelivered: (outcome, events) => promMetrics.memoryAtWebhookEvents.inc({ outcome }, events),
              }, { info: (message, meta) => logger.info(meta || {}, message), warn: (message, meta) => logger.warn(meta || {}, message) });
              ownAtPostsToMemory.start().catch((error) => logger.error("Own accounts' ATProto posts are not passed on to Memory: the consumer did not start", {
                error: error instanceof Error ? error.message : String(error),
              }));
            }

            if (protocolBridgeRuntime) {
              await protocolBridgeRuntime.start();
              oldPostsPublisher?.start();

              logger.info("Protocol bridge runtime enabled", {
                enableApToAt: config.enableProtocolBridgeApToAt,
                enableAtToAp: config.enableProtocolBridgeAtToAp,
                apSourceTopic: config.protocolBridgeApSourceTopic,
                atCommitTopic: config.protocolBridgeAtCommitTopic,
                atVerifiedIngressTopic: config.protocolBridgeAtVerifiedIngressTopic,
                apIngressTopic: config.protocolBridgeApIngressTopic,
              });
            }

            if (identityWarmupService) {
              identityWarmupService.start();

              logger.info("AT identity warmup enabled", {
                backendBaseUrl: process.env["ACTIVITYPODS_URL"],
                intervalMs: config.identityWarmIntervalMs,
                batchLimit: config.identityWarmBatchLimit,
              });
            }

            if (config.enableAtJetstream) {
              atJetstreamService = new AtJetstreamService(
                atEventPublisher!,
                {
                  url: config.atJetstreamUrl,
                  publishTopic: config.atJetstreamPublishTopic,
                  maxEvents: config.atJetstreamMaxEvents,
                },
                {
                  info: (message, meta) => logger.info(meta ?? {}, message),
                  warn: (message, meta) => logger.warn(meta ?? {}, message),
                  error: (message, meta) => logger.error(meta ?? {}, message),
                },
              );
              atJetstreamService.onMaxEvents(() => {
                logger.info("Jetstream maxEvents reached — initiating graceful shutdown");
                process.emit("SIGTERM");
              });
              if (externalAtIngestionFence.registerJetstream(atJetstreamService)) {
                atJetstreamService.start();

                logger.info("AT Jetstream intake started", {
                  endpoint: safeJetstreamEndpointLabel(config.atJetstreamUrl),
                  publishTopic: config.atJetstreamPublishTopic,
                  maxEvents: config.atJetstreamMaxEvents ?? null,
                });
              } else {
                logger.warn("AT Jetstream intake not started: ingestion mode authority was lost");
              }
            }
          },
        });

        if (config.atLocalFixture) {
          logger.warn(
            "AT_LOCAL_FIXTURE=true — LocalAtPasswordVerifier and LocalAtSigningService are active. " +
            "This mode bypasses ActivityPods auth and uses Redis-stored fixture keys. " +
            "NEVER use in production."
          );
        }

        logger.info("AT XRPC server routes registered", {
          hostname:              config.atPdsHostname,
          writeEndpointsEnabled: true,
          sessionEndpointEnabled,
          localFixtureMode:      config.atLocalFixture,
        });
      } catch (err: any) {
        logger.error({
          error: err.message,
          stack: err.stack,
        }, "Failed to initialise AT XRPC server");
        // An externally requested Sync/Jetstream source cannot silently
        // disappear behind a partially initialized HTTP sidecar.
        if (externalAtIngestionSource !== "disabled") throw err;
      }
    }

    if (xrpcServerForWebSocket) {
      attachSubscribeReposWebSocket(app, xrpcServerForWebSocket, {
        maxConnectionsPerIp: config.atFirehoseMaxConnectionsPerIp,
        trustProxy: config.atFirehoseTrustedProxyHops ?? true,
      });
    }
    if (streamSubscriptionService) {
      attachFeedStreamWebSocket(app, streamSubscriptionService, {
        capabilityGate,
        checkStreamEntitlement,
      });
    }

    // Start HTTP server only after all HTTP and WebSocket routes are registered.
    if (config.startupMode === "blocking") {
      await runStartupTasks(startupTasks);
    }

    if (shutdownState.active) return;
    await app.listen({ port: config.port, host: config.host });
    if (shutdownState.active) return;

    if (process.env["REDPANDA_READER_ALERTS"] !== "false") {
      const alertRedis = new Redis(process.env["REDIS_URL"] ?? "redis://localhost:6379");
      alertRedis.on("error", (err: Error) => logger.error("Reader alert Redis error", { error: err.message }));
      const podUrl = process.env["ACTIVITYPODS_URL"];
      const token = process.env["ACTIVITYPODS_TOKEN"];
      streamReaderWatch = startStreamReaderWatch({
        brokers: (process.env["REDPANDA_BROKERS"] || "localhost:9092").split(",").map((broker) => broker.trim()).filter(Boolean),
        clientId: process.env["REDPANDA_CLIENT_ID"] || "fedify-sidecar",
        store: alertRedis,
        alert: podUrl && token ? operatorAlertToPod({ podUrl, token }) : async () => false,
        logger,
        onLag: (labels, waiting) => promMetrics.streamLag.set(labels, waiting),
      });
    }

    // XRPC is listening: relays may be asked to crawl once the sequencer answers.
    startRelayCrawl?.();

    logger.info(`Fedify Sidecar listening on ${config.host}:${config.port}`);
    logger.info(`Metrics available at http://${config.host}:${config.port}/metrics`);
    logger.info("Configuration summary", {
      domain: config.domain,
      providerProfile,
      startupMode: config.startupMode,
      enableOutboundWorker: config.enableOutboundWorker,
      enableInboundWorker: config.enableInboundWorker,
      enableOpenSearchIndexer: config.enableOpenSearchIndexer,
      enableMediaAssetSync: config.enableMediaAssetSync,
      enableEntryway: config.enableEntryway,
    });

    if (config.startupMode === "background") {
      logger.info("HTTP server is listening while background startup continues", {
        pendingStartupTasks: startupTasks.map((task) => task.name),
      });

      void (async () => {
        try {
          await runStartupTasks(startupTasks);
          if (shutdownState.active) return;
          markStartupReady();
          populateCapabilityHealthGauges(providerCapabilitiesDocument);
          logger.info("Background startup completed", {
            startup: snapshotStartupState(),
          });
        } catch (error: any) {
          logger.error(
            {
              error: error?.message || String(error),
              startup: snapshotStartupState(),
            },
            "Background startup failed",
          );
          if (externalAtIngestionSource !== "disabled") {
            await shutdown("external-ingestion-startup-failed");
          }
        }
      })();
    } else {
      if (shutdownState.active) return;
      markStartupReady();
      populateCapabilityHealthGauges(providerCapabilitiesDocument);
      logger.info("Startup completed", {
        startup: snapshotStartupState(),
      });
    }

  } catch (error: any) {
    logger.error({ error: error.message, stack: error.stack }, "Failed to start Fedify Sidecar");
    process.exit(1);
  }
}

/**
 * Normalize headers to lowercase keys
 */
/**
 * Graceful shutdown handler
 */
async function shutdown(signal: ShutdownReason): Promise<void> {
  if (!shutdownState.begin(signal)) {
    logger.warn("Shutdown already in progress");
    return;
  }
  logger.info(`Received ${signal}, starting graceful shutdown...`);

  const shutdownTimeout = setTimeout(() => {
    logger.error("Shutdown timeout exceeded, forcing exit");
    process.exit(1);
  }, 30000);

  try {
    // First, so that readers stopping below aren't taken for stuck ones.
    streamReaderWatch?.stop();
    await federationTraffic?.stop();

    // Stop relay subscription service
    if (apRelaySubscriptionService) {
      apRelaySubscriptionService.shutdown();
      logger.info("AP relay subscription service stopped");
    }

    if (streamSubscriptionService) {
      streamSubscriptionService.shutdown();
      logger.info("Feed stream subscription service stopped");
    }

    if (publicStreams) {
      await publicStreams.stop().catch(() => undefined);
    }
    if (feedStreamKafkaConsumer) {
      await feedStreamKafkaConsumer.shutdown();
      logger.info("Feed stream Kafka consumer stopped");
    }

    await atIngressToMemory?.stop();
    await ownAtPostsToMemory?.stop();
    await Promise.all(storyConsumers.map((consumer) => consumer.stop()));
    await samePostsToMemory?.stop();
    if (unifiedFeedBridge) {
      await unifiedFeedBridge.shutdown();
      logger.info("Unified feed bridge stopped");
    }

    if (fep3ab2Runtime) {
      await fep3ab2Runtime.shutdown();
      logger.info("FEP-3ab2 runtime stopped");
    }

    if (entrywayRecoveryWorker) {
      await entrywayRecoveryWorker.stop();
      entrywayRecoveryWorker = null;
      logger.info("Entryway recovery worker stopped");
    }

    if (entrywayPostgres) {
      await entrywayPostgres.pool.end();
      entrywayPostgres = null;
      logger.info("Entryway Redis client disconnected");
    }

    if (atJetstreamService) {
      atJetstreamService.shutdown();
      logger.info("AT Jetstream service stopped");
    }

    if (canonicalActivityPubReportForwarder) {
      await canonicalActivityPubReportForwarder.stop();
      canonicalActivityPubReportForwarder = null;
      logger.info("Canonical ActivityPub report forwarder stopped");
    }

    if (canonicalAtprotoReportForwarder) {
      await canonicalAtprotoReportForwarder.stop();
      canonicalAtprotoReportForwarder = null;
      logger.info("Canonical ATProto report forwarder stopped");
    }

    if (relayCrawlRequester) {
      relayCrawlRequester.stop();
      relayCrawlRequester = null;
    }

    if (atAccountDeletionBlobSweeper) {
      await atAccountDeletionBlobSweeper.stop();
      atAccountDeletionBlobSweeper = null;
    }

    if (atSequencerTail) {
      await atSequencerTail.stop();
      atSequencerTail = null;
      logger.info("ATProto sequencer tail stopped");
    }

    if (atFirehoseSubscriptions) {
      await atFirehoseSubscriptions.closeAll();
      atFirehoseSubscriptions = null;
    }

    if (atExternalFirehoseRuntime) {
      // Shares the stop the fence may already have started on authority loss.
      await externalAtIngestionFence.stopSyncIntake();
      atExternalFirehoseRuntime = null;
      logger.info("External AT firehose runtime stopped");
    }

    await oldPostsPublisher?.stop();
    if (protocolBridgeRuntime) {
      await protocolBridgeRuntime.stop();
      protocolBridgeRuntime = null;
      logger.info("Protocol bridge runtime stopped");
    }

    // Stop workers first
    if (outboxIntentWorker) {
      await outboxIntentWorker.stop();
      logger.info("Outbox intent worker stopped");
    }

    if (originReconciliationWorker) {
      await originReconciliationWorker.stop();
      logger.info("Origin reconciliation worker stopped");
    }

    if (outboundWorker) {
      await outboundWorker.stop();
      logger.info("Outbound worker stopped");
    }

    if (inboundWorker) {
      await inboundWorker.stop();
      logger.info("Inbound worker stopped");
    }

    if (mediaAssetSyncConsumer) {
      await mediaAssetSyncConsumer.stop();
      mediaAssetSyncConsumer = null;
      logger.info("Media asset sync consumer stopped");
    }

    if (opensearchIndexer) {
      await opensearchIndexer.stop();
      logger.info("OpenSearch indexer stopped");
    }

    // After the workers that screen posts have stopped: write the last content-term counts.
    listsInForce?.stop();
    if (contentTermScreen) {
      await contentTermScreen.stop();
      logger.info("Content term counts flushed");
    }

    // Disconnect queue
    if (queue) {
      await queue.disconnect();
      logger.info("Redis Streams queue disconnected");
    }

    // Close write-result store (drains pending waiters + quits subscriber)
    if (writeResultStore) {
      await writeResultStore.close();
      logger.info("Write result store closed");
    }

    if (identityWarmupService) {
      await identityWarmupService.stop();
      identityWarmupService = null;
      logger.info("Identity warmup service stopped");
    }

    packLinks?.stop();
    packLinks = null;

    if (searchIndexerRedis) {
      await searchIndexerRedis.quit().catch(() => searchIndexerRedis!.disconnect());
      searchIndexerRedis = null;
      logger.info("Search indexer Redis client disconnected");
    }

    if (mrfAdminRedisClient) {
      await mrfAdminRedisClient.quit().catch(() => mrfAdminRedisClient!.disconnect());
      mrfAdminRedisClient = null;
      logger.info("MRF admin Redis client disconnected");
    }

    if (moderationBridgeRedisClient) {
      await moderationBridgeRedisClient.quit().catch(() => moderationBridgeRedisClient!.disconnect());
      moderationBridgeRedisClient = null;
      logger.info("Moderation bridge Redis client disconnected");
    }

    // Keep the fleet-mode heartbeat until both external subscribers have
    // stopped, then allow the shared admission marker to expire by TTL.
    if (externalAtModeGate) {
      externalAtModeGate.stop();
      externalAtModeGate = null;
    }

    // Quit shared AT Redis client
    if (atRedisClient) {
      await atRedisClient.quit().catch(() => atRedisClient!.disconnect());
      logger.info("AT Redis client disconnected");
    }

    if (atEventPublisher) {
      await atEventPublisher.disconnect();
      atEventPublisher = null;
      logger.info("AT event publisher disconnected");
    }

    clearTimeout(shutdownTimeout);
    logger.info("Graceful shutdown completed", { exitCode: shutdownState.exitCode });
    process.exit(shutdownState.exitCode);
  } catch (error: any) {
    logger.error("Error during shutdown", { error: error.message });
    clearTimeout(shutdownTimeout);
    process.exit(1);
  }
}

// Start the application
main();
