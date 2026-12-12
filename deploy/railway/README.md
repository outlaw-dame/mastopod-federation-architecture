# Staging and production deploys (Railway)

Every merge to `master` builds the images once, deploys them to Railway
staging, and smoke-tests them. Production takes the **same image digests**,
and only after someone approves the `production` environment in GitHub.

This repository deploys the **media pipeline** and the **fedify sidecar**
(`.github/workflows/federation-delivery.yml`). The pod provider is deployed the
same way from `outlaw-dame/activity-pods` (`.github/workflows/pod-provider-delivery.yml`,
`docs/deploy/staging-and-production.md` there).

## How a merge flows

1. **Tests** of the deploy tooling (`node --test deploy/railway/*.test.mjs`).
2. **Build** `ghcr.io/outlaw-dame/fedify-sidecar` and
   `ghcr.io/outlaw-dame/media-pipeline-sidecar` for `linux/amd64`, tagged
   `sha-<commit>`, and record their `@sha256:` digests. Pull requests build
   without publishing, so a broken Dockerfile fails before merge.
3. **Staging** (GitHub environment `staging`, no approval):
   media pipeline API → each media worker → fedify sidecar, one at a time.
   Each must reach `SUCCESS` before the next starts; the first failure stops
   the run. The sidecar never runs ahead of the pipeline it hands media to.
   Then, 90 seconds later, every service must still be running
   (`RAILWAY_SETTLE_MS`): the media workers have no health check, so this is
   what catches a worker that crashes right after starting. Then
   `smoke-federation.mjs`.
4. **Production** (GitHub environment `production`, required reviewer): only
   for pushes to `master`, only when staging passed, and only when the
   repository variable `PRODUCTION_ENABLED` is `true`. Same order, same
   digests. A failed deploy or smoke test puts the earlier images back.

`workflow_dispatch` with a `ref` puts a branch of this repository on staging
(for example a draft PR's branch, to try it before merging). Only branch names
are taken, so commits from forks are refused, and the deploy tooling and
environment settings always come from the workflow's own commit, not from that
branch. Manual runs never go on to production.

## What `railway.mjs` guarantees

- Only images under `ghcr.io/outlaw-dame/` pinned by `@sha256:` digest are
  deployed, so what was tested is exactly what runs.
- The Railway token must belong to the plan's environment (`projectToken`
  query), so a staging token cannot touch production or the reverse.
- Before changing anything it checks the Railway API still has every field it
  uses; if Railway changed its API the run stops with nothing changed.
- It reads the image back after setting it, so a change that Railway staged
  instead of applying is caught.
- A lost answer to "deploy" (or an API timeout) is resolved by looking for a
  deployment newer than the one that was latest before, never by starting a
  second one.
- A rollback only ever puts back a digest-pinned `ghcr.io/outlaw-dame/` image.
- The token is passed only to the steps that call Railway and never printed.

## What the smoke test checks (read-only)

- `/ready` reports startup finished (waits up to 5 minutes), `/health` is ok.
- `/webhook/outbox`, `/webhook/outbox-observation`,
  `/api/internal/atproto/session` and `/internal/ap/fetch` refuse no token,
  `Bearer`, `Bearer  x` and a wrong token, and never answer 2xx to them.
  `/internal/ap/fetch` must exist: the sidecar only registers it when
  `SIDECAR_TOKEN` is set, so its absence means ActivityPods can't reach the
  sidecar.
  (`Bearer  x` with two spaces used to read as an empty token; see
  `fedify-sidecar/src/security/bearer-token.ts`.)
- Media pipeline `/health`, when it has a public address.

## One-time setup

Railway staging was set up on Dec 4 (lean layout). GitHub settings below are
the owner's to make: this repository's automation cannot change them.

### GitHub (this repository)

| What | Setting |
| --- | --- |
| Environment `staging` | created by the first run; no reviewers |
| Environment `production` | required reviewer (the owner); deployment branches: `master` only |
| Secret `RAILWAY_TOKEN` in each environment | a Railway **project token** created for that environment only |
| Ids and URLs | committed in `deploy/railway/environments/staging.json` (not secrets); a GitHub environment variable of the same name overrides it. Production gets its own file when it exists |
| Repository variable `PRODUCTION_ENABLED` | leave unset until production exists |
| GHCR packages | after the first build, set `fedify-sidecar` and `media-pipeline-sidecar` to public (the repository is public), or give Railway registry credentials in its dashboard |

### Railway staging (project `papel-staging`, environment `staging`)

Already there: `fuseki`, `Postgres`, `Redis` (8.2), `postgres-pitr-rehearsal`,
bucket `Postgres-PITR`. The federation side adds:

| Service | Image / start command | Network | Health check |
| --- | --- | --- | --- |
| `redpanda` | `docker.redpanda.com/redpandadata/redpanda` (pinned digest), single node, dev-container mode, `--smp 1 --memory 512M` (raise when needed), 5 GB volume | private only | broker port |
| `media-pipeline` | `ghcr.io/outlaw-dame/media-pipeline-sidecar@…` | public domain (serves media) | `/health` |
| `media-workers` | same image; `npm run worker:all` with `MEDIA_WORKERS=all` (one process, each worker on its own Redis connection). To split later, add services with a narrower `MEDIA_WORKERS` list, e.g. `process-video,rendition-video`, and list their ids in `RAILWAY_SERVICES_MEDIA_WORKERS` | private only | none |
| `fedify-sidecar` | `ghcr.io/outlaw-dame/fedify-sidecar@…` | public domain (inboxes) | `/ready` |
| bucket `media-public` | Railway bucket (S3 API) | | |
| bucket `media-private` | Railway bucket, never public | | |

Staging is the lean layout (chosen Dec 4): one media worker process, Redpanda
at 512 MB, Fuseki heap at 256 MB (`JVM_ARGS=-Xmx256m`), the frontend allowed
to sleep. Every cap is a Railway setting or variable, so it can be raised
without a code change.

Not in staging at first: OpenSearch (`ENABLE_OPENSEARCH_INDEXER=false`,
search is not exercised), PDQ hashing (`PDQ_HASH_SERVICE_BASE_URL` empty).

Valkey (set up Dec 5): the `valkey` service, `valkey/valkey:9.1.4-alpine`
pinned by digest, AOF `everysec` on a volume, `maxmemory` 512 MB
(`VALKEY_MAXMEMORY`) with `noeviction`, 1 GB container limit, a password
Railway generated, private network only. The sidecar uses database 4, the
media pipeline and its workers database 5, the pod 0–3, all as
`${{valkey.VALKEY_URL}}/N`. It started empty (Redis 8.2 data can't be loaded
into Valkey; staging has no real accounts). The old `Redis` service stays
until the first deploys on Valkey pass, then it is removed.

### Secrets

The deploy workflows create them. Before each deploy,
`railway.mjs ensure-secrets` creates any listed shared variable that does not
exist at all, with a random value made on the runner and sent straight to
Railway; no value appears in a log, chat or file. A variable that exists, even
empty or sealed, is never touched, and if Railway's answer can't be read
nothing is created. Each name it creates is also listed in the plain shared
variable `DEPLOY_SECRETS_CREATED_FEDERATION`, so sealing a secret later is safe; if you set
and seal one of these yourself before the first deploy, add its name there
too. Services read them as `${{shared.NAME}}`.

- This repository's workflow owns `MEDIA_PIPELINE_TOKEN` (the pipeline's
  `INTERNAL_BEARER_TOKEN`), `MEDIA_URL_SIGNING_SECRET`,
  `MEDIA_PRIVATE_NAME_SECRET`, `MEDIA_PROXY_SECRET` and `AP_BRIDGE_SECRET`.
- The pod provider's workflow owns `SIDECAR_TOKEN`, `ACTIVITYPODS_TOKEN`,
  `SIGNING_API_TOKEN` and the pod's own secrets. On a fresh environment, deploy
  the pod provider first so the sidecar finds them; until then the sidecar's
  internal routes refuse every request.

Production has its own Railway token, so it gets its own, separately made set.
Nothing reuses a value from the leaked `pod-provider/backend/.env`.

The sidecar refuses to start when any internal token variable
(`ACTIVITYPODS_TOKEN`, `SIDECAR_TOKEN`, `INTERNAL_API_TOKEN`,
`SIGNING_API_TOKEN`, `INTERNAL_IDENTITY_BEARER_TOKEN`, `MEDIA_PIPELINE_TOKEN`,
`ACTIVITYPODS_MEDIA_SOURCE_TOKEN`) holds a value once published in these
repositories. This is on by default with no off switch. The error names the
variable: set a new value (`openssl rand -hex 32`) here and on the pod backend
together. The ActivityPods backend runs the same check.

### Key variables

Sidecar: `NODE_ENV=production`, `PORT=8080`, `HOST=0.0.0.0`, `DOMAIN` and
`BASE_URL` (its public domain), `REDIS_URL=${{valkey.VALKEY_URL}}/4`,
`REDPANDA_BROKERS=redpanda.railway.internal:9092`,
`ACTIVITYPODS_URL=http://pod-backend.railway.internal:3000`,
`SIGNING_API_URL=…/api/internal/signatures/batch`, the tokens above,
`ENABLE_OPENSEARCH_INDEXER=false`, `REMOTE_FETCH_LOCAL_ACTOR_ORIGINS` (the pod's
public origin), `LOG_FORMAT=json`.

Media pipeline (API and workers): `NODE_ENV=production`, `PORT=8090`,
`REDIS_URL=${{valkey.VALKEY_URL}}/5`, `INTERNAL_BEARER_TOKEN`, `S3_*` from `media-public`,
`MEDIA_PRIVATE_STORE=s3` with `MEDIA_PRIVATE_S3_*` from `media-private`,
`MEDIA_PRIVATE_BASE_URL`, `MEDIA_URL_SIGNING_SECRET`,
`ACTIVITYPODS_MEDIA_SOURCE_BASE_URL=http://pod-backend.railway.internal:3000`,
`ACTIVITYPODS_MEDIA_SOURCE_TOKEN`.

## Cost

Railway bills what services use: $10 per GB of memory and $20 per vCPU per
month. Measured on Dec 4, the services already there (Fuseki, Postgres, Redis, the
restore rehearsal) use about 0.4 GB together. The lean layout adds an
estimated 1.8 GB (pod backend, sidecar, media pipeline API, one worker
process, Redpanda at 512 MB): about $24 a month for the whole of staging.
Valkey replaces Redis at about the same cost (tens of MB idle, well under $1 a
month); until the old `Redis` service is removed, both run.

## Rolling back by hand

Each run uploads `result.json` with every service's earlier image. For
production, set the service's image in Railway to the `previousImage` digest
and redeploy, or re-run the earlier commit's own run from master (that goes
through staging and the production approval again). A manual run with `ref`
only reaches staging.

A failed deploy, a service that stops within 90 seconds of starting, or a
failed or timed-out smoke test puts the earlier images back in production.
Cancelling a run by hand while a service is deploying does not: check
`result.json` and Railway afterwards.

## Staging runtime alignment and current deployment hold

The December 5 delivery run 47580443585 published the exact Fedify and media images but skipped every Railway mutation because the staging GitHub environment lacked `RAILWAY_TOKEN`. A green build is not proof of a deployment. The media Dockerfile previously selected EOL Node 20 while media CI already ran Node 22. Fedify uses a glibc Trixie builder and a shell-free distroless runtime; media uses Alpine. PR build permission is read-only; actual loaded containers check the exact Node version, AV1/Opus encoders, and the image healthcheck on a nondefault private loopback port. This is isolated candidate evidence, not a live deployment or vulnerability assessment. Node's official December 9 announcement https://nodejs.org/en/blog/vulnerability/december-2026-security-releases confirms the patched 22.24.0 release. Read-only job 148813337793 in run 48447049433 resolved the official Trixie and Alpine image manifest digests, pulled each by digest for linux/amd64 and executed Node 22.24.0. Both Dockerfiles now pin those verified digests. Do not deploy until fresh exact-head final-image runtime tests, strict published-image scans and Railway configuration acceptance are recorded. No live Railway changes, secret values, broker upgrade, media bucket creation or federation authority changes in this PR.

A requested staging deployment now fails when required settings or its environment token are absent; publishing alone is not a deployment. An explicit manual `publish_only` input permits immutable candidate publication without invoking Railway. Publication emits a `federation-candidate-<source-sha>` artifact with the actual registry digests and source revision. This is candidate identity evidence, not a scan or runtime acceptance; the December Node security hold remains in force.

### Exact-image vulnerability qualification

The pinned, verified upstream Anchore scan-action v7.4.2 (Grype) inventories the loaded PR candidates; findings are retained without treating a report-only scan as an approval. Non-PR builds publish immutable digests, then a separate read-only matrix pulls each exact linux/amd64 digest and fails on HIGH or CRITICAL findings (including findings without a fix), scanner failure, or missing report. Staging requires that matrix to succeed; production remains downstream of staging. Reports are retained for 30 days as CI evidence, not as an authorization witness or immutable custody archive. A green scan is not proof that unreleased vulnerabilities are fixed: the announced Node security refresh and manual release review remain mandatory. No vulnerability suppression or live Railway credentials are added.

### Media executable provenance and runtime minimization

The first candidate inventory identified the unused `ffmpeg-static` 7.0.2 executable under `/app/node_modules/ffmpeg-static/ffmpeg` as the source of numerous HIGH/CRITICAL matches. The actual media runtime already sets `FFMPEG_PATH=/usr/bin/ffmpeg` and `FFPROBE_PATH=/usr/bin/ffprobe`; the system FFmpeg package was 9.1-r0 in that scan. Remove the unused bundled FFmpeg and FFprobe binary payloads during the same dependency-install layer, preserving the development fallback packages and their normal local installation. CI checks the application's actual tool resolver, both executable invocations, absence of the unused binary payloads, and AV1/Opus encoder support. This is a runtime footprint reduction, not an advisory suppression. Remaining system and npm vulnerabilities still need reviewed upgrades and strict exact-digest qualification.

### Fedify package-manager isolation

The second inventory (run 47976430894, artifact 16131325622) contains 69 HIGH/CRITICAL matches for Fedify, of which 33 are located exclusively within `/usr/local/lib/node_modules/npm`. The compiled sidecar and Railway Redpanda bootstrap use direct Node entrypoints. Install locked production dependencies in a separate build stage, copy only the production tree and compiled output, and remove the unused npm/Yarn runtime programs. Keep the non-root account, direct startup command and bootstrap path intact. CI checks the runtime filesystem, both entrypoint files and application module imports. The remaining dependency and OS findings still require remediation; the exact-digest qualification threshold is unchanged. Media still uses npm worker commands in Compose and Railway, so it is not silently switched to an incompatible runtime.

### Direct media runtime entrypoints (release candidate; not deployed)

The package manager is not needed to execute media API or workers. The release candidate image starts `node --import tsx src/server/queueIngress.ts`; the existing Railway private worker override must be migrated from `npm run worker:all` to `node --import tsx src/workers/allWorkers.ts` **before or atomically with** switching that service to this image. The existing image also supports the direct Node command, permitting a compatibility-first migration before changing images. Keep `MEDIA_WORKERS` unchanged; Compose split-worker overrides use equivalent direct Node commands. Do not apply a Railway environment patch containing unrelated staged helper activation. Rollback to the prior npm-capable image works with the direct Node command. Candidate tests use the actual image and existing end-to-end media pipeline harness against disposable Valkey, retaining system FFmpeg/FFprobe and AV1/Opus. The deployment preflight checks the current API/worker start commands before creating secrets or mutating image sources. No production deployment or credential change is part of this branch.

### Ambiguous deployment reconciliation and scoped dependency updates

A lost or malformed response to Railway's non-idempotent deployment mutation requires operator reconciliation. The deployment tool does not automatically replay the request, adopt an unrelated deployment by recency or automatically roll back while the outcome is uncertain. It records previous/observed deployment IDs when available and stops subsequent service mutations. Definite failed deployments retain digest-pinned rollback. This implementation is identical to ActivityPods scripts/deploy/railway.mjs; the shared regression proof passed 32 tests before integration.

The next scoped package updates resolve onnx-proto's protobufjs 6.11.5 to 6.11.6 and fast-xml-parser's fast-xml-builder 1.1.4 to 1.1.7. The candidate resolver ran clean npm ci; only those two package records changed, with registry integrity values present. No blanket protobuf major update or optional model removal. Further protobuf advisories and the legacy Sharp/Zod dependencies remain pending; only the fresh actual-image scan establishes the result. No security threshold is waived.

### Distroless Fedify runtime (release candidate)

The exact candidate Dockerfile (SHA-256 483b6d4e450ef801fbf7b5f1a4bcfff89f2d0fc8baa75e4fc26d1f36f983ea7e) passed run 48180529010: offline native ONNX CPU inference, Sharp, nonroot cache writes, shell-free healthcheck, real compiled sidecar startup, topic bootstrap, readiness and restart with disposable isolated Redis/Redpanda/authority. The final image uses glibc, nonroot UID/GID 65532, /var/cache/papel/embeddings and no shell, package manager or Corepack. Artifact 16227270875 reports 18 HIGH, zero CRITICAL matches; strict published-image gate remains unchanged. Dockerfile, Compose health checks and delivery workflow now use exec-form Node; Railway must preserve direct Node bootstrap and start commands and verify its runtime invocation works without a shell. Do not share or migrate old persistent cache ownership without review. No live deployment or signup activation. The pinned Node release remains subject to the announced security update and fresh qualification.
