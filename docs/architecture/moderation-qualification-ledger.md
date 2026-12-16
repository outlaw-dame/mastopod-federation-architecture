# Moderation and link safety qualification ledger

## 2026-12-16 — development evidence

This ledger supplements the protocol moderation acceptance tracker and
local model qualification document without changing their production gates.
It records demonstrated implementation scope separately from live behavior.

| Area | Evidence | Status and remaining gate |
| --- | --- | --- |
| AP MRF v2 | Prior staging deployment 0d91bc8f-d04c-417e-84d2-e2c3e3f51ba3, effective requested and persisted profile v2 | Dry-run only; no new production enforcement |
| External AT receipts | PR #393, exact head 079feb446cdf75777de4eab28f3431498e32739e, broker run 49707319819 | Merged; isolated AOF restart at cursor 128 and capacity refusal verified; hosted durability and subscription activation remain separate |
| Verified receipt pages | PR #406 original head df9c117, run 49708408209 | Merged after all four reconciled-head workflows passed, including real broker run 49744000433. Sparse pages cannot establish completeness; no projection or enforcement enabled |
| Visual PDQ | PR #391 merged | Three native reference RGB vectors verified; resized fingerprints remain review evidence; vPDQ/TMK and independent accuracy outstanding |
| Visual warm qualification | PR #407 original head 079ecde, run 49708556236 | Two 24-sample synthetic measurements. Host p50 83.96 ms/p95 86.56 ms; Alpine p50 84.63 ms/p95 89.56 ms. One admitted request, three busy, recovery confirmed. Merged after three reconciled-head workflows passed. Not a throughput SLA |
| Link safety | PR #405 original head 4b5fda8, four prior workflows successful | Revised candidate keeps exact URL hashes local, reports list misses unknown, bounds file reads and refuses changing same-generation snapshots. Distinct review-only media attribution prevents automatic MRF enforcement. Final head 7cd11a9 passed all five workflows and merged; no feed activation |
| Fedify audit | PR #403, run 49707229490 | Merged inventory; full 55 findings, production 33 (24 high, one critical, eight moderate). Successful inventory is not remediation. PR #409 initial non-forced candidate passed checks but left all counts unchanged; targeted compatible updates qualified: full 55→51; production 33→29, high 24→20; critical unchanged. Exact lockfile adoption proposed in #413 |
| Independent classifier accuracy | Offline image evaluator and metric tests | Three local synthetic unit tests and synthetic control-flow qualification passed; original exact-head media CI passed, reconciled head needs fresh CI. No independently annotated corpus run or activation proof |

## Boundaries

Retain the existing MRF policy authority, media workers, labeler-specific
receipt authority, approved stores and existing Google providers until
replacement capability is proven. No new live egress, public label service,
automatic rejection, external publication, signup/PDS work or production
configuration is authorized by this evidence. No tracker completion claim
for candidates that have not passed exact-head checks.
