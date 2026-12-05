# Hosted helper staging inventory and launch handoff

**December 5, 2026 — nonactivated. Production signup CLOSED.**

## Reviewed implementation

ActivityPods draft #335 integration head `d255bcf1d60cc99eb5bdf9520167d20c5cbecb65` includes:
- #404 independent historical creation receipt verification, 7/7 exact-head workflows and Codex code review passed; merged `b90b4971f6e97a184b3321d4f2e59f828922ab7c`.
- #405 signed V4 exact-scope post-expiry SQL reconciliation reader, 8/8 workflows and Codex code review passed; merged `fe5f184a308eb5476816e8183de2d2bc28885821`. [Actual PG18 proof](https://github.com/outlaw-dame/activity-pods/actions/runs/47550141274/job/145767708613) confirms privilege drift, permit/authorization withdrawal and mixed secrets denied, no storage/completion capability.
- #406 literal isolated runtime launch commands, startup/shutdown bounds, idle authorization watchdog, one-shot SQL observation, 8/8 workflows and exact-head Codex review passed; merged `d255bcf1d60cc99eb5bdf9520167d20c5cbecb65`.
- Prior combined head `0f5f3727d8e28f6030362a2c4222e01c2b8c6b27` passed 12/12 combined workflows. The newest combined head's workflow results are not yet visible; do not count the older run as the newest certification.

See [ActivityPods launch contract](https://github.com/outlaw-dame/activity-pods/blob/d255bcf1d60cc99eb5bdf9520167d20c5cbecb65/docs/paper-hosted-helper-launch.md) and [independent creation evidence boundary](https://github.com/outlaw-dame/activity-pods/blob/d255bcf1d60cc99eb5bdf9520167d20c5cbecb65/docs/paper-dataset-creation-evidence.md).

## Railway staged resources — no deployment

Project `papel-staging` (`93161ec9-89dc-49a2-82a4-45220f357245`), environment `staging` (`ec8fdfe3-31f3-4a77-8ef7-f9c7caa847df`). Verified patch `6c670070-86f0-4011-9e2e-f2d1646423ac` contains exactly four non-destructive empty service creates; no shared-variable/network changes. Do not apply the patch together with unrelated changes.

| Service | Staged service ID | Fixed role |
|---|---|---|
| paper-issuer | 5c2e4411-98d5-4a6d-929d-d2c6fc18444a | issuer |
| paper-coordinator | 6764e2e4-8271-456d-9543-4e0816605e3e | coordinator |
| paper-dataset-admin | e273e9c0-c089-4062-9c23-4f1871525bde | dataset-admin |
| paper-dataset-reconciler | 8b2a8b55-eb21-456f-b7fe-efaf0deb5d6e | dataset-reconciler |

All four have null image/source and no deployment. These are staged identities, not observed private DNS names or independently qualified workloads. Verify final IDs and actual private domains after applying only the reviewed empty service patch; never sign guessed names. The existing `pod-backend` service (`fa1abf0d-a97a-4eed-89e3-1530bdb3183e`) has no deployed source and must not be duplicated.

## Required deployment work

1. Recheck staged changes and exact combined CI before applying the empty service definitions. Use a reviewed digest-pinned image and non-root, exec-form launch contract. No public domains, TCP proxies or shared administrator credentials for helper services.
2. Prepare dedicated database roles and operator-owned permissions in an explicitly disposable, verified database. Verify hostname TLS trust, restricted SQL grants, and separate CA/leaf pins. Do not apply proof migrations to an unidentified database.
3. Keep the offline staging operator signing key offline. Generate separate service identity keys and peer credentials within their respective custody boundaries; use the existing `sign-helper` and `sign-peer` commands. Reconcile authorization is short-lived and single-claim only.
4. Implement and review the platform secret-delivery adapter. Railway injects variables at runtime; these cannot directly satisfy the strict owner-only file and environment contract. Review the allowlisted runtime metadata and securely provide bounded owner-private files to the non-root role, with no logs, build-time secrets, fallback credentials or cross-role key reuse. [Railway variables](https://docs.railway.com/variables), [variable reference](https://docs.railway.com/variables/reference), [start commands](https://docs.railway.com/deployments/start-command). Do not weaken helper admission or silently discard unexpected privileged variables.
5. Current HTTP signup still calls the disposable coordinator path; hosted mode is refused. Integrate authenticated hosted provider admission and actual account orchestration only with a safe continuation and canonical completion boundary. An observation-only dataset reply cannot authorize a WebID/DID or account completion.
6. The independent storage-native creation witness, exact retained immutable receipt readback, protected observation, canonical completion, physical PITR and independent custody certification remain open. The reconciler observes only the expired pending SQL claim; it has no storage credentials or completion authority. A successful process startup, historical receipt verification or a staged service ID is not a production release.

No live deployment, credential injection, database migrations, storage mutations or custody changes occurred in this pass. Separate security review is still unconfirmed.
