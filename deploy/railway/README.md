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
   Then `smoke-federation.mjs`.
4. **Production** (GitHub environment `production`, required reviewer): only
   for pushes to `master`, only when staging passed, and only when the
   repository variable `PRODUCTION_ENABLED` is `true`. Same order, same
   digests. A failed deploy or smoke test puts the earlier images back.

`workflow_dispatch` with a `ref` puts any branch on staging (for example a
draft PR, to try it before merging). Manual runs never go on to production.

## What `railway.mjs` guarantees

- Only images under `ghcr.io/outlaw-dame/` pinned by `@sha256:` digest are
  deployed, so what was tested is exactly what runs.
- The Railway token must belong to the plan's environment (`projectToken`
  query), so a staging token cannot touch production or the reverse.
- Before changing anything it checks the Railway API still has every field it
  uses; if Railway changed its API the run stops with nothing changed.
- It reads the image back after setting it, so a change that Railway staged
  instead of applying is caught.
- A lost answer to "deploy" is resolved by looking at the latest deployment,
  never by starting a second one.
- The token is passed only to the steps that call Railway and never printed.

## What the smoke test checks (read-only)

- `/ready` reports startup finished (waits up to 5 minutes), `/health` is ok.
- `/webhook/outbox`, `/webhook/outbox-observation`,
  `/api/internal/atproto/session` and `/internal/ap/fetch` refuse no token,
  `Bearer`, `Bearer  x` and a wrong token, and never answer 2xx to them.
  (`Bearer  x` with two spaces used to read as an empty token; see
  `fedify-sidecar/src/security/bearer-token.ts`.)
- Media pipeline `/health`, when it has a public address.

## One-time setup

Nothing below exists yet. It is listed here so it can be reviewed before any of
it is created.

### GitHub (this repository)

| What | Setting |
| --- | --- |
| Environment `staging` | no reviewers; deployment branches: `master` and manual runs |
| Environment `production` | required reviewer (the owner); deployment branches: `master` only |
| Secret `RAILWAY_TOKEN` in each environment | a Railway **project token** created for that environment only |
| Variables in each environment | `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_SERVICE_MEDIA_PIPELINE`, `RAILWAY_SERVICES_MEDIA_WORKERS` (comma-separated), `RAILWAY_SERVICE_FEDIFY_SIDECAR`, `SIDECAR_BASE_URL`, `MEDIA_PIPELINE_BASE_URL` (optional) |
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

Redis: the existing `Redis` service, with the sidecar on database 4 and the
media pipeline on database 5 (the pod uses 0–3). It moves to Valkey when the
Valkey change merges.

### Secrets

The deploy workflows create them. Before each deploy,
`railway.mjs ensure-secrets` creates any listed shared variable that is
missing, with a random value made on the runner and sent straight to Railway;
existing values are never changed or read out, and no value appears in a log,
chat or file. Services read them as `${{shared.NAME}}`.

- This repository's workflow owns `MEDIA_PIPELINE_TOKEN` (the pipeline's
  `INTERNAL_BEARER_TOKEN`), `MEDIA_URL_SIGNING_SECRET`,
  `MEDIA_PRIVATE_NAME_SECRET`, `MEDIA_PROXY_SECRET` and `AP_BRIDGE_SECRET`.
- The pod provider's workflow owns `SIDECAR_TOKEN`, `ACTIVITYPODS_TOKEN`,
  `SIGNING_API_TOKEN` and the pod's own secrets. On a fresh environment, deploy
  the pod provider first so the sidecar finds them; until then the sidecar's
  internal routes refuse every request.

Production has its own Railway token, so it gets its own, separately made set.
Nothing reuses a value from the leaked `pod-provider/backend/.env`.

### Key variables

Sidecar: `NODE_ENV=production`, `PORT=8080`, `HOST=0.0.0.0`, `DOMAIN` and
`BASE_URL` (its public domain), `REDIS_URL=redis://…redis.railway.internal:6379/4`,
`REDPANDA_BROKERS=redpanda.railway.internal:9092`,
`ACTIVITYPODS_URL=http://pod-backend.railway.internal:3000`,
`SIGNING_API_URL=…/api/internal/signatures/batch`, the tokens above,
`ENABLE_OPENSEARCH_INDEXER=false`, `REMOTE_FETCH_LOCAL_ACTOR_ORIGINS` (the pod's
public origin), `LOG_FORMAT=json`.

Media pipeline (API and workers): `NODE_ENV=production`, `PORT=8090`,
`REDIS_URL=…/5`, `INTERNAL_BEARER_TOKEN`, `S3_*` from `media-public`,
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

## Rolling back by hand

Each run uploads `result.json` with every service's earlier image. Re-run the
workflow with `ref` set to the earlier commit, or in Railway set the service's
image to the `previousImage` digest and redeploy.
