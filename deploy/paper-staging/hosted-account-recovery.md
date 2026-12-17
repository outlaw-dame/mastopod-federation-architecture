# Papel production signup handoff

**Checkpoint: December 3, 2026. Production signup is CLOSED.** The goal is to
get production signup fully functional. The next milestone is a positive
hosted signup in disposable staging, followed by a same-account restore
that preserves revoked access. No hosted signup attempt has completed.

## Start here

1. Open [draft PR #239](https://github.com/outlaw-dame/mastopod-federation-architecture/pull/239)
   and [release gate #186](https://github.com/outlaw-dame/mastopod-federation-architecture/issues/186).
   Work in the ActivityPods and Mastopod repositories. [Mastopod PR #236](https://github.com/outlaw-dame/mastopod-federation-architecture/pull/236)
   is merged at `2fd345a35eb3104e673c20ca0244112636bb74a5`. Its staging lock
   pins ActivityPods at `0b8bef362c5145da9413745c09ddb821edb24faf`.
2. Use `papel-staging` on Railway in **Damon O’s Projects**. The original
   four-service baseline (`Postgres`, `Redis`, `fuseki`, and
   `postgres-pitr-rehearsal`) has expanded. The verified December 5 service
   inventory also includes `valkey`, `redpanda`, `media-workers`,
   `media-pipeline`, `fedify-sidecar`, and `pod-backend`. No completed
   deployment was recorded for the existing `pod-backend`, `fedify-sidecar`
   or media services. Do not create duplicate provider services or mistake
   service configuration for a running hosted signup.
3. Inspect the existing staging generator (`deploy/paper-staging/provider.py`
   and `provider-start.cjs`) and the ActivityPods
   `pod-provider/backend/services/unified-account-api.service.js`.
   The generator targets local HTTPS names and the service closes unified
   signup in production mode. Read the positive local candidate
   (`pod-provider/backend/candidates/local-browser-provider-runtime.js`,
   `tests/browser-enrollment/provider-signup.cjs`) for the existing enrollment
   flow. It assumes a loopback PLC directory and disposable PostgreSQL.
   Implement a hosted disposable path using real dependencies and the
   appropriate isolated test configuration. Preserve the production release
   gate. The hosted provider, callback, signed PDS, and separate protected
   consent store are still missing from Railway.
4. Once the hosted components are wired, run the rehearsal below. The baseline
   PITR fork contains no Papel account data. Use an actual pre-revocation
   recovery point from the new rehearsal, check both workers, and record why
   they reject the still-valid old credentials. Independently administered
   custody and current authorization evidence remain release requirements.

## Operational notes

- PostgREST remains **optional, nonactivated and off the production critical
  path**, not cancelled. [PR #238](https://github.com/outlaw-dame/mastopod-federation-architecture/pull/238)
  merged `docs/postgrest-evaluation-roadmap.md`. It must not become a second
  account, consent or witness authority.
- Keep the disposable Storj bucket at its current 30-day COMPLIANCE default
  for staging functional work. The repository's current archive qualification
  checks for 400 days. Earlier restricted-reader evidence reported versioning,
  Object Lock and 30-day retention, but did not certify independent custody,
  complete authorization high-water or production readiness.
- Local Docker builds timed out fetching `sharp`'s pinned libvips asset on both
  ARM and amd64. The same pinned provider and frontend built on GitHub's
  Linux runner in the successful staging run below. Start there for
  reproducible build evidence.
- Fuseki has a volume at `/fuseki` and no public domain or TCP proxy. Railway's
  health-check field rejected `/$/ping`. Deployment SUCCESS is the available
  evidence so far. Verify the private endpoint from the hosted provider.
- The draft PR holds the evidence and procedure. It does not contain the
  hosted application implementation. Keep credentials in the deployment
  environment and use redacted evidence in GitHub.

## Parallel PDS and repository work

[ActivityPods draft PR #342](https://github.com/outlaw-dame/activity-pods/pull/342)
fixes case-sensitive collection NSID validation in the disposable public
repository write candidate. The [signed OAuth/XRPC proof](https://github.com/outlaw-dame/activity-pods/actions/runs/47303811505)
passed with a camel-case collection, wrong-case scope denial, and denial of
a Space-only grant on the public repo write endpoint. The
[signed repository proof](https://github.com/outlaw-dame/activity-pods/actions/runs/47303811369)
and [protected Fuseki proof](https://github.com/outlaw-dame/activity-pods/actions/runs/47303811535)
also passed.

[ActivityPods draft PR #343](https://github.com/outlaw-dame/activity-pods/pull/343)
adds an owner- and DID-bound block source to the disposable CAR exporter.
The [signed repository CI](https://github.com/outlaw-dame/activity-pods/actions/runs/47304669230)
passed: a complete signed CAR reconstructed byte-for-byte from a separate
memory-backed source. Missing or corrupt blocks fail without falling back to
the SQL block table. Existing PostgreSQL head checks remain in this test.

[ActivityPods draft PR #344](https://github.com/outlaw-dame/activity-pods/pull/344)
adds immutable content-addressed blocks to the owner's per-user TDB2 dataset
through the existing managed DID binding. The
[real Fuseki test](https://github.com/outlaw-dame/activity-pods/actions/runs/47305254022)
passed concurrent identical writes, wrong-byte and wrong-DID rejection,
exclusion from the shared settings dataset, and readback after restart.

The [two-owner follow-up](https://github.com/outlaw-dame/activity-pods/actions/runs/47305885537/job/144948667962)
passed on December 4 in the real Fuseki TDB2 fixture. Each disposable Pod
held its own signed genesis commit and empty MST. The proof reconstructed
and verified both CARs before and after Fuseki restart using bytes read
from the respective Pod. The two repos share the same empty MST CID, and
each Pod returned no block for the other owner's unique signed commit.
The separate evidence file carried only public keys and expected CIDs.

[ActivityPods draft PR #346](https://github.com/outlaw-dame/activity-pods/pull/346)
adds owner/DID-scoped Pod pre-staging to the disposable multi-record writer.
The [PG18 signed-repository test](https://github.com/outlaw-dame/activity-pods/actions/runs/47306390535/job/144950369490)
confirmed that missing or unverified Pod blocks and revocation during staging
leave the old head current. This test uses a separate simulated block store.
[ActivityPods draft PR #348](https://github.com/outlaw-dame/activity-pods/pull/348)
combines #344's real Pod handle with #346's writer and #343's exporter.
The [live Pod-backed test](https://github.com/outlaw-dame/activity-pods/actions/runs/47307350904/job/144953618618)
wrote two records through the signed writer and read both back from a complete
CAR assembled using Pod block reads. It passed before and after Fuseki
restart and checked that the other Pod lacked the signed commit. PostgreSQL
still held the trusted head and signed-readback state. The test used fixture
authorization and projection acknowledgments. Next, wire the candidates to
the hosted PDS read/write routes and verify deployed storage and consent with
two pre-provisioned users. The current
candidate head remains PostgreSQL-backed. Hosted signed-repo assembly,
ordinary-provider access isolation for the new block graph, and the full
two-owner acceptance test remain open.

The signed store persists commit and MST blocks in PostgreSQL. The Pod adapter
persists the owner-specific identity binding and repo head metadata inside the
owner's dataset. Lamont requires the repository itself to live in the user's
Pod. For the next storage change, track both bytes and authority: prove the
PDS can recover its signed repo from that Pod's persisted blocks and head,
then demonstrate owner isolation with two disposable accounts. Preserve exact
commit and head semantics through retry and restart. A Pod binding does not
satisfy this storage requirement.

[ActivityPods draft PR #350](https://github.com/outlaw-dame/activity-pods/pull/350)
adds and tests the Space OAuth grant matcher. It checks the exact authority,
Space type and key, limits direct OAuth reads and writes to the grant owner's
repo, distinguishes self-read from delegation, and keeps Space management
verbs separate. The [scope tests](https://github.com/outlaw-dame/activity-pods/actions/runs/47308489077/job/144957476736)
passed. A covering OAuth scope is insufficient for peer reads. The app must
obtain a short-lived authority-issued Space credential through the protocol,
and authority membership, app policy and revocation must be checked separately.
See [proposal 0016](https://github.com/bluesky-social/proposals/tree/main/0016-permissioned-data).

Space records and blobs, Space authority and membership checks, and OAuth
permission-set resolution are separate implementation work. Until enforcement
exists, keep unsupported privileges unavailable. Use the
[AT Protocol permissions spec](https://atproto.com/specs/permission) and
[Spaces spec](https://atproto.com/specs/space). The PDS lane can use pre-provisioned
disposable identities while hosted signup is being implemented separately.

## Hosted PostgreSQL signup and recovery rehearsal

Track evidence for [production gate #186](https://github.com/outlaw-dame/mastopod-federation-architecture/issues/186).
Use one synthetic owner throughout, from the first browser signup through recovery.
Run on an isolated, disposable hosted deployment. Production signup stays closed
while the rehearsal is pending.

### Baseline

[ActivityPods #252](https://github.com/outlaw-dame/activity-pods/pull/252) exercised
local browser signup, native owner sign-in, signed repository readback, consent
revocation and regrant. Use its browser flow and assertions as the starting point.
The [staging provider profile](README.md#local-provider-browser-profile) supplies
the HTTPS, PostgreSQL TLS and protected Fuseki baseline. Its provider is configured
to refuse signup and it does not include a hosted PDS or app callback server.
The [December 3 staging run](https://github.com/outlaw-dame/mastopod-federation-architecture/actions/runs/47176171438) passed both the provider and
PostgreSQL TLS jobs, including HTTPS, protected Jena isolation and OIDC key
continuity across restarts.

On ActivityPods `0b8bef362c5145da9413745c09ddb821edb24faf`, the following
disposable runs passed on December 3, 2026:

- [Account lifecycle](https://github.com/outlaw-dame/activity-pods/actions/runs/47161008854)
  verified four atomic completions, revocation serialization and exact account
  backup/restore equality.
- [Browser enrollment](https://github.com/outlaw-dame/activity-pods/actions/runs/47160860205)
  and [canonical coordination](https://github.com/outlaw-dame/activity-pods/actions/runs/47161128709)
  verified browser forms, fixture-backed HTTP enrollment and restricted SQL
  admission without duplicate execution.
- [OAuth recovery](https://github.com/outlaw-dame/activity-pods/actions/runs/47160859749)
  rejected old credentials after a real Redis restore.
- [Physical recovery](https://github.com/outlaw-dame/activity-pods/actions/runs/47160859785)
  recovered two PostgreSQL 18 clusters to points before and after credential disablement.

### Railway staging

**December 5 live inventory update:** Railway staging contains ten services:
`Postgres`, `Redis`, `fuseki`, `postgres-pitr-rehearsal`, `valkey`,
`redpanda`, `media-workers`, `media-pipeline`, `fedify-sidecar`,
and `pod-backend`. Latest deployment SUCCESS was observed for PostgreSQL,
Redis, Fuseki, PITR rehearsal, Valkey and Redpanda. The other four services
had no completed deployment, even though `pod-backend` has a generated domain
and configured variable names. The provider's variable names include
`SEMAPPS_JENA_PASSWORD` (value not retrieved); this violates the proposed
ordinary-provider privilege separation for hosted signup. Security PRs
[#372](https://github.com/outlaw-dame/activity-pods/pull/372),
[#373](https://github.com/outlaw-dame/activity-pods/pull/373),
[#374](https://github.com/outlaw-dame/activity-pods/pull/374), and
[#375](https://github.com/outlaw-dame/activity-pods/pull/375),
and [#376](https://github.com/outlaw-dame/activity-pods/pull/376)
were merged **only** into still-draft hosted signup branch
[#335](https://github.com/outlaw-dame/activity-pods/pull/335), not
production `master`. PR #376 retained newer `master` triplestore
credential-denial rules across overlapping provider-client files.
The rest of the `master` branch drift remains to be reconciled.
No positive hosted signup, independent custody or restored revocation proof
was obtained by this inventory review. Refresh all states before operation.


[The papel-staging project](https://railway.com/project/93161ec9-89dc-49a2-82a4-45220f357245)
has a staging environment with successful PostgreSQL 18.7 and Redis 8.2
deployments. Both have persistent volumes and no public TCP proxies.
An earlier inspection reported no application tables in PostgreSQL; that
observation must be reverified against the current restricted login. The private
[Fuseki service](https://railway.com/project/93161ec9-89dc-49a2-82a4-45220f357245/service/b80b6aa8-3cf1-4546-beb9-11b2782997a9)
deployed the pinned SemApps image with a persistent volume at `/fuseki`.
Provider connectivity and the separate protected consent store remain pending.

Railway Pro is active and PostgreSQL point-in-time recovery is enabled.
Railway created a volume snapshot before applying the change, and the
PostgreSQL redeployment succeeded. The snapshot predates application data.
A baseline PITR restore also deployed successfully as the private
[`postgres-pitr-rehearsal` service](https://railway.com/project/93161ec9-89dc-49a2-82a4-45220f357245/service/4f40938c-dc20-437f-ab7f-69a18a1afe2a).
Railway selected `2026-12-03T18:27:59.787Z` for the requested
`2026-12-03T18:30:00Z` target. This records a platform-level restore of the
empty database. Application rows and post-revocation denial remain pending.
Before the rehearsal, verify the available archive window, choose the
pre-revocation timestamp and restore to a separate service. The recovered
provider must use that restored database and check consent against the
independently current authority.

### Deployment prerequisites

Record the disposable deployment and exact build revisions, the trusted HTTPS
origins for the provider, frontend, app callback and PDS, and the isolated data
stores. Wire the positive provider enrollment and canonical account completion
path to restricted PostgreSQL roles, protected Jena, the app's PKCE callback
and a signed PDS that an independent reader can access. Verify that requests use
the disposable identities and stores before creating accounts or taking backups.
Use a separate recovery target and keep the current authorization authority
reachable from it. The rehearsal may exercise these components with synthetic
data while archive qualification proceeds separately.

### Provider-side durable grant and account completion admission

ActivityPods draft hosted-signup [#335](https://github.com/outlaw-dame/activity-pods/pull/335)
initially opened only the public `unified-account-api` release gate.
The existing `provider-capabilities.authorizeDurableAccountProvisioning`
and `unified-account.create` coordinator-claim checks still required
`NODE_ENV=test` plus disposable flags. [PR #378](https://github.com/outlaw-dame/activity-pods/pull/378)
was merged **only into draft #335** after its exact-head backend,
release-mode, credential-isolation and lint checks passed. It admits
the **higher-assurance grant policy decision** under a verified,
unexpired, signed hosted-staging authorization and still requires a
short-lived request-bound signup verification token, approved app and
bearer, and exact origin/redirect. This does not turn on identity creation:
`unified-account.create` and the native storage coordinator continue to
deny hosted claims while role-isolated implementation remains incomplete.

Before changing the downstream account claim gate, prove the hosted
coordinator supplies an independently authenticated one-use claim
with the exact owner, app and reservation scope; that any privilege
or authorization expiry after receipt fails closed before irrevocable
WebID/PLC/PDS side effects; and that a lost acknowledgment cannot
cause duplicate identities. A configured HMAC challenge secret in
the ordinary provider is **not proof of independent verifier custody**;
that authority boundary requires a separate positive test and security
review. Do not substitute legacy static verification tokens or trusted
Boolean user verification.

### Hosted helper trust boundaries (required before positive signup)

The present ActivityPods hosted-staging mode is **provider admission only**.
It must not be used as a generic capability for a privileged coordinator,
issuer, dataset administrator or signing worker. All three privileged helpers
currently have disposable-only fixtures and need independently reviewed
role-specific hosted activation. A helper running on another loopback port
inside the same container is **not** automatically credential-isolated from
the provider process; use separate containers/OS identities, private network
exposure, and demonstrably isolated secret injection. Never copy fixture
passwords into Railway.

| Role | May hold | Must never hold |
| --- | --- | --- |
| Ordinary ActivityPods provider | approved-app/owner proof, restricted provider-to-coordinator MAC | Jena dataset admin password, issuer private signing key, coordinator/attestor privileged PG login |
| Reservation coordinator | narrow PG reservation worker login, distinct provider and issuer MAC keys | Jena admin password, issuer private signing key, provider bearer/session credentials |
| One-time claim issuer | narrow PG issuer login and dedicated Ed25519 claim-signing key | Jena admin password, coordinator worker login, user password, provider session credentials |
| Dataset administrator | narrow PG claim ledger login, issuer **public** key and separately scoped dataset-create/Fuseki credentials | issuer private key, provider grants/bearer, unrestricted provider SQL authority |
| Restored provider | strictly necessary read/proof roles only | capability to lower immutable authorization high-water or mint credentials without current owner consent |

Each helper must have a separate admission policy that authenticates its
service identity, exact staging project/environment, role-specific target
and restricted credentials; the provider-only signed authorization does not
prove those helper identities. No privileged helper may accept Internet
traffic. A private Railway address alone is not authorization: use
cryptographic request authentication, short-lived one-time PostgreSQL
reservation/ticket fences, bounded request bodies and authenticated replies.

#### Signed role and credential admission contract (implementation candidate)

ActivityPods [PR #380](https://github.com/outlaw-dame/activity-pods/pull/380)
added a separate `hosted-staging-helper` authorization document and
owner-only configuration loader for each literal role. That change was
merged into draft #335, not master. It does not start a helper listener.

- Sign each authorization offline using the existing operator key and
  `sign-staging-authorization.cjs sign-helper`. Bind the role, exact
  Railway project/environment/service IDs, private service domain,
  PostgreSQL CA certificate DER SHA-256 and claim issuer public SPKI
  DER SHA-256. Use distinct services and independently mounted
  configurations; never sign multiple helper roles for the same service.
- The helper process needs a reviewed environment allowlist. The
  loader refuses ambient database, provider and other role secrets
  rather than relying on a blacklist. Railway metadata is a scope
  binding, not cryptographic workload attestation or proof of
  operating-system isolation. Prove the launcher and mounts separately.
- The new helper config requires a restricted login for its exact role,
  the signed database host/name/port, and PostgreSQL TLS peer
  verification using the pinned CA and a matching server certificate.
  Do not accept `rejectUnauthorized: false` or a connection-string
  TLS override. The older provider-only deployment-scope candidate
  does not itself establish this stronger helper transport guarantee.
- Recheck admission before irreversible side effects and after awaited
  work; removal or changed content of an authorization/configuration
  file must prevent further privileged admission. Do not treat these
  local file checks as a substitute for current independent owner
  consent, the immutable witness or durable PostgreSQL fencing.

PR #380 was subsequently merged only into draft #335 after its three
exact-head CI checks and refreshed review passed. ActivityPods
[PR #381](https://github.com/outlaw-dame/activity-pods/pull/381) introduced the
next nonactivated SQL and pool-admission slice:

- Apply `pg-preaccount-reservations.sql` then the new
  `pg-hosted-precompletion-role.sql` **only in a dedicated proof database**.
  The latter refuses active fixture worker/issuer memberships and revokes
  their former direct function grants. It does not add an account ledger.
- Provision separate restricted logins
  `paper_account_hosted_coordinator_login` and
  `paper_account_hosted_issuer_login`, granting respectively
  `paper_account_precompletion_worker` and
  `paper_account_hosted_issuer` with INHERIT TRUE, SET FALSE, ADMIN FALSE.
  The operator alone controls rows in `hosted_reservation_scopes`, binding
  each login to an approved provider/app and quota. The helpers cannot
  alter or enumerate the scope/ledger tables.
- Only scoped reserve/start/one-use-claim and exact scoped issuer lease
  functions are delegated. **No hosted role may execute completion**.
  SQL scope locks serialize admitted work with operator scope withdrawal;
  file withdrawal after dispatch requires reconciliation, not blind retry.
- The service-local adapters verify actual database, login, TLS and
  effective privileges on each checked operation. A real PG18 CI fixture
  with a CA-signed server certificate passed wrong-host TLS denial,
  direct SQL scope/privilege attacks, quota and concurrent fencing,
  and withdrawal during a dispatched mutation without fence reissue.
  This is disposable CI evidence, not proof of Railway service isolation.
PR #381 subsequently passed all nine exact-head CI checks and refreshed
Codex code review and merged into draft #335 at
`09ff2f34f91231eeba221b2d502ea74d776974b6`. The combined draft head
passed all fifteen reported checks. No production migration was performed.

[PR #383](https://github.com/outlaw-dame/activity-pods/pull/383) extends
the candidate with an isolated, lease-bound Ed25519 claim issuer and
transport-neutral authenticated request/reply protocol:

- The existing domain-separated approved-app mapping is authoritative:
  SHA-256 of the UTF-8 prefix `activitypods:approved-app:v1` followed
  by one NUL byte and the exact registered client ID. The proposed
  hosted SQL scope constraint accepts only this lowercase hex digest.
  Verify the actual registered ID before provisioning operator-owned
  scope rows. Do not truncate, normalize or silently alias the ID.
- The restricted issuer opens its own pinned-TLS SQL connection and
  loads its signing key and MAC secret from one verified role-specific
  configuration snapshot. Only authenticated request handling is exposed.
  Signing derives the owner, reservation ID and expiry from the exact
  live lease and signed provider scope; it cannot renew that lease.
- Separate hosted issuer MAC domains authenticate bounded canonical
  messages. Responses bind the request digest and nonce, in addition
  to the separately verified Ed25519 ticket. Retry of the same live
  reservation produces the same ticket, not another identity.
- The exact-head disposable PG18 TLS proof emitted positive evidence
  for real claim signing, exact app scope, response-replay denial,
  issuer authorization withdrawal and lease expiry bounded by operator
  authorization. PR #383 subsequently passed all nine exact-head checks
  and refreshed Codex code review and merged only into draft #335 at
  `1dd85a90808654ab23f439081b1f90cf91e64a96`. Its combined head
  passed all fifteen reported checks.

#### Provider PostgreSQL trust anchor (nonactivated)

[PR #385](https://github.com/outlaw-dame/activity-pods/pull/385) removes
the permissive certificate-verification policy from
`paper-deployment-scope.postgresTls()`. The same strict CA validation
now serves provider and helper configuration. A provider V1 signed
authorization remains usable for existing non-database policy checks
but cannot authorize a PostgreSQL connection through this helper.

For a V2 provider authorization, the offline operator signer accepts
`sign --pg-ca-sha256 <CA certificate DER SHA-256>`. Mount the matching
single, valid CA PEM as an owner-only regular file designated by
`PAPER_PROVIDER_POSTGRES_CA_FILE`. Do not supply an unsigned CA pin,
a certificate bundle, a symlink, or a permissive TLS fallback. The
PostgreSQL server certificate must match the signed hostname. Changing
the trust anchor requires a new signed document. The legacy scope
helper no longer implies that helpers may run in the provider's
credential environment.

The disposable PG18 integration proof at PR #385 head
`3a5fc956b509abb0b3ec847b9f70a15c40748795` emitted
`providerVerifiedTls:true`, `providerWrongHostnameDenied:true`,
and `providerLegacyTlsDenied:true`. This proves the configuration
helper's actual handshake with a dedicated nonprivileged probe login.
It does not establish the actual provider's runtime pool identity,
privileges, authorization freshness, or live Railway TLS readiness.
PR #385 subsequently passed all nine exact-head checks and refreshed
Codex review at `8717ab8f6b1098e5342ae6cfc08183073f0fd459` and
merged into draft #335 at `cdc63a4b487b9169e130061276c0620f6fac7efd`.
The prior lint-only failure was fixed and reverified.

#### Mutually authenticated coordinator-to-issuer transport

[PR #387](https://github.com/outlaw-dame/activity-pods/pull/387) adds
a separate signed helper V2 transport policy for the coordinator and
issuer. Both authorizations must bind the same distinct private domains,
distinct exact leaf certificate DER SHA-256 fingerprints, and transport
CA fingerprint. V1 helper documents cannot authorize network transport.
The offline signer accepts the complete peer pair through
`--coordinator-domain`, `--issuer-domain`, `--coordinator-cert-sha256`,
`--issuer-cert-sha256`, and `--transport-ca-sha256`. Each helper has
its own owner-only `PAPER_HELPER_TRANSPORT_FILE` with only its CA,
leaf certificate and private key. Never share the issuer's private
signing or TLS key with the coordinator or ordinary provider.

The issuer factory binds only its own resolved private interface on
port 3045. The coordinator reaches the exact authorized issuer, using
mTLS hostname/leaf pin validation plus existing request-bound MAC and
Ed25519 verification. No redirect, wildcard bind, arbitrary URL or
automatic retry. Request bodies, connection counts, in-flight operations
and network deadlines are bounded. The server and SQL authority share
one configuration snapshot, with revalidation across await boundaries.
The current DNS resolver uses the operating-system lookup; live DNS
latency/failure and private-interface selection remain deployment tests.

At exact head `d6f7e559712bcb8d67d8d31a34e273d4e43357d7`, real PG18
plus a separate issuer process emitted `mutualTlsIssuerNetwork:true`,
`alternatePeerDenied:true`, `networkAuthorizationWithdrawalDenied:true`,
and all previous proof fields true, `productionReleased:false`.
All nine reported checks and Codex code review passed; merged only
into draft #335 at `4ef56cb4fea8066960141ffa035b33c91c442cd1`.
No Railway helper was created or started.

#### Fedify sidecar staging efficiency checkpoint

December 5 live Railway inventory: Valkey 9.1.4 matches the pinned
staging lock image; Redpanda is still v24.1.3, unlike the newer
repository broker qualification. The existing Fedify service has
no deployment history. Only relevant variable names were inspected;
no secret values were retrieved. Do not assume live compression or
broker upgrade acceptance. Verify broker data, topics, compatibility,
supported migration and rollback before altering the image.

Sidecar PR [#264](https://github.com/outlaw-dame/mastopod-federation-architecture/pull/264)
retains the existing Brotli quality 0, 4 KiB threshold, wire format
and opt-in gate, reducing plaintext buffer allocation and redundant
validated-cache scans, and bounding envelope length before parsing.
The new 100-sample-per-arm Valkey 9.1.4 queue-path CI proof at
`395840e59e0e841eeef08c29538c76f854fe481e` reported worst-case p95
elapsed ratio 0.86167, p99 ratio 0.88466, CPU ratio 0.96932 and minimum
memory reduction 2.33537x versus plaintext. All frozen guards passed.
This is not an incremental before/after code benchmark or live SLA.

Retain the existing Zstd level 1 production image setting and
Gzip package compatibility default, and leave Brotli writes off until
all readers are confirmed compatible. Current work queues use atomic
bounded admission and delete-on-ack on Valkey/Redis, not the old
unsafe count-based trim; issue #144 remains open pending full rollout
acceptance. Preserve noeviction for protected queues and verify actual
memory, AOF, ACLs and replay/recovery. Do not merge old Redis 8.2-only
retention proposals over the portable Valkey implementation.

#### December 5 follow-up: resource budgets and broker migration

PR #264 passed 23 applicable checks and Codex review and merged at
`5c080aff9103a284d3fe2942c53edf94d46ebe9c`. PR #267 passed all six
applicable checks and review and merged at
`7c87bf519ba29baa9388c4b2d88862beee0ee13d`. The outbox completion
fallback reuses the extracted weighted TTL cache, with 8192 entries
and 4 MiB estimated weight per deduper, oversized-marker exclusion,
monotonic expiry and bounded warning frequency. A confirmed Redis
miss invalidates the local marker. The protocol bridge records
completion after projection and shares bounded in-flight work;
failure remains replayable. Eviction permits additional idempotent
replay, not authoritative denial or an exactly-once guarantee.

PR #268 introduces native Zstd expanded-batch/output and window bounds.
Default candidate 64 MiB, explicit integer range 16–256 MiB via
`REDPANDA_ZSTD_MAX_BATCH_BYTES`. The writer and decoder share the
ceiling, and the historical Zstd reader remains available after a
gzip/none writer rollback. Native Node 22 boundary/corrupt-frame tests
and real Redpanda 26.2.6 proof passed at
`7c73156cf6f6b4f66328c17b31db9d5bd7c2f319`: 5,000,000 synthetic raw
frame bytes, 6,666,872 serialized bytes, SHA-256 matched in both none
and Zstd arms. The Zstd arm used a 16 MiB ceiling. These are not signed
commit or throughput proofs. Full benchmark/scale CI remains required.
PR #268's RF3 gate failed twice: Zstd-2 won both runs, although Zstd-1
was eligible. Independent aggregate trials also favored level 2, but
the repeated matched matrix favored level 1 and rejected level 2.
Retain the existing default and gate; do not merge #268 on this evidence.
Stacked proof PR #271 measured peak RSS of approximately 260, 387, 490
and 815 MiB for 1, 2, 4 and 8 simultaneous 64 MiB decodes in fresh
Node 22 processes, respectively. All three waves per arm verified
SHA-256; a corrupt frame did not prevent a valid decode. This is not a
Kafka consumer memory budget or deployed concurrency limiter.
Historical expanded batches, aggregate consumer admission/RSS, gzip
expansion, and all independently deployed consumers need verification
before enabling a fleet-wide limit. Never skip an oversized retained
batch or advance its offset without processing.

Railway read-only inspection: `redpanda-data` exists; initially the broker
had no recorded volume backups or backup schedule. The last 24 hours
showed average CPU 0.001819 reported cores, average memory 0.22527 GB,
latest disk 0.08290 GB and zero reported network traffic. None of
these establish that the broker is empty, disposable, or unused.
No broker image or attached volume was changed. A manual 82 MB backup,
`453dcd2d-6919-4426-958b-a7ab0215708a`, was confirmed in Railway
(2026-12-05T10:48:50.755Z). This is a running-volume snapshot, not a
quiesced or restored application-consistent recovery point. A temporary
private inventory service failed before boot on registry HTTP 429;
it was deleted and the environment verified free of staged changes.
Topic, ACL and offset inventory remains unavailable. Preserve the live
v24.1.3 broker and volume until these migration gates pass.

Migration gate (nonactivated):
1. From the authorized private operator environment, inventory actual
   broker version and cluster feature version, health, broker identity,
   topic metadata/configuration, partition low/high offsets, group
   committed offsets, ACLs, credentials by reference only, tiered
   storage and license/enterprise feature status. Identify every
   producer and consumer and the correct Valkey/Redis bindings.
   Preserve an owner-only manifest; do not paste secrets into logs.
2. Quiesce writers and consumers before capturing a consistent backup
   and prove recovery on a separate, isolated target. An image rollback
   is not data rollback. Do not remove, remount or initialize the live
   volume without independently verified recovery and authorization.
3. If inventory proves a fresh replacement is appropriate and nothing
   requires preservation, qualify a clean pinned supported broker
   with existing topic-governance and replay proofs before routing.
   Otherwise rehearse each feature hop in order:
   24.1 → 24.2 → 24.3 → 25.1 → 25.2 → 25.3 → 26.1 → 26.2.
   Select and verify exact patched image digests and release-specific
   prerequisites before each hop; never jump feature releases.
   Check the cluster's active feature version, health, retained
   record digests, partition offsets, group offsets, ACLs and client
   compatibility after every hop. Do not enable paid features by default.
4. A finalized feature upgrade is not generally reversible by
   downgrading the image. Recover only from the verified isolated
   backup or explicit tested migration plan. Preserve the original
   volume until all acceptance checks pass.
5. Run staged traffic and the existing compression/retention/replay
   proofs with actual producer/consumer images. Only then consider
   enabling Brotli writers or changing memory/retention budgets.
   Document observed resource/cost changes, not theoretical savings.

Vendor sources:
- https://docs.redpanda.com/streaming/26.2/upgrade/rolling-upgrade/
- https://docs.redpanda.com/streaming/26.2/upgrade/deferred-finalization/
- https://docs.redpanda.com/streaming/24.3/upgrade/rolling-upgrade/
- https://nodejs.org/download/release/latest-jod/docs/api/zlib.html

#### Hosted dataset claim consumption

ActivityPods PR #388 passed all nine exact-head checks and Codex code
review at `02849e637fa12200053aad75389b4c9f671ed4c1` and merged only
into draft #335 at `77b3c0711d88f567249cbac1d24aaffc1f266954`.
It reuses the reservation and dataset claim ledgers, limits the hosted
admin login to two scoped functions, checks current provider/coordinator/
issuer/admin scope and exact signed claim, and serializes consumption.
Real disposable PG18 TLS proved one admission and two reconciliation
outcomes across concurrent pools, issuer scope withdrawal denial, and
no completion grant. SQL trusts the isolated verifier's digest; protect
its login and process boundary. A pending claim is not a created dataset.

The remaining work is provider-to-coordinator authenticated transport,
actual provider pool admission, authenticated dataset-admin network
transport, verified Fuseki TLS and dataset reconciliation, canonical
completion and actual isolated deployment. A signed
ticket is not independent current owner consent or immutable witness
evidence. The administrator must revalidate the current scope and
consume the exact ticket before storage effects, including after awaited
work. Existing fixture executables are not an acceptable hosted substitute.

Acceptance must include an environment/credential inventory with only variable
**names**, independently validated SQL role privileges, denied privilege
inheritance, wrong-service-role and cross-account IDOR attempts, forged/replayed
tickets, concurrent claims, uncertain SQL/Fuseki acknowledgments, restart,
credential rotation, and denial after expiry or removal of staging
authorization. All assertions must be observed in a genuinely hosted,
two-account, multi-worker rehearsal. Do not expose or log real credential
values, user identities, access tokens, SQL DSNs or private keys.

### Run in order

| Step | Expected evidence |
| --- | --- |
| Create the owner through the hosted browser | One signup operation reaches canonical completion. PostgreSQL, native WebID and Pod, and the hosted DID and signed repository resolve to the same owner. Retrying the operation creates no duplicate identity. The app receives a valid signed response at its registered PKCE callback. |
| Grant and exercise access | The signed-in owner grants the required rights. The app can use them through the hosted endpoints. Record the current consent generation, credential issue times and a successful signed repository readback. Keep any credentials used by the test in its private runtime. |
| Capture the recovery point | Verify the backups and record their identifiers and capture times for PostgreSQL, Redis, Jena and PDS. Confirm the backup includes the active grant and predates the revocation. |
| Revoke as the owner | Verify denial on the current deployment and record the independently attested revocation generation. Verify native owner access separately. |
| Recover the older state | Restore to the isolated target before routing requests to it. Check that admission requires the current independently verified generation, including after provider restart. Record the restore point and generation seen by each worker. |
| Verify the same account after recovery | On both workers, verify that the test's old browser grant, access JWT, authorization code, refresh credentials and PDS write are denied. Confirm that PostgreSQL still identifies one owner and that a newly authenticated owner can consent at a fresh generation without reactivating earlier credentials. |
| Verify authority failure | With the current authority unavailable to the disposable recovery target, verify that authorization fails closed. Reconnect it and verify the latest generation before retrying. |

For each denial, record which check rejected the request. Verify the credentials
are within their validity period. For one-use credentials, use distinct unconsumed
samples for the live and restored checks. Expiry or replay denial alone leaves
revocation-after-restore unverified. If recovery takes longer than a credential's
lifetime, record that case as pending and test it separately with an approved
controlled clock on the disposable environment.

Preserve the environment identifier, commit SHAs, image digests, redacted operation
identifier, pre/post generations, backup/restore identifiers, per-worker outcomes,
and links to protected logs. Remove bearer tokens, authorization codes,
credentials and private keys from evidence. Mark any unavailable step pending.
This rehearsal requires a hosted positive-signup deployment and an independent
current authority. The current staging Compose profile only supplies the
closed-release baseline.
