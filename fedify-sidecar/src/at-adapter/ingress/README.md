# AT Protocol Ingress Pipeline (Phase 5.5)

This directory contains the full intake pipeline for federated AT Protocol content.

## Architecture

1. **AtFirehoseConsumer**: Connects to an upstream relay (e.g. `wss://relay.bsky.network`), handles ping/pong, exponential backoff, and tracks cursors.
   **AtRelaySelector**: Every relay sends the whole network (about 7 GB an hour each), so of the relays in `AT_EXTERNAL_FIREHOSE_SOURCES` only one is connected, the first in the list to begin with. When it sends nothing usable for a minute (`AT_RELAY_IDLE_SECONDS`, 60; set it higher when your relays are small and quiet), the next one takes over from its newest frame, and followed accounts are checked for what they posted in between. The relay in use is remembered in Redis (`at:firehose:active-relay`) and is kept until it fails too. `pds|` sources are always connected. `AT_RELAY_SINGLE=false` connects to every relay at once.
2. **AtFirehoseDecoder**: Cheaply decodes CBOR headers to route events.
3. **AtIngressEventClassifier**: Deduplicates events by source sequence in a bounded sliding window.
4. **AtIngressRelevancePolicy**: Decides, before any CAR, signature or DID work, which relay frames matter here: repos local accounts follow (kept current from local follow writes, seeded from the alias store) or an operator pinned (`at:ingress:allowlist:did:<did>`), records that reference a local account (replies, mentions, quotes, likes, reposts, follows, blocks), and later deletes or account changes of a repo that interacted (marker TTL `AT_INGRESS_INTERACTION_TTL_SEC`, default 7 days). Echoes of repos this server hosts are dropped. Repo heads are stored only for repos admitted as a whole. `AT_INGRESS_RELEVANCE=all` restores verify-everything intake. The same policy is asked first by **AtFirehosePrefilter**, before a frame is written to `at.firehose.raw.v1`, because a relay cannot filter and well over 99% of its frames are not needed. It keeps a frame when unsure (no DID, failed lookup, or a repo that had a frame kept in the last hour) and the verifier decides again on what is kept; `fedify_at_firehose_prefilter_total` counts the outcomes. `AT_INGRESS_PREFILTER=false` queues every frame again: give the raw topic disk for the whole network first.
   Two things here serve people looking for someone to follow. A **topic sample** (`discovery/TopicSample.ts`) takes a capped number of new posts on the onboarding topics from accounts nobody here follows: 300 an hour in all, 18 per hashtag an hour, 3 per author a day (`AT_INGRESS_TOPIC_SAMPLE_PER_HOUR`, `AT_INGRESS_TOPIC_SAMPLE_TAGS`, off with `AT_INGRESS_TOPIC_SAMPLE=false`). Sampled posts carry `admission: "topic_sample"`: search indexes them, the bridge skips them, and nothing more is fetched for them. **Hashtag counts** (`discovery/RelayTagCounts.ts`) note how many different people used each hashtag across everything the relays send, for trending; only the counts are kept (`AT_INGRESS_TAG_COUNTS=false` turns them off, and they need the prefilter). **Post counts** (`discovery/RelayPostCounts.ts`) note in the same way how many different people liked or reposted each post, for popular posts (`AT_INGRESS_POST_COUNTS=false`). **Feed counts** (`discovery/RelayFeedCounts.ts`) do the same for likes of custom feeds, together with accounts here that follow one, for trending feeds (`AT_INGRESS_FEED_COUNTS=false`). **Videos liked together** (`discovery/LikedTogether.ts`) find which videos the same people like, for Clips: of each video's likers only a small sample of scrambled numbers is kept, until a day after its last like (`AT_INGRESS_LIKED_TOGETHER=false`).
5. **AtIngressVerifier**: Cryptographically verifies commits, re-resolves identities, and rebuilds sync state.
6. **AtThreadBackfill**: A verified reply brings in the rest of its conversation: its parent, the thread's first post, then the thread's other posts as an index lists them (an AppView's `getPostThread`, `AT_THREAD_BACKFILL_APPVIEW_URL`, default `https://public.api.bsky.app`, which also gives like/repost/reply/quote counts; or a Constellation backlink index when `AT_THREAD_BACKFILL_CONSTELLATION_URL` is set). Every post is read from its author's own PDS with `com.atproto.sync.getRecord` and proven against the repo's signed commit; the index is only a list of addresses. A PDS host blocked here is never contacted, replies the first post's author hid are left out, the spam screen runs per post, and local accounts' posts are skipped. Posts come out on `at.ingress.v1` with `admission: "thread_backfill"` (search indexes them; the protocol bridge does not deliver them). One pass per thread per `AT_THREAD_BACKFILL_THREAD_COOLDOWN_SECONDS` (900), a post read again at most every `AT_THREAD_BACKFILL_POST_COOLDOWN_SECONDS` (21,600) except the first post, `AT_THREAD_BACKFILL_MAX_POSTS` (300) per pass, `AT_THREAD_BACKFILL_MAX_PASSES` (4) at once. `AT_THREAD_BACKFILL=false` turns it off.
7. **AtIngressResyncQueue / AtIngressResyncWorker**: Repos whose commit chain broke are re-synced in the background, so one slow PDS can't hold up other accounts. The repo gets a job in Redis (`at:ingress:resync:v1:*`), and its frames are parked behind it. A worker re-anchors the repo from its PDS, publishes the records written in between, stores the new head and then replays the parked frames in order. Workers hold a repo under a lease, so another replica takes over after a crash; a frame leaves Redis only once it was handled. When the PDS does not answer, frames stay parked for up to 5 minutes (not while an `#account` or `#identity` frame waits), then they are handled without the re-sync (commits go to `at.verify-failed.v1`) and it is retried with growing pauses for 24 hours. One repo may park 500 frames or 8 MiB, all together 128 MiB. `AT_INGRESS_BACKGROUND_RESYNC=false` re-syncs new repos in place again and only finishes what is queued. After running a release without this queue, delete the `at:ingress:resync:v1:*` keys before deploying one with it again, or old parked frames are replayed over newer state.
7. **AtIngressWebhookForwarder**: Forwards fully verified `at.ingress.v1` events to downstream consumers (like the Memory UI) via HMAC-authenticated HTTP webhooks with exponential backoff retries.

Verified `at.ingress.v1` events (and local `at.commit.v1` commits) are also indexed by the search indexer into `public-content-v1` alongside ActivityPub content (`SEARCH_INDEXER_AT_ENABLED=false` turns this off).

## Local Testing

You can run the entire pipeline locally without needing a live AT Firehose or a running Memory UI instance. The local test harness spins up a mock WebSocket firehose, runs the pipeline in-memory, and catches the output with a mock webhook receiver.

To run the test harness:

```bash
npm run test:harness
```

### What the harness does:
1. Starts a **Mock AT Firehose** on `ws://localhost:8999` emitting a `#commit` event every 2 seconds.
2. Starts a **Mock Webhook Receiver** on `http://localhost:8998/at/webhook/ingress`.
3. Boots the **Ingress Pipeline** with in-memory dependencies (no Redis/RedPanda required).
4. Connects the pipeline to the mock firehose.
5. You will see the events flow from the mock firehose $\rightarrow$ consumer $\rightarrow$ verifier $\rightarrow$ webhook forwarder $\rightarrow$ mock receiver.

## Production Setup

In production, the `AtIngressWebhookForwarder` must be registered with the downstream URL and a shared secret:

```typescript
const forwarder = new AtIngressWebhookForwarder();

forwarder.registerEndpoint({
  id: 'memory-ui',
  url: 'https://api.memory.app/at/webhook/ingress',
  secret: process.env.FIREHOSE_BRIDGE_SECRET, // Must match the downstream API
});
```
