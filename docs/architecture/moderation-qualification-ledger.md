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
| Fedify audit | PR #403, run 49707229490 | Merged inventory; full 55 findings, production 33 (24 high, one critical, eight moderate). Successful inventory is not remediation. PR #409 initial non-forced candidate passed checks but left all counts unchanged; targeted compatible updates qualified: full 55→51; production 33→29, high 24→20; critical unchanged. Exact lockfile adopted in merged PR #413 (head bfc25b3f; all 16 PR workflows passed; audit run 49777495077); candidate SHA-256 `bc2cd4e57f7d4203e2f1f0eb76c505f48508e207e3cb3020080c0bcfb6bb79c3`. Remaining 20 high, one critical and eight moderate production findings need remediation |
| Independent classifier accuracy | Offline image evaluator and metric tests | Three local synthetic unit tests and synthetic control-flow qualification passed; reconciled head d395c410 passed media CI (run 49777565986) and PR #411 merged. No independently annotated corpus run or activation proof |
| External label subject receipts | PR #415, exact head 66fdf5df1e9766eadc06f744949305d4bc13e39d, broker run 49808432232 | Merged after four workflows passed. Sparse receipt reference ordering, source fences and concurrent cursor CAS verified; real Valkey AOF restart recovered projection cursor 64 and resumed through 128 with 128 receipt references. References only, not current label state; hosted activation and full source snapshots remain pending |
| Offline link snapshot publisher | PR #416, exact head e84f61ed2a35dd8358bba24dc49482ee662944a9 | Merged after three workflows passed. Optional operator Ed25519 attestation, locked monotonic publication, durable atomic replacement and conflicting repeat-generation refusal. Operator signature is not an upstream signature or proof of feed rights; no scheduled refresh, independent accuracy or activation |
| Native video reference qualification | PR #417 | Merged after corrected exact head 474a4ab576b6e1576310b4fa9e9675c3f0ff23f1 passed both workflows; Codex P2 build finding resolved. Native reference run 49809447523: two synthetic 4-second clips, vPDQ 4 frames per clip, repeat deterministic and distinct control, 5.58–15.84 ms; TMK repeated bytes identical and distinct control, 263344 bytes, 63.66–63.83 ms. Whole proof peak RSS 66208 KiB. Reference-only, not app conformance, independently measured accuracy or production throughput |

## 2026-12-16 — additional qualification evidence

| Area | Evidence | Remaining acceptance gate |
| --- | --- | --- |
| Aggregate-only link coverage | PR #421, exact head d27251381686c46c7a15d6e9d367adc9bdcae3de; AP interoperability, Fedify fast checks and federation delivery all passed | Merged. Four synthetic controls exercised real offline provider decisions and no-egress invariant. Independently annotated actual corpus, source rights and freshness remain unqualified. No runtime activation |
| Visual classifier evidence | PR #422, exact head 49a89be31c033da111c4afaae4dfe0ecfb244990; Media Pipeline Fast Checks run 49812267394 | Merged. Wilson uncertainty intervals, reviewed versus total truth support and missingness; five local synthetic metrics tests passed. No independent image/video corpus measurement or activation |
| Retained label projection integrity | PR #423, corrected head f1f17f857c2de0a2ca93f318d989e9e902c858df; broker run 49813098851 | Merged; all four workflows passed after resolving the Codex P1 template/class-boundary finding. Four sparse receipt references checked, deliberate missing fixture reference refused with unchanged cursor and no repair; 128 expected references verified after actual Valkey AOF recovery. Read-only expected-reference audit, not absence of orphan entries, complete history or effective label state |
| Critical model dependency patch qualification | PR #420, corrected head 3b6b74d61b37ff12fd29828d2b764160b2ae6f00, run 49812357022, artifact 17005994384 | Qualified candidate only; one in-range transitive dependency changed from 6.11.5 to 6.11.6. Candidate SHA-256 `ba631104e01d567c023ad369a822a9649851ec2478a95b1ad4d01f782b85fa46`. Generated ONNX roundtrip, 1506 + 127 passing tests (13 skipped), lint and audit passed; production critical 1→0, high 20→21, total unchanged 29; full critical 2→1. #425 exact adoption proposed independently; not deployed or integrated at the time of this record |
| Critical development dependency patch qualification | PR #426, exact head b8de927cdd530bb8d4b97be1fd14d6e720e6f970; run 49813668408, artifact 17007950591 | Qualified stacked candidate based on the exact #425 lock. Only development dependency cross-spawn 7.0.6→7.1.2 changed, existing ESLint range retained. Candidate SHA-256 `a9195514ed1cc37e38b79fd4ce69a1f21ce3e6247fcfb211622f3631feb77083`. Full critical 1→0 and total 51→50; production counts unchanged (zero critical, 21 high, eight moderate). Tooling smoke, lint, 1506 + 127 passing tests (13 skipped). Adoption branch prepared with exact candidate blob; no production deployment or integration claimed pending #425 and independent adoption CI |

Prior merge push checks: #415 federation delivery passed (two older checks superseded); #416 all three push workflows passed; #417 both push workflows passed. #421 three push workflows and #422 two push workflows also passed; #423 three push workflows passed. Do not interpret superseded checks as successful separate executions.

## 2026-12-16 — critical dependency adoption and proof regression prevention

| Area | Evidence | Acceptance and remaining gate |
| --- | --- | --- |
| Production dependency lock integration | PR #425, exact head `7a47bd2d2a5be5dc08ddc75b4b4c1204484f9165`, merged `ea3496cf6c83a17da8151e9c8608424d60331483` | All 16 PR workflows passed and exact-head Codex code review found no findings. Integrated lock contains the qualified protobufjs 6.11.6 candidate, SHA-256 `ba631104e01d567c023ad369a822a9649851ec2478a95b1ad4d01f782b85fa46`. Production audit critical zero, 21 high, eight moderate. This is source integration, not deployment. |
| Development dependency qualification refinement | PR #426 corrected head `c0f045941fbc4340efd6b2b279186d157d98d4af`, successful run 49815768370, artifact 17010006540 | Codex P2 finding resolved. Compare stable complete production advisory identities, including nested advisory details, affected nodes, ranges and severity; omit only top-level derived remediation metadata (effects and fixAvailable), while retaining raw before/after audits. The run rejected a same-severity identity substitution control, allowed derived metadata variation, and verified unchanged production identities, full critical 1→0, total 51→50. Candidate SHA-256 unchanged: `a9195514ed1cc37e38b79fd4ce69a1f21ce3e6247fcfb211622f3631feb77083`. One-shot qualification PR closed; exact candidate adoption in #430, head `f3a7c0fdca1b26ffbaede13bd4a10b0630d30041`; integration qualification pending at this record. |
| Label recovery proof compile gate | PR #429 corrected head `fbf5cdb5bee086e96d432f7393a13251cd851916`, merged `5c5af28d5b637acce8fff7305b990f7ec58ef534`; broker run 49815846453 | Three PR workflows passed. Strict no-emit typecheck of the recovery proof and journal imports runs before isolated brokers start. Existing named Redis import and bracket environment access typing errors corrected; no proof assertion or runtime changes. Real broker audit and AOF recovery proof passed. Initial Codex review found no findings; final type-only correction independently inspected, no unresolved threads, refreshed Codex review requested but not yet recorded at merge. |

No production or staging deployment, corpus qualification, provider replacement,
or hosted enablement is established by this evidence. These changes strengthen
existing milestones; do not increase the full-milestone tracker numerator on
the basis of a synthetic proof or dependency candidate.

## 2026-12-16 — follow-up qualification

| Area | Exact evidence | Scope and outstanding acceptance |
| --- | --- | --- |
| Development lock integration | PR #430 head `f3a7c0fdca1b26ffbaede13bd4a10b0630d30041`, merged `2cb5461a89d63f7883a71df2003ce1bc70cda3ea`; audit run 49816223876 | All 16 PR workflows passed and exact-head Codex review found no findings. Exact lock blob `b174b91ef148697cfa9cc6d324f9c9cd077dc001` matched the qualified candidate. At that audit time both scopes had zero critical findings. Post-merge interop and fast checks passed; federation delivery image build failed on a native dependency upstream download timeout, with deployment skipped. A later PR image build (run 49946546994) succeeded; it is not a successful replay of the failed merge run. |
| New audit observation and candidate | PR #443 diagnostic head `8c40dc16e50ee6f68e51a825cbdfb845f1a64cd7`, run 49947175179, raw diagnostics artifact 17068525100 | Actual fresh before/after audits: integrated baseline full 50 (one critical, development-only), production 29 (zero critical, 21 high); isolated prospective URI patch full 49 (one critical), production 28 (zero critical, 20 high). Candidate refused as intended by zero-critical gate. The new development-only critical was present before candidate resolution, not introduced by the candidate. Combined non-forced resolution at `ac7ad4cedac5da289adf9a227b3e7afb17a62ec0` failed before a candidate existed due to npm resolver error (run 49947468453). Sequential resolution at `3249d32d4bb807b1d36640703973fba0a3959c06` is awaiting qualification; no approval or integration claimed. |
| Visual offline corpus admission | PR #440 exact head `9e544c9304dea03b7ca16b5c200cec84e0c07d5c`, merged `c3b64cc6fc02497ea875959fbe8b5b913f385543`; run 49946331558 | Exact-head Codex review no findings; media fast-check job logged 140 passing tests, three broker-version end-to-end checks and final image check passed. Five local target metrics tests passed; independently annotated attestation and both truth classes required before model execution. No real corpus result; offline manifest schema intentionally requires the new attestation flag. |
| External label source admission | PR #442 exact head `ebdc30a1233461f551e5ef813d330a7863e23968`; fast-check run 49946546956 | All three PR workflows passed; eight snapshot tests executed, including malformed subject rejection, held admission capacity across timeout and recovery, and key-identifier revalidation. Exact-head Codex review found no findings; merged `076cd1f41d89ed615ed1fbeff9aa8038ba86edf7`. No live external label subscription or snapshot authority established. |
| Offline link warning uncertainty | PR #441 corrected head `85fb3e914c5c6123c5fb7132cf92a9c6e0e1a307`; fast-check run 49946987634 | All four exact-head PR workflows passed. Actual logs show three evaluator tests now executed within the curated fast checks (1,526 primary tests passed). Wilson intervals and explicit denominators, including undefined zero-warning precision; no URL visits or live provider change. The initial fast-check list omitted the evaluator tests, corrected before merge qualification. Exact-head Codex review found no findings; merged `bfaef857f3f8608133b547f2798032cbbc29cec8`. |

The newer audit supersedes the earlier zero-critical full-tree observation;
the production critical count remains zero in the retained fresh baseline.
Do not equate an audit pass or failed gate with deployment, a production
security certification, or an actual independent corpus result.

## Boundaries

Retain the existing MRF policy authority, media workers, labeler-specific
receipt authority, approved stores and existing Google providers until
replacement capability is proven. No new live egress, public label service,
automatic rejection, external publication, signup/PDS work or production
configuration is authorized by this evidence. No tracker completion claim
for candidates that have not passed exact-head checks.
