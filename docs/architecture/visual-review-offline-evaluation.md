# Offline visual review qualification

The existing local visual review decision is measured without a second
classifier, database, worker, API, or network request. This is an offline
operator evaluation, not runtime admission or a new moderation policy.

Run from the media-pipeline-sidecar checkout in a qualified environment
with the exact verified local model and candidate dependency versions.
Provide an absolute directory of explicitly permitted public images and
an absolute JSON manifest, both read-only. Curate labels independently
before evaluating; do not tune thresholds on the final held-out corpus.

```json
{
  "publicCorpus": true,
  "independentlyAnnotated": true,
  "samples": [
    {
      "file": "fixture.png",
      "sha256": "<verified-image-sha256>",
      "expected": { "nsfw": false, "nsfl": false }
    },
    {
      "file": "independently-annotated-positive-fixture.png",
      "sha256": "<verified-positive-image-sha256>",
      "expected": { "nsfw": true, "nsfl": true }
    }
  ]
}
```

```sh
node --import tsx scripts/evaluateLocalVisualReview.ts /trusted/corpus /trusted/manifest.json
```

The manifest requires explicit independent-annotation attestation and at
least two samples with positive and negative truth support for each label.
Unsupported manifests are refused before classifier or image processing.
The illustrated two-row structure is not a representative corpus. The
tool reports per-label TP, FP, TN, FN, precision, recall, specificity,
false-positive rate and F1. Unavailable review never counts as negative.
A run fails when any decision is unavailable or a class lacks positive
or negative support. Ratios with zero denominator are null. Only aggregate
results, model identity, manifest digest and elapsed time are emitted.
The evaluator validates bounded regular files, exact per-image digests,
unique names and hashes, and a maximum of 256 images at 8 MiB each.

Before model evaluation, optionally append `--preflight` to the existing
command (also compatible with `--video`). No model path is required for
preflight. It streams the bounded corpus through the same per-file digest
and media admission checks, reporting a manifest digest, sample count and
aggregate verified bytes only. Images must match the declared filename
format, respect the configured pixel limit and not report multiple pages.
This is decoder-reported metadata, not proof of static content (including
formats the decoder may expose as a first frame). Video preflight verifies
only the bounded MP4 container header, not decodability or timeline coverage.
A successful preflight is admission evidence, not accuracy or independent
annotation evidence. The actual evaluation repeats admission to verify the
bytes it processes.

Corpus attestation is an operator responsibility, not automatic proof of
permission, representativeness, independence, or annotation quality.
Keep any sensitive source media outside CI, and do not upload images or
sample identifiers. Evaluate separate consented, lawful, representative
public corpora and report denominator and annotation limitations. Use
independent review of false positives and class-specific performance before
any activation assessment. No new activation threshold is supplied by
this utility. Sampled-video and audio accuracy require separate corpora.

Per-label evidence also includes total truth support and unavailable positive
and negative observations, independently of reviewed denominators. Positive
and negative review availability is reported separately; an unavailable
observation never improves either availability metric. Require exactly one
qualified model observation with consistent model ID, revision, sample count
and coverage for both images and clips. Missing or ambiguous provenance is
unavailable, not a negative result. Report
two-sided 95% Wilson score intervals for reviewed precision, recall, false
positive rate and specificity; a zero denominator remains null. Small or
imbalanced samples can have wide intervals even when the observed score is
perfect. Intervals assume independent binomial observations; correlated
near-duplicates, annotation uncertainty and nonrepresentative sampling can
invalidate population inference. No interval or point estimate substitutes
for corpus quality, governance review or a production acceptance decision.

## Separate sampled-video corpus

Use the same manifest shape with independently annotated whole-clip truth
labels and only local MP4 files. Run the existing evaluator with a final
`--video` argument:

```sh
node --import tsx scripts/evaluateLocalVisualReview.ts /trusted/clips /trusted/clip-manifest.json --video
```

Video mode limits the corpus to 32 clips of at most 32 MiB each and refuses
image filenames or mixed corpora. A bounded regular-file read is verified
against the manifest digest before a private temporary MP4 copy is created;
the copy is removed even if review rejects. This calls the existing bounded
local CPU review, with no new decoder, model or moderation authority.
Each reviewed clip is one observation against independently annotated
whole-clip labels; missing or incomplete review remains unavailable. Report
aggregate reviewed frame count as well as clip-level confusion metrics
and Wilson intervals. At most eight sampled frames can be examined per
clip, so a negative decision is not complete timeline coverage or proof
of safety. Keep the video and image results separate; the synthetic
admission controls are not classifier-accuracy evidence. No corpus is
downloaded or copied into CI.
