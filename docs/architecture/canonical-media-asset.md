# Canonical media asset: ActivityPub and ATProto as equal projections

Status: design, December 2026. Implemented in draft PRs #240 (this repo) and #330 (activity-pods).

ActivityPods treats ActivityPub and ATProto as first-class, co-equal protocols: every account is on both
networks, and posts are canonical intents projected to each (`fedify-sidecar/src/protocol-bridge/canonical/`).
Media was the exception. A post's attachment carried whatever the origin protocol used (a pod URL, an
ATProto blob CID, an IPFS CID in the same field), the other side re-fetched or hot-linked it, and the media
pipeline only saw pod uploads. This document records how ATProto is meant to handle media (from primary
sources), how Bluesky and Blacksky do it, how our three media sources are processed today, and the
canonical model both protocols now project from.

Sources are cited inline. "Verified" means read in source or run locally; "unconfirmed" means a source
could not be reached on 2026-12-03.

## 1. How ATProto intends media to work

### 1.1 Blob identity

- A blob is referenced by a CIDv1 with the `raw` codec (0x55) and a sha2-256 multihash. Size and CID are
  deterministic and must match the bytes ([blob spec](https://atproto.com/specs/blob)).
- A blob belongs to one account (DID). Records in that repo reference it with
  `{"$type":"blob","ref":{"$link":<cid>},"mimeType","size"}`; several records may share one blob.

### 1.2 Lifecycle

| Stage | Spec | Bluesky reference PDS (`@atproto/pds` 0.6.2, verified) |
| --- | --- | --- |
| Upload | `com.atproto.repo.uploadBlob`; server may sniff the MIME type and should reject a size that differs from Content-Length; generic limits at upload, lexicon limits when the record is created | Streams through sha256, max-size and `file-type` sniffing; sniffed type wins over the declared one; default `PDS_BLOB_UPLOAD_LIMIT` 5 MB (`config/config.js`); rate limit 1,000 uploads/day per DID; bytes stored **as uploaded** under `tmp/<did>/<key>` (`actor-store/blob/transactor.js`) |
| Temporary | Not downloadable or listed until a record references it | `blob` row with `tempKey`; `getBlob` only serves CIDs that have a `record_blob` row |
| Referenced | Becomes public when a record referencing it is created; lexicon limits enforced then | `processWriteBlobs` checks the stored MIME type and size match the ref, then moves `tmp/` to the permanent key; strict lexicon validation (`@atproto/lex-schema` `BlobSchema`) enforces `accept` and `maxSize` |
| Garbage collection | Unreferenced temporary blobs should be deleted, with "several hours of grace", one hour minimum | Not swept by the PDS itself; temp objects live under `tmp/` (left to store lifecycle rules) |
| Record delete or update | Blob deleted when no other current record in that repo references it | `deleteDereferencedBlobs` drops `record_blob` rows, deletes unreferenced `blob` rows and their bytes |
| Account deletion | Blobs deleted within a reasonable time | Best effort |
| Account takedown or deactivation | Blobs must not be publicly accessible | `getBlob` returns `RepoTakendown` / `RepoDeactivated` unless owner or admin (`api/com/atproto/sync/util.js`) |
| Blob takedown | Servers may make single blobs inaccessible | `admin.updateSubjectStatus` with a `repoBlobRef`; sets `takedownRef`, moves bytes to `quarantine/`, refuses re-upload of the same CID |
| Migration | `sync.listBlobs`, `repo.listMissingBlobs`, re-upload after `importRepo` | Re-uploaded bytes must hash to the CID already referenced, so a PDS must store uploads byte-for-byte |

### 1.3 Serving and processing

- `getBlob` must send `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options:
  nosniff`; the reference also sends `Content-Disposition: attachment`. Browsers should get media from a CDN
  or proxy, and "the PDS should not directly implement media resizing or transcoding" (blob spec).
- Bluesky's image CDN is part of the AppView (`@atproto/bsky` 0.5.28, `image/`): URLs
  `/<preset>/plain/<did>/<cid>@jpeg|webp`; it resolves the account's PDS from the DID document, fetches
  `getBlob`, verifies the CID, refuses taken-down blobs and inactive accounts (`api/blob-resolver.js`), and
  resizes with sharp. Sharp drops all metadata by default, so CDN output has no EXIF; the blob itself keeps
  whatever the client uploaded. Presets in the open code: avatar 1000×1000, banner 3000×1000, feed images up
  to 2000×2000.
- EXIF and GPS: the spec notes GPS in EXIF and allows servers to refuse such uploads; it does not require
  stripping. The Bluesky app re-encodes post images to JPEG ≤ 2,000,000 bytes before upload (canvas on web,
  which drops EXIF; native behaviour unconfirmed) (`bluesky-social/social-app` `src/lib/api/index.ts`).
- Video: clients upload to `video.bsky.app` (`app.bsky.video.uploadVideo`) with a service token; the
  service transcodes, then uploads the processed MP4 to the user's PDS as a blob on their behalf; the
  AppView serves HLS. Plain `uploadBlob` of an MP4 also works and is processed once the post is seen on the
  firehose ([bsky-docs video tutorial](https://raw.githubusercontent.com/bluesky-social/bsky-docs/main/docs/tutorials/video.mdx)).

### 1.4 Lexicon limits that decide what bytes ATProto can carry

From `bluesky-social/bsky` lexicons, same values in `@atproto/api` 0.33.0 (verified):

| Use | Accept | Max size |
| --- | --- | --- |
| `app.bsky.embed.images` image (up to 4) | `image/*` | 2,000,000 bytes |
| `app.bsky.embed.video` video | `video/mp4` | 300,000,000 bytes (was 100 MB) |
| `app.bsky.embed.video` captions (up to 20) | `text/vtt` | 20,000 bytes |
| `app.bsky.actor.profile` avatar, banner | `image/png`, `image/jpeg` | 1,000,000 bytes |
| `app.bsky.embed.external` thumb | `image/*` | 1,000,000 bytes |

### 1.5 Blacksky

Blacksky runs its own PDS (`rsky-pds`, Rust), relay, an AppView forked from Bluesky's with a Rust indexer,
and `rsky-video` ([services](https://docs.blacksky.community/readme/list-of-our-services.md),
[rsky](https://raw.githubusercontent.com/blacksky-algorithms/rsky/main/README.md)).

- `rsky-pds` follows the reference closely: temporary then permanent blobs, sniffed MIME wins, 5 MB default
  limit, quarantine on takedown, deletion when dereferenced; it checks MIME only on writes, not lexicon size
  limits, and does not strip EXIF. No time-based sweep of temporary blobs was found (unconfirmed).
- `rsky-video` implements `app.bsky.video.*`, re-encodes every upload to H.264/AAC MP4 (also GIF to MP4),
  uploads the result to the user's PDS with the client's service token, and serves HLS through Bunny Stream.
  It does not pass `-map_metadata -1` to ffmpeg, so container metadata may survive (inferred). Reason given
  for re-encoding everything: lightly processed MP4s fail on Bluesky's player.
- No Blacksky image CDN was found (unconfirmed); its web client is a fork of Bluesky's.

Lesson for us: both stacks keep the PDS byte-exact and put processing in a separate service (image CDN,
video service). Neither strips location metadata from the blob itself; Bluesky relies on its client.

## 2. Our three media sources today (before this change)

| | ActivityPods (pod upload, local AP clients) | ATProto clients | Remote networks |
| --- | --- | --- | --- |
| Entry | LDP upload of `semapps:File`; pod emits an ingest to the pipeline | No `uploadBlob` route: clients cannot upload | Fediverse: attachments hot-linked; other PDSes: not projected for non-local accounts |
| Pipeline | fetch via trusted pod resolver, `file-type` sniffing, 99 MB cap, SSRF guard, sharp re-encode to WebP (orientation applied, metadata dropped), 320px thumbnail, blurred preview, ffmpeg renditions, safety signals, assets keyed by SHA-256 of processed bytes | Bypassed | Bypassed: no fetch, no signals, no derivatives |
| To the other protocol | Bridge fetched the **original upload** anonymously from the pod (EXIF and GPS kept, not resized) and stored it as a blob; a second copy of the same image | ATProto-origin media linked to `getBlob` (download disposition, no thumbnails or cleaned copy) | n/a |
| Lifecycle | Pod file stays; public objects stay | Blob refs never removed; no takedown check in `getBlob` | n/a |

Other gaps found: `CanonicalAttachment.cid` meant an IPFS CID to the ActivityPub projector and a blob CID
to the ATProto projector (fixed, see 4.1); pipeline `digestMultibase` was a bare base64url digest, not a
multibase multihash as Data Integrity defines; original videos were stored with their container metadata;
media descriptors for ATProto client posts expired after 24 hours; two canonical post models.

## 3. The canonical media asset

One canonical asset per distinct set of bytes, keyed by the SHA-256 of those bytes, owned by the media
pipeline (`CanonicalAsset`, `assetId = sha256`). Every attachment in a canonical intent carries its identity:

```
CanonicalAttachment.sha256          hex SHA-256 of the canonical bytes (asset key)
CanonicalAttachment.blobCid         CIDv1(raw, sha2-256(same bytes))   -> ATProto blob ref
CanonicalAttachment.digestMultibase multibase(multihash(sha2-256))     -> ActivityPub / FEP-1311
CanonicalAttachment.ipfsCid         IPFS CID of a pinned copy, only for ipfs:// URLs
```

`blobCid` and `digestMultibase` are two encodings of the same digest, so a reader of either protocol can
confirm it has the same bytes as the other.

### 3.1 Which bytes are canonical

- **Media authored through ActivityPods or an ActivityPub client:** the pipeline's processed bytes
  (orientation applied, all metadata dropped). The pod serves them to everyone but the owner; ActivityPub
  attachments carry their `digestMultibase`; ATProto references the same object as a blob. Where a lexicon
  limit needs other bytes (an image over 2,000,000 bytes, avatars and banners that must be PNG/JPEG under
  1,000,000 bytes, video that must be MP4), the pipeline makes an ATProto rendition with the same privacy
  processing and links it from the asset.
- **Media authored through an ATProto client:** the uploaded bytes, unchanged. The CID is the client's
  contract and account migration re-uploads the same bytes, so the PDS stays byte-exact as the spec and both
  reference implementations do. Uploads are checked for location metadata and refused if they carry GPS
  (the spec allows this; `AT_BLOB_REJECT_LOCATION_METADATA`, on by default). The pipeline then ingests the
  blob by hash to make ActivityPub derivatives, thumbnails, previews and safety signals.
- **Remote media** (other PDSes, fediverse servers): linked, not copied. Routing it through the pipeline
  (cache, signals, derivatives) is a follow-up (section 5).

### 3.2 Lifecycle, per the ATProto spec

1. `uploadBlob` stores bytes once in the shared hash-keyed bucket and records a **temporary** reference for
   the DID (grace period `AT_BLOB_TEMP_TTL_SECONDS`, default 6 hours). Not served, not listed.
2. A record write that references the blob checks the DID holds it, that `mimeType` and `size` match, and
   the lexicon `accept`/`maxSize`; the reference becomes **permanent** and the record is linked to it.
3. Updating or deleting a record unlinks it; the DID's reference is dropped when no record in that repo
   links the blob. The bytes are deleted only when no account and no pipeline asset uses them.
4. `getBlob` serves only permanent blobs, refuses suspended or deactivated accounts and taken-down blobs, and
   keeps the reference headers. `sync.listBlobs` and `repo.listMissingBlobs` support migration.
5. Blob takedown (per DID and CID) hides the blob and refuses re-upload; a takedown of the bytes quarantines
   the object in the bucket (CDN purge is a separate operational step).

### 3.3 Flow through the pipeline

```
pod upload / AP client ─┐                           ┌─> ActivityPub: CDN URL + digestMultibase
                        ├─> media pipeline ─ asset ─┤
ATProto uploadBlob ─────┘   (sniff, cap, strip,     └─> ATProto: blob ref (same SHA-256)
                             renditions, signals)
```

## 4. Changes in the draft PRs

### 4.1 Done

- `CanonicalAttachment.cid` split into `blobCid`, `ipfsCid` and `sha256`, with readers for intents
  serialized before the split (`canonical/CanonicalMedia.ts`); regression tests for both directions.
- `digestMultibase` emitted as a base58btc multihash; older bare digests still read.
- Sidecar blob lifecycle per the blob spec (`at-adapter/blob/AtBlobLifecycle.ts`): uploads are temporary
  until a record references them; record writes check holder, type, size and the app.bsky lexicon limits;
  the last reference released frees the blob, and bytes are deleted only when no account and no canonical
  asset uses them; unreferenced uploads swept after the grace period (one hour minimum).
- `uploadBlob`, `listBlobs`, `listMissingBlobs`; `getBlob` refuses taken-down blobs and suspended,
  taken-down or deactivated accounts.
- Takedowns: `com.atproto.admin.updateSubjectStatus` / `getSubjectStatus` for `repoRef` and
  `repoBlobRef` (enabled by `AT_ADMIN_BEARER_TOKEN`). A blob takedown moves the bytes out of the public
  bucket and refuses re-upload; bytes come back only when the last takedown on them is lifted. Bytes are
  stored once per SHA-256, so a takedown applies to identical bytes for every account.
- Pipeline: ATProto renditions by profile, location-metadata check (GPS-tagged ATProto uploads are refused
  by default, since a PDS must keep blobs byte-exact), delete-when-unreferenced, quarantine, metadata
  stripping for original videos.
- Bridge: ActivityPods/ActivityPub media reaches ATProto as the pipeline's processed bytes, adopted by hash
  when the asset exists. ATProto media of accounts hosted here reaches ActivityPub as its CDN object (same
  bytes, same digest) once referenced and not taken down. Post and profile media descriptors no longer
  expire after a day.
- activity-pods (#330): public read granted before a public post goes out (taken back if posting fails);
  non-owners of a processed public file are redirected to the processed copy; public posts carry the
  asset's `digestMultibase` and media type.
- Remote media (section 6): pipeline proxy, cache and retention.

## 5. Follow-ups, not in these PRs

- Prefetch remote media when a post arrives for a local reader, so first views do not wait.
- Thumbnails/derivatives for ATProto-origin media of accounts hosted here (today: original bytes only).
- Streaming segments of evicted remote videos: the manifest is deleted, the segment prefix is left to
  bucket lifecycle rules.
- The pod's `/proxy` fetches remote servers from Tier 1, outside the sidecar's queueing, rate limits
  and MRF. Scoping routing it through a Tier 2 signed-fetch endpoint is the next task.
- `app.bsky.video.uploadVideo` / `getJobStatus` on top of the pipeline's video worker, as Bluesky and
  Blacksky do.
- Animated GIF: the pipeline keeps the first frame; Bluesky and Blacksky turn GIFs into MP4 video.
- Merging the older `at-adapter` `CanonicalPost` model into `CanonicalIntent`.
- Account takedown is stored as status `suspended`: the identity binding has no separate taken-down state.

## 6. Remote media: cache, proxy and retention

### 6.1 What others do

- **Mastodon:** downloads remote media when a post arrives; `MEDIA_CACHE_RETENTION_PERIOD` is blank
  (keep forever) by default, its admin help recommends at least 14 days, and `tootctl media remove`
  defaults to 7 days. Removed media is fetched again when someone views it (MediaProxyController).
- **Akkoma:** media proxy that fetches on request and is cached by nginx; the documented example evicts
  after one year without use (`inactive=1y`). By default the proxy passes files through unchanged.
- **Bluesky / Blacksky:** the AppView image service re-encodes to fixed presets (metadata removed) and
  caches on disk with no eviction, so storage only grows and a cached copy can outlive a takedown.

### 6.2 What we do

One setting, `REMOTE_MEDIA_RETENTION_DAYS` (45, chosen by the project owner): remote media not viewed for
that long is dropped, and a view restarts the clock. `REMOTE_MEDIA_MAX_BYTES` (50 GiB) bounds the total: over it,
what was viewed longest ago goes sooner. Every network goes through the same path:

1. A reader gets `/media/proxy/<sig>/<base64url(url)>`; the HMAC stops the proxy being used as an open
   fetcher (`MEDIA_PROXY_SECRET`, links made only through the internal API).
2. Cached: 302 to the processed object on the CDN (`?variant=thumbnail|preview` for derivatives).
3. Not cached: the fetch worker gets it (SSRF guard on every redirect, size and type caps, sniffed type),
   the image/video workers re-encode it with metadata removed and make thumbnails, and finalize records
   the source. The first view waits up to `REMOTE_MEDIA_WAIT_MS`, then gets 503 with Retry-After.
   A file that nobody waits for any more when its turn comes is neither fetched nor prepared, so those swiped past
   don't hold up the one on screen; the next view starts it again. An app's check of what is in a file (`fetch` at
   `/internal/remote-media/links`) counts as waiting for 5 seconds after each time it asks.
4. Takedowns (`/internal/remote-media/block`, by source URL or content hash) are checked before every
   serve and drop the cached copy at once, so a cached copy is never served after a takedown.
5. Eviction deletes the bytes only when no local account holds the same SHA-256.

Code: `media-pipeline-sidecar/src/remote/`.

### 6.3 Feed

Search/feed documents store each post's media sources (`mediaItems`: an ActivityPub attachment URL, or
an ATProto DID and blob CID), never delivery links. At hydration, `feed/FeedMediaLinker.ts` turns them
into reader links the same way for both networks: media hosted here (pods, our PDS, our CDN, listed in
`MEDIA_PUBLIC_ORIGINS`) is linked directly; other servers' media gets a signed proxy link, with a
`previewUrl` thumbnail for images. ATProto blobs of accounts hosted here resolve to the CDN copy; other
accounts' blobs resolve through their DID document's PDS. If the pipeline cannot make links, remote
media is left out instead of linking the remote server. Hydration also stopped dropping ATProto-only
posts, which were rejected for having an `at://` rather than an http(s) ID.

### 6.4 Pod readers

activity-pods `middlewares/remote-media-proxy.js`: responses read by an account of this provider
(`ldp.api.get` and the pod's `/proxy`) carry proxy links for other servers' media under `attachment`,
`image` and `icon` (avatars, banners and custom emoji included), for ActivityPub and ATProto media alike.
Anonymous readers and other servers get objects unchanged, stored objects are never modified, and
media the pipeline cannot link is left out of the response. `POD_REMOTE_MEDIA_PROXY=false` turns it off.

### 6.5 Moderation

`POST /internal/admin/moderation/media-takedowns` (`provider:write`) takes down media by source URL,
content hash or ATProto DID + blob CID; `GET` lists takedowns and `POST .../<id>/revoke` restores them.
The pipeline blocks the URL and/or hash (an ATProto blob by the SHA-256 in its CID), which drops the
cached copy at once and stops serving it to feed and pod readers. A blob of an account hosted here is
also taken down on this PDS. Each takedown is recorded with what it changed, before and after each step.

Suspending a remote account takes down all of its cached media. Every proxy link carries the account
that posted the media (`/media/proxy/<sig>/<url>/<account>`, the signature covering both, so a link
cannot be re-attributed or stripped of its account to dodge a suspension). The pipeline remembers
which account each source came from; a suspension decision calls `block-account`, which drops every
cached file of that account and refuses its links, including links that name no account for a source
known to be the account's. Revoking the decision calls `unblock-account`; files are fetched again on
the next view. A file whose account, URL or content was taken down while it was being fetched is
dropped instead of cached.

A takedown also covers media of accounts hosted here. When the hash names a local asset, the pipeline
moves each of its public objects (original, processed copies, poster, segments) under
`private/quarantine/` and purges them from the CDN; revoking the takedown moves them back. The record
of what was moved (`media:takedown:quarantine:<sha256>`) is written before anything is deleted. The
pod asks the pipeline (`POST /internal/remote-media/status`, cached 30 seconds) before it serves or
redirects any pod file, and answers 410 to everyone, the owner included. If the pipeline cannot be
reached, the pod serves the file (fail open, logged): the public copies are already pulled, so only the
pod-held original stays reachable during the outage. Quarantine needs a private store
(`MEDIA_PRIVATE_STORE`); without one the takedown is recorded, the pod still refuses the file, and the
response says `no-private-store`. A takedown by URL alone blocks serving but moves no objects; take
local media down by hash to pull its CDN copies.



## 7. Hardening

Each item below has a test that fails without the fix.

### 7.1 Done

- **SSRF.** Remote fetches use an undici dispatcher whose socket lookup refuses any non-public address,
  so a name that resolves publicly for the first check and internally at connect time (DNS rebinding)
  is refused. Ranges come from Node's `BlockList` (separate IPv4 and IPv6 lists: one list matches
  IPv4 addresses against IPv6 rules and refuses everything). Single-label names are refused; unread
  bodies are released.
- **Types and decoders.** The bytes alone decide the type; a declared type is never trusted (SVG or
  HTML labelled `image/*` was accepted by the fetch path and stored by the blob API). sharp's SVG,
  TIFF, VIPS and raw loaders are blocked process-wide, every decode has a pixel limit, and the libvips
  cache is bounded.
- **ffmpeg.** Every input is limited to local files (`-protocol_whitelist file`), and every
  ffmpeg/ffprobe run has a hard timeout and `SIGKILL` (`runFfmpeg` had none). The bundled ffmpeg 7
  already refuses network segments in a local HLS playlist by default; the flag holds that for every
  demuxer and build. Videos over `VIDEO_MAX_DURATION_SECONDS` (3600) or `VIDEO_MAX_PIXELS` (4K) or
  `VIDEO_MAX_FRAME_RATE` (120) are refused before they are stored.
- **Video metadata.** A public video whose metadata could not be removed is refused instead of being
  stored raw; WebM is stripped too.
- **Private objects.** `/media//private/...`, `%2Fprivate/...` and backslash spellings served private
  originals without a signature (the storage layer normalised the key after the `private/` check).
  Non-canonical keys now get 404.
- **Routing.** `/media/proxy/` was shadowed by the generic `/media/*` handler and answered 404 in the
  running server. Routes are in `handleMediaRoutes`, proxy first; the proxy test uses it.
- **Takedowns.** Remote media is cached under the processed copy's hash; takedowns name the original's
  hash (an ATProto blob CID is that hash). The original's hash is now recorded per source and both are
  checked; a taken-down source stops before processing. Suspension covers all of an account's media
  (6.5). Every removal of a public object can purge the CDN (`CDN_PURGE_URL`, `CDN_PURGE_TOKEN`,
  Cloudflare purge-by-URL format), and takedown responses record whether it did.
- **Serving headers.** Locally served media gets `content-security-policy: default-src 'none'; sandbox`
  with `nosniff`. A pod file URL that answers differently per caller (owner: original; others:
  processed copy) varies on `Authorization`, `Signature` and `Cookie`, and the owner's answer is
  `private, no-cache`, so a shared cache cannot hand the owner's original to everyone.
- **Signed links.** Proxy links bind the account to the URL in one signature; they do not expire, since
  takedowns are checked on every serve. `MEDIA_PROXY_SECRET_PREVIOUS` verifies (never signs) during a
  key rotation.
- **Rate limits and queue.** Proxy misses wait in at most 64 requests; new fetches are admitted only
  below half the fetch stream's trim threshold, so views cannot push local uploads out of the shared
  queue, and within `REMOTE_MEDIA_FETCHES_PER_HOST_PER_MINUTE` (60) and
  `REMOTE_MEDIA_FETCHES_PER_MINUTE` (600). A source that failed for good is not refetched for
  `REMOTE_MEDIA_FAILURE_TTL_SECONDS` (3600).
- **Races.** A takedown that lands mid-fetch drops the file. Removal of remote media and a local upload
  of the same bytes (keys are content-addressed) coordinate through a pin and a per-hash lock
  (`storage/assetGc.ts`); local accounts' ATProto blob keys are never deleted by remote removal.
- **Pod.** Media nested past the walker's depth limit is removed (it was passed through when nothing
  else needed linking).
- **Local media takedowns.** A takedown by hash now reaches media of accounts hosted here: its public
  objects are quarantined and purged from the CDN, restored on revoke, and the pod refuses the file
  with 410 to everyone before any redirect (6.5). The fetch worker checks takedowns for local sources
  too, so a taken-down file is not processed again.

### 7.3 Pre-merge review (Dec 3)

An independent review of both PRs found these; each is fixed with a test.

- **Defaults.** Pod uploads that state no visibility (older pods, jobs queued before an upgrade) are
  public (`MEDIA_DEFAULT_VISIBILITY=public`); treating them as private stopped public posts getting
  CDN media. Pods that gate private media always send `visibility`.
- **One takedown path, held per takedown.** A moderation takedown by hash, an ATProto blob takedown
  and an account takedown are the same operation on the bytes, each held under its own reason
  (`media-takedown:<id>`, `at-blob`, `account:<did>`). The bytes come back only when the last hold
  is lifted; before, revoking one lifted all of them.
- **Re-publishing taken-down bytes.** Blob upload, ATProto renditions and both process workers (by the
  processed hash, which assets are keyed by) refuse taken-down bytes, whoever sends them. uploadBlob
  checks before storing anything.
- **All public copies.** Quarantine moves every streaming segment (listed from the store), not just
  the manifest, and ATProto blob objects of the same bytes; restored objects keep their own cache
  class. Without a private store the public copies are deleted instead of left up.
- **Suspended accounts hosted here.** An account takedown stops links to the account's blobs in both
  projections and pulls their public copies until it is lifted.
- **ATProto.** Replaced blobs are released only after the commit is saved; without the pipeline,
  media over the lexicon limits is left out of the ATProto record (logged) instead of failing the
  whole post; an attachment's digest is trusted only when the asset is at the attachment's URL;
  lifting a takedown restores the account's own earlier status; suspension media blocking retries.
- **Pod** (activity-pods#330): avatars and banners set on the actor are made public; the pod only
  redirects or signs a delivery URL the pipeline reported for that file (HMAC-bound), never one the
  owner wrote; originals served by the pod get a 5-minute cache, never a year; link previews are not
  treated as media; an old or unreachable pipeline leaves responses unchanged (cached 30 s) and
  takedown checks back off for 15 s; rollbacks don't revoke read another post relies on.

### 7.4 Codex review follow-up (Dec 4)

- **Temporary uploads stay private.** An ATProto `uploadBlob` is stored under `private/blobs/temporary/`
  (with `MEDIA_PRIVATE_STORE` set) and becomes public only when a record references it
  (`POST /internal/blobs/<sha>/publish`, called before the record is saved). Bytes already public stay
  where they are. Without a private store, uploads are still written public, as before. A sidecar
  talking to a media pipeline from before the publish route treats bytes the pipeline already serves
  publicly as published (logged), so the two can be deployed in either order.
- **Sniffed type decides.** A blob upload declared as `application/octet-stream`, or with no type, is
  accepted when its bytes are a supported media type; a declared SVG, XML or HTML type is refused.

### 7.2 Left

- **Stream trimming.** Every stream is trimmed with `MAXLEN ~`, which can drop undelivered jobs.
  Admission control protects the fetch stream from proxy floods; the general fix (delete on ack,
  admission on length) belongs with the Redis/Valkey decision in #150/#154.
- **Pod reads in Turtle or as streams** pass remote media URLs through unchanged; only JSON is
  rewritten.
- **Links without an account** (a post with no `attributedTo` or `actor`) are not covered by a
  suspension unless the same source was also seen with an account.
- **Pod takedown check fails open** when the pipeline is unreachable, so a pod-held original can be
  served during an outage (public copies are already pulled). Failing closed would block every pod
  file whenever the pipeline is down.
- **Takedowns by URL alone** of local media block serving but do not quarantine CDN objects.
- **Media of a suspended local account's ActivityPub posts** stays on the CDN (its ATProto blobs are
  pulled): the pipeline has no index from an account to its canonical assets yet. The pod still
  answers for its own files. Take specific media down by hash meanwhile.
- **Rollback reference counts** for public grants live in one pod process; posts handled on another
  Moleculer node don't see them.
- **Location metadata check** treats a metadata parse error as no location.
- **GC pins** expire after 30 minutes, which a long finalize backlog could exceed.
- **CDN edge for remote media that a local account also holds**: the objects stay (they are the local
  account's), so a takedown of remote media relies on the proxy refusing it, not on removal.
- **Signed-link lifetimes**: the pipeline accepts private links up to 7 days and pod file
  capabilities up to 90 days, with no revocation when a post's audience changes.
- **Retries and transient objects**: a video that fails processing leaves its transient source object
  to bucket lifecycle rules.
