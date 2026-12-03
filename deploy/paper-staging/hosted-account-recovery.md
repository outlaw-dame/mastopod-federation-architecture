# Hosted PostgreSQL signup and recovery rehearsal

Track evidence for [production gate #186](https://github.com/outlaw-dame/mastopod-federation-architecture/issues/186).
Use one synthetic owner throughout, from the first browser signup through recovery.
Run on an isolated, disposable hosted deployment. Production signup stays closed
while the rehearsal is pending.

## Baseline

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

## Railway staging

[The papel-staging project](https://railway.com/project/93161ec9-89dc-49a2-82a4-45220f357245)
has a staging environment with successful PostgreSQL 18.7 and Redis 8.2
deployments. Both have persistent volumes and no public TCP proxies. The
PostgreSQL database has no application tables yet. The private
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

## Deployment prerequisites

Record the disposable deployment and exact build revisions, the trusted HTTPS
origins for the provider, frontend, app callback and PDS, and the isolated data
stores. Wire the positive provider enrollment and canonical account completion
path to restricted PostgreSQL roles, protected Jena, the app's PKCE callback
and a signed PDS that an independent reader can access. Verify that requests use
the disposable identities and stores before creating accounts or taking backups.
Use a separate recovery target and keep the current authorization authority
reachable from it. The rehearsal may exercise these components with synthetic
data while archive qualification proceeds separately.

## Run in order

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
