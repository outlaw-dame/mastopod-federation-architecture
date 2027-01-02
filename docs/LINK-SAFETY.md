# Link safety

Links in posts are checked against Google's lists of malware, phishing
(social engineering), unwanted-software and harmful-app pages.

## What uses it

- **Link previews (fedify-sidecar).** The sidecar won't build a card for a
  listed page, and won't fetch it, on either network. The same goes for a
  redirect to one, or an author link inside a card.
- **Pods and apps.** `POST /internal/link-safety/check` on the sidecar, with
  the `ACTIVITYPODS_TOKEN` bearer token and body `{"urls": [...]}` (up to 20
  links), answers each link as `safe`, `unsafe` (with its threats) or
  `unknown`, and includes the `advisory` line a warning must carry.
- **Media pipeline.** Remote media sources get a `malicious-source` safety
  signal. The pipeline only reports it; MRF policy decides what to do.

## Privacy

No link is sent to Google. Each link is canonicalized and split into host
and path expressions, as Google specifies, and only the first 4 bytes of
each expression's SHA-256 hash leave the server. Google answers
with the full hashes it lists under those prefixes, and the comparison is
done here. Answers are cached in Redis and shared by every replica, so most
links never cause a lookup. A listed page is kept for at most 30 minutes.
A clean answer is kept for as long as Google says.

## Settings

| Setting | Meaning |
| --- | --- |
| `LINK_SAFETY_PROVIDER` | `safe-browsing` (default) or `web-risk` |
| `SAFE_BROWSING_API_KEY` | Google API key with the Safe Browsing API enabled (`GOOGLE_SAFE_BROWSING_API_KEY` also works) |
| `WEB_RISK_API_KEY` | Google Cloud API key with the Web Risk API enabled (falls back to `SAFE_BROWSING_API_KEY`) |
| `SAFE_BROWSING_FAIL_CLOSED` | `true`: link previews also skip links that Google couldn't answer for |
| `LINK_SAFETY` | `false` turns the check off |

Without a key, every link comes back `unknown` and nothing is blocked.

## Which provider

- **Safe Browsing** (v5 `hashes.search`) is free, but its terms limit it to
  non-commercial use.
- **Web Risk** (v1 `hashes.search`) is Google Cloud's commercial service.
  It uses the same hashing, so switching is a setting and a key, with no
  code change. Any deployment that charges, runs ads or otherwise makes
  money should use Web Risk, with its own Google Cloud key.

## Showing a warning

Google's terms set the rules for warnings shown to people
(https://developers.google.com/safe-browsing/v4/usage-limits#UserWarnings):

- Warn only on an `unsafe` answer. Never warn on `unknown`.
- Hedge the wording: "may be", "suspected", "likely". Never say a page is
  definitely unsafe.
- Show the advisory line, "Advisory provided by Google", linked to
  https://developers.google.com/safe-browsing/v4/advisory. Don't show it on
  warnings that come from other sources.
- Before people rely on the protection, tell them it can miss some unsafe
  pages and can flag some safe ones in error.
- Suggested headlines: social engineering, "Deceptive site ahead"; malware,
  "Visiting this site may harm your computer"; unwanted software, "The site
  ahead may contain harmful programs".

## Offline phishing intelligence (opt-in candidate)

Set `LINK_SAFETY_PROVIDER=local-phishing` and
`LINK_SAFETY_SNAPSHOT_PATH=/absolute/path/to/phishing-snapshot.json` in
each service using this provider. No Google API key is needed or consulted.
There is no fallback to Google. Keep the existing provider until feed
qualification and downstream warning attribution have been checked.

The local provider uses exact browser URL SHA-256 hashes (scheme, port,
path and query retained; fragment omitted; credentials refused). Do not
reuse Google's host/path expression hashes. A match is suspected phishing;
a miss returns unknown with reason `not-listed`; it is not a guarantee of safety.
Missing, invalid or expired data returns unknown, not safe. A fresh previous
snapshot can survive a failed reload, only until its original expiry.
No URLs, hostnames or hash prefixes are sent outside the process.

The operator-managed, read-only file is a JSON object:
version: 1, source: "Phishing.Database", createdAt and expiresAt (UTC epoch
milliseconds, at most 24 hours apart), hashes (nonempty array of lowercase
64-hex SHA-256 values, at most 100,000). Maximum file size 8 MiB.
Publish via atomic rename from a trusted updater; no untrusted writer
may access the directory. No runtime downloads or page crawling. Reloads
are coalesced and limited to one per minute per process. Both compiler and
runtime require absolute paths and bounded regular-file reads. An existing
publication generation cannot change its expiry or contents during reload. Source origin,
checksum, actual publication age, license notices and corpus coverage must
be verified before generating the snapshot. A hash list alone is not proof
of source authenticity. Do not refresh expiry on unchanged stale upstream data.

Recommended source: the active exact URL list from
https://github.com/Phishing-Database/Phishing.Database (MIT; preserve
upstream notices). Do not import inactive URLs or whole-domain lists as
exact matches. The repository provides checksums; upstream data licensing
and terms must be confirmed for the chosen download. This candidate does
not provide malware, unwanted-software or harmful-app coverage equivalent
to Google. URLhaus commercial usage requires separate terms review.
Do not enable until a bounded feed updater, independent accuracy checks,
and downstream provider-specific attribution are qualified. No private
URL content is sent to a threat-intelligence service.

The offline compiler is available from the fedify-sidecar directory:
```sh
node --import tsx scripts/build-local-phishing-snapshot.ts \
  /trusted/active-urls.txt /trusted/phishing-snapshot.json \
  "$VERIFIED_SHA256" "$UPSTREAM_PUBLICATION_ISO_UTC"
```
The checksum must come from independently authenticated source metadata,
not be calculated from an unverified download and treated as authenticity.
Publication must use canonical ISO UTC including milliseconds. The compiler
rejects an expired publication, unsupported URLs, an empty list, oversized
inputs, and capacity overflow without replacing the previous snapshot.
It never downloads URLs or prints entries. Run as a dedicated trusted
updater with the snapshot mounted read-only for the application processes.
The current 100,000-entry bound requires a fresh active subset that fits;
historical full lists are not supported or silently truncated.

Media adapters preserve local reputation as `local-phishing-review-v1` with
`review-phishing-source` rather than the existing Google-derived source.
MRF records a dry-run review trace and excludes the candidate from automated
media enforcement even when its labels appear in a configured blocking list.
An unlisted result emits no clean media signal. Preview behavior follows the
existing fail-closed setting; with this limited-coverage provider unknown
results remain unknown, so do not activate it as an equivalent Google replacement.

### Operator-attested publication and restart-safe generation admission

The offline publisher also accepts `--attested <manifest> <trusted-public-key>`
instead of the direct checksum and publication arguments. The absolute
manifest file is at most 4 KiB and contains exactly version (1), source
("Phishing.Database"), publication (canonical ISO UTC with milliseconds),
sha256 (lowercase hex of the original source bytes) and signature (canonical
base64 Ed25519 signature). A trusted operator signs the UTF-8 JSON array
["papel-phishing-publication-v1", source, publication, sha256] after independently
authenticating upstream provenance, actual publication time and terms.
The updater holds only the pinned operator public key, never a signing key.
This proves operator attestation, not native upstream publisher signing.
No feed download or signing automation is introduced.

The publisher reports the SHA-256 of the exact snapshot bytes it wrote
(or retained when idempotent), the source digest, and, in attested mode,
the manifest digest and SHA-256 of the trusted public key's DER SPKI.
An operator may use `--verify-attested` with the same source, retained
snapshot, attestation and public-key inputs; it independently reconstructs
the expected generation and verifies the retained contents without
acquiring a publication lock or writing the snapshot. The resulting
snapshot digest is suitable for correlation with the offline evaluator's
snapshot digest. It identifies the exact file read, not a guarantee that
the file could not later be replaced. It does not authenticate upstream
freshness, certify data rights, or activate the provider.

Publication serializes cooperative updater processes with an exclusive
lock in the trusted output directory; it verifies the retained previous
generation before replacing it, even after process restart. Same-generation
identical data is idempotent; older or conflicting data is refused. The
snapshot and directory are synchronized around atomic rename. No untrusted
writer may modify the directory. A crashed writer can leave a lock: an
operator must establish that the old writer has stopped before manually
clearing it. Do not clear a valid snapshot or reset generation to resolve
a stale source. Runtime remains opt-in and unchanged; actual feed acquisition,
source rights, independent detection coverage and safe activation are still gates.

### Independent offline warning coverage evaluation

The operator-only evaluator consumes one read-only snapshot and independently
annotated public URL corpus. The input must not come from private user
history or be labeled using the same upstream feed being evaluated. It never
visits a URL, resolves DNS, calls a reputation service, or emits sample-level
results. Use permitted, independently labeled historical corpus records in
an isolated environment; do not put actual sample data in CI.

```sh
node --import tsx scripts/evaluateLocalPhishingCoverage.ts \
  /trusted/phishing-snapshot.json /trusted/independent-corpus.json
```

The corpus JSON requires `publicCorpus: true`, `independentlyAnnotated: true`
and `samples`, an array of 2–2,048 objects with exactly `url` (an HTTP(S)
URL) and `phishing` (independent boolean annotation). Both truth classes
are required. Duplicate canonical URL hashes, credentials, invalid URLs
and non-regular input files are refused. The evaluator freezes the actual
snapshot generation and time and reports its SHA-256, manifest digest,
aggregate listed/unlisted counts by truth class, warning recall, benign
warning rate and warning precision. Explicit truth-class and warning
support counts and two-sided 95% Wilson score intervals accompany the
three ratios. Zero denominators are null. Even zero observed benign warnings
can have a large upper uncertainty bound with few observations. The interval
assumes independent binomial samples, not repeated variants of the same
site or biased corpus selection; it is not a production assurance threshold.
The evaluator also reports aggregate distinct hostname counts, shared
truth-class hostnames, the largest hostname's share of each truth class,
and a descriptive equal-hostname-weighted warning rate per truth class.
Grouping uses the parsed hostname (ignoring a terminal DNS root dot),
without DNS or public-suffix lookup; related subdomains, infrastructure,
campaigns and time-correlated samples can still be dependent. The weighting
is not a confidence interval, not a correction that establishes independence,
and does not replace URL-level metrics. No hostnames or per-host results are
emitted. Use these diagnostics to identify concentrated corpus designs.
Unlisted
results remain unknown, never safe. Unavailable or invalid data refuses
the entire run instead of reporting misleading coverage.

For refresh qualification, an optional third absolute path names a second
frozen snapshot of the same local provider. Both must be accepted by the
real checker at the same evaluation time, and the candidate must have a
strictly newer local generation timestamp. The report includes the two
snapshot digests, local generation timestamps, entry counts, age and
remaining validity, plus aggregate retained/added/removed warnings and
retained unknowns separately by independent truth class. Compare only on
the identical corpus. This is not an upstream freshness attestation,
cross-provider comparison, safety verdict for unlisted URLs, or entitlement
to acquire a feed. No sample identities, hashes or hostnames are included.

Operator attestations are not proof of rights, source independence,
representativeness or correctness. This is not a runtime provider change,
an activation gate by itself or evidence of malware coverage. Synthetic
CI tests validate evaluator behavior only; independently curated corpus
measurements are still required.

### Source qualification observation — 2026-12-16

A review of the upstream README and license (without fetching any listed
site or feed contents) found the following distinct source metadata:

- [Phishing.Database README](https://github.com/Phishing-Database/Phishing.Database)
  displayed version V.2026-12-13.19 and a 60,648 count of active-now links,
  which is not the same named artifact as the published active-links
  download. Do not treat a README timestamp or count as the authenticated
  publication timestamp or entry count of a particular downloaded artifact.
  The displayed date is older than our 24-hour publication limit on the
  review date; it cannot justify a fresh snapshot.
- [Checksum repository](https://github.com/Phishing-Database/checksums):
  upstream documents checksums for named artifacts. Verify the exact artifact,
  checksum binding and actual publication time before signing an operator
  attestation; never substitute the active-now figure for that artifact.
- [Repository license](https://github.com/Phishing-Database/Phishing.Database/blob/master/LICENSE):
  MIT software and documentation license. Confirm data provenance and
  rights for the chosen artifact, including any third-party contributions,
  before commercial publication or integration.
- [OpenPhish terms](https://www.openphish.com/terms.html) restrict commercial
  use; do not silently use its free service in a commercial deployment.
- [URLhaus community API](https://urlhaus.abuse.ch/api/) is malware-focused,
  and commercial use may require a paid subscription. It is not interchangeable
  with active phishing URLs and is not included by this candidate.

These are source-selection observations, not a feed authenticity, license
clearance, accuracy or equivalence proof. No source data was downloaded,
no feed refresh was scheduled, and no existing provider was replaced.
