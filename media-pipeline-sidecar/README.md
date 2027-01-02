# Media Pipeline Sidecar

Focused media infrastructure service for the Mastopod federation architecture.

## Responsibilities

- secure remote media ingress
- MIME and file validation
- media transformation and derivative generation
- S3-compatible canonical storage (Filebase, AWS S3, MinIO, R2, B2 S3 API)
- Cloudflare delivery URL generation
- raw safety signal collection adapters
- optional PDQ perceptual-hash collection for provider-managed blocked-image matching
- protocol-specific media projection helpers
- media lifecycle events and indexing payloads

## Non-responsibilities

- final moderation decisions
- feed filtering or ranking policy
- user safety preferences
- human moderation workflow

## Runtime shape

```text
queue ingress -> ingest worker -> fetch worker -> process:image|video -> video:rendition -> finalize worker
```

The finalize stage persists the canonical asset, emits a media lifecycle event, and writes a media indexing payload. Any safety signals are emitted as raw signals only for downstream MRF evaluation.

PDQ note:
- When `PDQ_HASH_SERVICE_BASE_URL` is configured, the image worker calls a PieFed-compatible PDQ service after canonical upload.
- The service is expected to return `pdq_hash_binary` plus `quality`.
- The media pipeline still does not block anything directly; it only emits the hash as a raw signal so `fedify-sidecar` can apply provider policy.

Important deployment note:
- `npm start` only runs the HTTP ingress service.
- Production deployments must also run the queue workers for `ingest`, `fetch`, `process:image`, `process:video`, `video:rendition`, and `finalize`.
- The `fedify-sidecar/docker-compose.yml` stack models ingress and workers as separate services so each stage can be scaled independently.

## Architecture integration

To wire this into the broader Mastopod stack:

1. Deploy `media-pipeline-sidecar` alongside Redis and OpenSearch.
2. Add `fedify-sidecar/activitypods-integration/media-pipeline-emitter.service.js` to the ActivityPods backend so local pod file resources are forwarded to `POST /internal/media/ingest`.
3. Share the same Redis and RedPanda/OpenSearch infrastructure already used by the sidecar stack when you want asset persistence, lifecycle events, and indexing.

This service is not the same thing as the ActivityPub bridge media resolvers used by `fedify-sidecar` for AP->AT projection. Those bridge endpoints fetch bytes synchronously for protocol projection, while `media-pipeline-sidecar` is the asynchronous derivative and analysis pipeline.

## S3 Provider Compatibility

The storage layer is S3 API-based and can target any provider that supports basic object operations (`PutObject`, `GetObject`, `DeleteObject`).

Environment controls:
- `S3_ENDPOINT`: provider API endpoint.
- `S3_REGION`: signing region used by the AWS SDK.
- `S3_BUCKET`: object bucket.
- `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`: API credentials.
- `S3_FORCE_PATH_STYLE`: defaults to `true` for broad S3-compatible support.
- `S3_PUBLIC_BASE_URL`: optional canonical URL base for public media links.
- `WORKER_SCRATCH_DIR`: local scratch directory used for streamed downloads and rendition staging.
- `FETCH_WORKER_CONCURRENCY` (6), `IMAGE_WORKER_CONCURRENCY` (4): how many files are fetched, and how many pictures converted and stored, at the same time. A picture of 40 megapixels needs about 160 MB while it is converted.
- `WORKER_MAX_SCHEDULED_RETRIES`, `WORKER_RETRY_BASE_DELAY_MS`, `WORKER_RETRY_MAX_DELAY_MS`: bounded Redis-backed worker retry scheduling before DLQ.
- `WORKER_SCRATCH_MAX_AGE_MS`, `WORKER_SCRATCH_CLEANUP_INTERVAL_MS`: stale scratch directory self-healing.
- `FFMPEG_PATH` and `FFPROBE_PATH`: optional overrides for video tooling.
- `VIDEO_PLAYBACK_RENDITION_WIDTHS`, `VIDEO_PLAYBACK_CRF` (30), `VIDEO_PLAYBACK_AUDIO_BITRATE_KBPS`, `VIDEO_PLAYBACK_PRESET` (`medium`): MP4 playback rendition ladder controls. Each MP4 has a keyframe at every segment boundary.
- `VIDEO_STREAM_SEGMENT_DURATION_SECONDS`: shared segment duration for HLS and DASH delivery manifests. HLS and DASH share one set of CMAF (fragmented MP4) segments, cut from the playback MP4s by copying, under `<sha256>/dash/` (`stream.mpd`, `master.m3u8`, `media_<n>.m3u8`); nothing is encoded twice.
- `VIDEO_AV1_CRF` (45), `VIDEO_AV1_PRESET` (8): the AV1/Opus copy for our own apps. When `FFMPEG_PATH` has no SVT-AV1, `FFMPEG_AV1_PATH` or a system ffmpeg that has it is used for that step.
- `IMAGE_MAX_OUTPUT_PIXELS` (16,777,216, i.e. 4096x4096; `0` for no cap): the largest still image published, in pixels; bigger ones are scaled down for the WebP/AVIF, and the original is kept as uploaded. Mastodon publishes at most 8,294,400.
- `IMAGE_LOSSLESS_FLAT_ENABLED` (true): screenshots, charts and other flat images also try lossless WebP and keep the smaller file.
- `GIF_AS_VIDEO_ENABLED` (true), `GIF_VIDEO_CRF` (23): our own users' animated GIFs with no transparency are published as a short silent H.264 MP4 (plus the AV1 copy for our apps, no HLS/DASH), marked `presentation: "gif"` so clients autoplay it muted and looping. It is 62–94% smaller than animated WebP and far cheaper to play. GIFs with any transparent pixel, still GIFs and remote GIFs stay animated WebP. Mastodon shows the silent MP4 as "gifv"; Bluesky gets a video embed with `presentation: "gif"`. Misskey and Sharkey show it as an ordinary video.
- `IMAGE_AVIF_QUALITY` (64), `IMAGE_AVIF_EFFORT` (2): the AVIF copy for our own apps.
- `ASSET_STORE_COMPRESSION` (true): asset records in Redis are deflated with a built-in dictionary (~75% smaller). Records of either kind are read; `false` writes JSON.
- `REDPANDA_COMPRESSION` (`zstd`; `gzip`, `none`): compression for media events. `zstd` needs Node's built-in zstd (it falls back to gzip without it); set `gzip` while any consumer still lacks a zstd decoder.
- `PDQ_HASH_SERVICE_BASE_URL`: optional PieFed-compatible PDQ hashing service base URL. When set, image jobs call `GET /pdq-hash?image_url=...` and emit raw PDQ hash signals for downstream MRF policy.
- `PDQ_HASH_SERVICE_BEARER_TOKEN`: optional bearer token sent to the PDQ hash service.

Container note:
- The provided Alpine Docker image installs native `ffmpeg`/`ffprobe` packages and exports `FFMPEG_PATH=/usr/bin/ffmpeg` plus `FFPROBE_PATH=/usr/bin/ffprobe`.
- Host-based development can still rely on the bundled static binaries when those env vars are not set.

If set, media URLs are built as `${S3_PUBLIC_BASE_URL}/{key}`.
If not set, fallback is `${S3_ENDPOINT}/{S3_BUCKET}/{key}`.

URL priority for externally served media:
1. `CLOUDFLARE_MEDIA_DOMAIN` if configured.
2. `S3_PUBLIC_BASE_URL` if configured.
3. Provider endpoint/bucket fallback.

## Hash-keyed bucket behind the CDN

Public media is content-addressed: the key is the SHA-256 of the processed bytes, so identical media from any number
of owners is one object, and the object never changes, so it can be cached for a year.

- **Delivery:** `CLOUDFLARE_MEDIA_DOMAIN` (or `S3_PUBLIC_BASE_URL`) should front the S3 bucket. Objects carry
  `Cache-Control: public, max-age=31536000, immutable`; streaming manifests carry a short policy; private and transient
  objects carry `private, no-store`. Configure the CDN to send `X-Content-Type-Options: nosniff` for this host.
- **IPFS links are optional.** `MEDIA_IPFS_LINKS_ENABLED` is `auto` by default: on for Filebase (the only provider that
  returns a CID in object metadata), off elsewhere. Gateway URLs are secondary; nothing in the pipeline or the pod uses
  them for delivery. Filebase forbids serving its IPFS gateway through a third-party CDN, so keep
  `IPFS_GATEWAY_BASE` on Filebase's own host; the sidecar logs a warning at startup if it shares the CDN's host.
  Every object in a Filebase bucket is published to the public IPFS DHT, which is why private media never goes there.
- **Dedupe:** existing content-addressed objects are not rewritten (`HEAD` before `PUT`,
  `MEDIA_SKIP_EXISTING_OBJECTS=true`). Where the provider supports it, writes are conditional (`If-None-Match: *`), so
  two workers racing on the same hash cannot both write; `S3_CONDITIONAL_WRITES` is `auto` (on for AWS S3 and
  Cloudflare R2), and a provider answering `501` gets one unconditional retry. Transient hand-off objects are never
  conditional.
- **Uploads from files:** a file up to `MEDIA_UPLOAD_PART_BYTES` (8 MiB, at least 5 MiB) is read into memory and
  sent whole; a larger one goes as a multipart upload of in-memory parts of that size, four at a time, so memory stays
  near 32 MiB per upload however big the file is. Cloudflare R2 refuses a PutObject whose body is a file stream
  (`SignatureDoesNotMatch`), so files are never streamed. A failed multipart upload is aborted. Large files skip the
  conditional write and rely on the `HEAD` check above.

## Private media tier

Pod uploads are private until a public post attaches them. The pod submits
uploads with `visibility: "private"` and re-submits the same source with
`visibility: "public"` when a public post uses it. A pod upload that states no
visibility (an older pod, or a job queued before an upgrade) uses
`MEDIA_DEFAULT_VISIBILITY`, which defaults to `public` so existing deployments
keep working; set it to `private` once every pod sends `visibility`.

| Audience | Object keys | How it is served |
| --- | --- | --- |
| public | `<sha256>.webp`, `<sha256>-preview.webp`, `<sha256>-thumb.webp`, `<sha256>.<ext>`, `<sha256>-<label>.mp4`, `<sha256>/<protocol>/...` (unchanged) | CDN or public bucket, `public, max-age=31536000, immutable` |
| private, `MEDIA_PRIVATE_STORE=none` (default) | nothing is uploaded | the pod serves the original behind its own access check; the asset's canonical URL is the pod file URL |
| private, `MEDIA_PRIVATE_STORE=local` or `s3` | `private/<hmac-name>/original.<ext>`, `preview.webp`, `thumb.webp`, `playback-<label>.mp4`, `<protocol>/...` | only `GET /media/_s/<exp>/<sig>/private/<hmac-name>/...`, a link the pod signs after its access check |

The private name is `HMAC-SHA256(MEDIA_PRIVATE_NAME_SECRET, "apods-media-name-v1\n" + sha256)`, so a private key
cannot be found from a known file. The link signature is
`base64url(HMAC-SHA256(MEDIA_URL_SIGNING_SECRET, "apods-media-v1\n" + exp + "\n" + "private/<hmac-name>/"))`.
It covers the whole asset prefix and sits in the path, so HLS and DASH segment URLs resolved relative to a signed
manifest stay signed. The pod implements the same algorithm (`pod-provider/backend/utils/media-signing.js` in
activity-pods); both test suites pin one vector.

Rules the code enforces:

- Private objects and private hand-off objects are stored with `private, no-store`, never get an IPFS CID or gateway
  URL, are never sent to the shared OpenSearch index, and are never shown to third-party safety services by URL
  (bytes only).
- `/media/private/...`, `/media/private-transient/...` and `/media/transient-media/...` are refused without a
  signature. Signed responses carry `Cache-Control: private, max-age=<min(time left, MEDIA_PRIVATE_MAX_CACHE_SECONDS)>`,
  `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`.
- Expiries further out than `MEDIA_SIGNED_URL_MAX_TTL_SECONDS` (7 days) are refused.
- `MEDIA_PRIVATE_STORE=s3` refuses to start if `MEDIA_PRIVATE_S3_BUCKET` is missing, is the public bucket, or is on
  Filebase, which publishes every object's CID to the public IPFS DHT (override: `MEDIA_PRIVATE_ALLOW_IPFS_PROVIDER=true`).
- With no private store, the process worker re-reads a private source from the pod's internal resolver instead of
  handing the raw upload (with its EXIF data) through the public bucket.
- When identical bytes are both private and public, the public record wins: the bytes are already public.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MEDIA_DEFAULT_VISIBILITY` | `public` | audience of pod uploads that don't say (pods that gate private media always say; set `private` once all do) |
| `MEDIA_PRIVATE_STORE` | `none` | `none`, `local` or `s3` |
| `MEDIA_PRIVATE_BASE_URL` | public base | base URL in front of `/media/` for private links (the sidecar, or a CDN that forwards `/media/_s/*` to it) |
| `MEDIA_URL_SIGNING_SECRET` | none | 32+ characters, shared with the pod |
| `MEDIA_PRIVATE_NAME_SECRET` | signing secret | set separately if you want to rotate the signing secret without renaming objects |
| `MEDIA_PRIVATE_S3_BUCKET`, `MEDIA_PRIVATE_S3_ENDPOINT`, `..._REGION`, `..._ACCESS_KEY_ID`, `..._SECRET_ACCESS_KEY` | main S3 settings except the bucket | private bucket |
| `MEDIA_SIGNED_URL_MAX_TTL_SECONDS` | `604800` | longest accepted link lifetime |
| `MEDIA_PRIVATE_MAX_CACHE_SECONDS` | `3600` | browser cache cap for signed responses |

Limitation: a public object stays on the CDN if the post that made it public is later deleted or narrowed. Removing it
needs a reference count across owners and a CDN purge; that is follow-up work.

## Internal blob API (ATProto blobs)

The fedify sidecar stores ATProto blobs here so that each blob's bytes live once, in the same hash-keyed bucket as
ActivityPub media:

- `PUT /internal/blobs/<sha256>` with the exact bytes and `Content-Type` (image, video, audio or `text/vtt` captions).
  The body is hashed and must match the path. The sniffed type wins over the declared one, as in the reference PDS, and
  the response returns it. With `x-reject-location-metadata: 1` an image with an EXIF GPS block or a video with
  location atoms is refused (422): ATProto blobs must stay byte-exact, so refusing is the only way to keep a location
  out of them. Stored at `<sha256>.<ext>`. Limit: `MEDIA_BLOB_MAX_BYTES` (99 MB, mastodon.social's
  video limit). A video over `VIDEO_MAX_PIXELS` (4K) or `VIDEO_MAX_FRAME_RATE` (120) is refused (422). The body passes
  through a scratch file, never whole through memory.
- `GET /internal/blobs/<sha256>?mimeType=<type>` returns the bytes; `GET .../<sha256>/meta?mimeType=` returns size and
  CDN URL.
- `POST /internal/blobs/prepare?profile=<p>` (body = source bytes) or `POST /internal/blobs/<sha256>/prepare?profile=<p>
  &mimeType=` stores an ATProto rendition and returns its SHA-256. Profiles follow the app.bsky lexicon limits:
  `post-image` (image/*, 2,000,000 bytes), `external-thumb` (image/*, 1,000,000), `profile-image` (PNG or JPEG,
  1,000,000), `post-video` (MP4, 300 MB). An image that fits is the pipeline's own canonical WebP, so ActivityPub and
  ATProto publish the same bytes; otherwise it is downscaled with the same privacy processing. H.264 video is
  remuxed, and HEVC and anything else is transcoded to H.264 at up to 1080p, as MP4 without container metadata.
- `DELETE /internal/blobs/<sha256>?mimeType=` deletes the object unless a canonical media asset uses the same SHA-256.
- `POST /internal/blobs/<sha256>/quarantine?mimeType=` and `/unquarantine` move the object to the private store
  (`private/quarantine/...`) and back, for takedowns. The CDN may still hold a cached copy: purge it separately.

Both need `Authorization: Bearer $INTERNAL_BEARER_TOKEN`. The blob CID is CIDv1, raw, SHA-256 of the same bytes, so the
fedify sidecar derives it from the key without rehashing. Fedify settings: `MEDIA_PIPELINE_BLOB_BASE_URL`,
`MEDIA_PIPELINE_BLOB_TOKEN` (or `AT_BLOB_STORE=redis|memory`).

## Remote media proxy and cache

Media from other servers (ActivityPub instances, other ATProto PDSes) is served to readers here as the
pipeline's processed copy. See `docs/architecture/canonical-media-asset.md` section 6.

- `GET /media/proxy/<sig>/<base64url(url)>[?variant=thumbnail|preview]`: 302 to the processed copy;
  fetches it through the pipeline on a miss (first view waits up to `REMOTE_MEDIA_WAIT_MS`, default 8000);
  410 after a takedown; 404 for a link this service did not sign. A video whose reader has gone (closed the request,
  or didn't ask again within 30 seconds of a 503) by the time its turn comes is left out; the next view starts it again.
- `POST /internal/remote-media/links` `{"urls": [...]}` returns signed proxy links.
- `POST /internal/remote-media/block` and `/unblock` `{"sourceUrl"?, "sha256"?, "reason"?}`.
- `POST /internal/remote-media/refresh` `{"items": [{"url", "account"?}]}` (up to 8): a remote profile's
  avatar and banner when the profile changed or one of our accounts followed it. Fetched now, or again
  when the copy is older than `REMOTE_MEDIA_REFRESH_MIN_AGE_SECONDS` (default 600), so the first view
  doesn't wait and a replaced image is picked up.
- `REMOTE_MEDIA_REVALIDATE_HOURS` (default 168): a view of a copy older than this still gets the copy, and
  the source is fetched again in the background (once an hour per source at most). New bytes at the same
  address replace the copy, and the old bytes are removed once nothing else holds them.
- `REMOTE_MEDIA_RETENTION_DAYS` (default 45): media not viewed for that long is dropped and fetched again
  on the next view. Bytes a local account also holds are kept.
- `REMOTE_MEDIA_MAX_BYTES` (default 53687091200, 50 GiB; 0 for no limit): when remote media takes more than this
  together, the files viewed longest ago are dropped sooner, down to 90% of it. Files viewed in the last six hours stay.
  A whole number of bytes; anything else means the default.
- Settings: `MEDIA_PROXY_SECRET` (enables the proxy and the eviction timer), `MEDIA_PROXY_PUBLIC_BASE_URL`.

## Production hardening defaults

- Stream payloads carry object references instead of inline media bytes.
- Other servers' videos are cached as they are, with a poster: no smaller MP4s, HLS, DASH or AV1 are made of them, as the proxy only ever serves the original.
- Fetch workers spool remote media to local scratch disk and upload transient objects by stream instead of buffering large payloads wholly in memory.
- Retryable worker failures are rescheduled through Redis with bounded exponential backoff before falling through to DLQ.
- Worker scratch directories are pruned opportunistically so stale crash leftovers do not accumulate forever on disk.
- Work streams are bounded by admission, not trimming (`STREAM_MAX_LEN`, `DLQ_MAX_LEN`): a full stream refuses new work, and acknowledged entries are deleted, so pending or unread jobs are never dropped.
- Workers reclaim stale pending entries (`PENDING_MIN_IDLE_MS`, `PENDING_CLAIM_BATCH_SIZE`).
- Canonical assets persist to Redis by default (`ASSET_STORE_BACKEND=redis`) for multi-instance consistency.
- Legacy in-flight messages with `bytesBase64` are still accepted for safe migration.

## Supported media types

Implementation status:
- Images are normalized into canonical WebP plus preview and thumbnail derivatives.
- Videos now move through a dedicated rendition stage that can extract poster/thumbnail derivatives, metadata, bounded MP4 playback renditions, and HLS plus DASH delivery manifests using `ffmpeg`/`ffprobe`.
- The video stage preserves the uploaded canonical original and adds delivery-oriented playback and streaming variants rather than replacing the original asset.

### Images
- image/jpeg
- image/png
- image/webp
- image/gif
- image/avif

### Videos
- video/mp4
- video/webm
- video/quicktime

## Runtime note

The current cleaned branch runs with `tsx` for source execution. That is intentional.
The branch still uses extensionless ESM imports internally, so `node dist/...` would need a systematic `.js` import conversion or bundling pass before claiming emitted-JS runtime support.
Ingress runs on Node HTTP primitives with strict JSON body size limits and constant-time bearer token checks.

## Worker commands

- `npm run worker:ingest`
- `npm run worker:fetch`
- `npm run worker:process:image`
- `npm run worker:process:video`
- `npm run worker:rendition:video`
- `npm run worker:finalize`

## Smoke tests

Comprehensive smoke testing suite with multiple variants for different purposes:

### Local smoke (mocked fixture)
```bash
npm run smoke:runtime
```
- Uses in-memory fixture media server (no external dependencies)
- Best for: CI/CD, development, fast iteration
- Always available

### Public SSRF-validated smoke
```bash
SMOKE_PUBLIC_FIXTURE_URL='https://example.com/image.png' npm run smoke:runtime:public
```
- Validates media pipeline against real public URLs
- SSRF protection enabled and tested
- Best for: pre-deployment validation, security testing
- Requires internet connectivity

Environment variables:
- `SMOKE_PUBLIC_FIXTURE_URL` (required): public http(s) media URL
- `SMOKE_PUBLIC_EXPECT_KIND` (optional): `image` or `video`
- `SMOKE_REQUEST_TIMEOUT_MS` (optional, default 8000): request timeout in milliseconds
- `SMOKE_MAX_DOWNLOAD_BYTES` (optional, default 10MB): maximum payload size

### CI-friendly smoke (adaptive)
```bash
npm run smoke:runtime:ci
```
- Runs local smoke (always)
- Attempts public smoke if internet available
- Gracefully skips public tests if disconnected
- Best for: CI/CD pipelines, offline environments
- Exit code: 0 if local passes (public optional)

### Performance profiling smoke
```bash
npm run smoke:runtime:profile
```
- Runs the full local image smoke multiple times and reports total end-to-end latency
- Emits `min`, `avg`, `p50`, `p95`, and `max` timing summaries
- Supports `SMOKE_PROFILE_RUNS` and `SMOKE_PROFILE_FIXTURE_LATENCY_MS`
- Best for: regression detection and rough local baselines

### Chaos engineering smoke (resilience testing)
```bash
npm run smoke:runtime:chaos
```
- Runs real Redis-backed worker scenarios against `runSecureWorker`
- Validates scheduled retries, exponential backoff, recovery, and DLQ exhaustion paths
- Confirms non-retryable failures skip retry and land in DLQ directly
- Best for: validating error handling, resilience verification
- Exit code: 0 if recovery validated, 1 if resilience broken

### Video fixture smoke
```bash
npm run smoke:runtime:video
```
- Runs a deterministic local QuickTime fixture through the full video path
- Verifies fetch, MIME classification, storage, indexing, persistence, MP4 playback rendition generation, HLS plus DASH streaming manifests, and ActivityPub delivery projection preference
- Best for: end-to-end regression checks on the current video pipeline behavior
