# Paper unified-account release closeout and scope control

December 9 2026. This is a priority/index supplement, not a replacement for [P0 #186](https://github.com/outlaw-dame/mastopod-federation-architecture/issues/186), [ActivityPods hosted #335](https://github.com/outlaw-dame/activity-pods/pull/335) or [federation staging #239](https://github.com/outlaw-dame/mastopod-federation-architecture/pull/239). Signup CLOSED. No percentage of completion inferred from PR counts.

Owner approved bounded closeout of existing federation work, then return immediately to unified account. No optional feature expansion as release prerequisite.

- #277: exact-image runtime qualification, 15/15 previous head; patched Node security release 22.24.0 available Dec 9 (https://nodejs.org/en/blog/vulnerability/december-2026-security-releases). Re-pin verified images, fresh strict scans, actual runtime and deployment command proof; master can trigger deployment, so no premature merge.
- #278: 15/15 previous head, topic isolation and relay fixture isolation; overlaps #277 RemoteKeyDocumentFetcher and shutdown. Retain one stronger implementation, reconcile/test combined head before merge, no duplicate handlers.
- #279: 3/3 previous head, disposable transaction/replay proof only; preserve evidence, never activate transactions on basis of RF1 experiment.
- #268: 11/12 prior head, RF3 benchmark failed; investigate evidence without relaxing resource/security gates. #271 stacked aggregate proof 3/3; qualify on reconciled parent.
- No new broker, orchestration, storage migration, labeler/feed service deployment or optimization until P0; document optional plans.

P0 resume: resolve ActivityPods #500 (11/12 prior head; hosted reservation SQL/TLS failure), actual native SemApps WebID/SAI registration on original Pod, independent native consent readback, service-owned hosted signing/PLC/PDS and AP execution, canonical seal/activation, immutable independent custody and restore verification, exact-image qualification, authorized real hosted browser account acceptance across Solid/AP/AT, independent security review, deliberate release. Keep existing authority model, no new enrollment system. Record exact heads and real evidence in #186. Do not confuse local/disposable proofs or green CI with production readiness. No production fuse changes from docs or federation closeout.
