# Local moderation model qualification

## Boundaries

The existing media workers produce evidence; MRF owns policy. No second
media processor, remote model endpoint, or database is introduced. Private
or unknown-visibility inputs never go to external safety adapters; no
local candidate evidence is exported for private objects. The review
profile does not authorize takedown or prove safety.

## Text

The sidecar runs one text model, EmbeddingGemma 2, in its own process
(`fedify-sidecar/topic-model/`). It sorts posts into topics and judges the
content terms that are blocked only in some uses. The earlier quantized
all-MiniLM-L6-v2 model, which compared every post with the review concepts, is
retired. Qualify any further classifier against curated safe, abusive and
counterspeech fixtures with per-language precision/recall and subgroup
false-positive rates. No identity inference or single-score account suspension.
Use existing MRF storage and local inference.

## Visual candidate

OwenElliott/image-safety-classifier-xs, MIT fine-tuned weights and Apache-2.0
SwiftFormer base, pinned revision 606ad3dfd6a023215e3ab0797040437cc365977b.
ONNX graph SHA-256: 8c28c49d9075f3ad15ebdc2961f02d5b3f99be944815b848b49c9f0e6f3fb689.
Publisher reports 3.5M parameters and 97.76% accuracy on its own proprietary
dataset; graphic-content class underrepresented. This is not an independent
accuracy claim. Use 224x224 RGB, CHW float32 0–255, baked normalization and
softmax. Single-thread ONNX WASM is a candidate for existing Alpine workers;
measure CPU, RSS, startup, throughput, image/video latency and accuracy.
No runtime downloads, explicit absolute path plus verified model digest.

Image review scans one canonical frame; video review samples up to eight
duration-spaced frames with bounded local-only FFmpeg. Sampling can miss
brief scenes, animated-image content and audio; it cannot assert a clean
video. Scores and resized PDQ candidate hashes are review evidence only.

What the scores do: a public picture or video with a nudity or gore score of
0.8 or more is marked sensitive, and nothing else. It is never blocked,
removed or warned about for it, since the model can be wrong; a tap shows it,
and each reader's sensitive-media setting decides. The media pipeline keeps the
scores with the file (`CanonicalAsset.visualReview`) and the sidecar says what
they mean (`fedify-sidecar/src/media/visualReviewMark.ts`): on the Pod's file
for our own users' media, whose new post then goes out sensitive, and on
`POST /internal/media/links` for other servers' files, which apps cover.
`MEDIA_VISUAL_REVIEW_MARKS_SENSITIVE=false` on the sidecar turns it off. An
author's own mark is never taken off. A file that couldn't be reviewed is shown
as it came.

How often it marks an ordinary photo by mistake: run the workflow "Local visual
review candidate" by hand, which reviews 800 everyday photos (COCO val2017,
`scripts/measureOrdinaryPhotos.ts`). What it misses isn't measured here.

The existing exact SHA-256 and trusted PDQ policy remain unchanged.
The candidate pdq-wasm package requires upstream/reference hash conformance
and supply-chain review before its hashes may enter the existing PDQ matcher.
A true vPDQ pipeline requires reference frame extraction, quality thresholds,
sequence coverage and reference matching; no claim that sampled hashes are vPDQ.
Use vPDQ for clips and TMK+PDQF for comparable whole videos as appropriate,
rather than duplicating image hash infrastructure.

Candidate CI temporarily resolves ONNX Runtime Web 1.31.1 and pdq-wasm 0.1.0
in an isolated pull-request checkout, prints lock delta and verifies the
pinned model before synthetic-image/video smoke. The production manifest
is deliberately unchanged until evidence and lockfile are reviewed. No
live enablement until exact lock, Alpine compatibility, bounded failure,
resource proof, permitted benchmark corpus and MRF admission are qualified.

Sources:
- https://huggingface.co/OwenElliott/image-safety-classifier-xs
- https://huggingface.co/OwenElliott/image-safety-classifier-xs/blob/606ad3dfd6a023215e3ab0797040437cc365977b/onnx/image-safety-classifier-xs.onnx
- https://onnxruntime.ai/docs/get-started/with-javascript/web.html
- https://github.com/meta/ThreatExchange/tree/main/pdq
- https://github.com/meta/ThreatExchange/blob/main/vpdq/README.md
- https://github.com/meta/ThreatExchange/tree/main/tmk
- https://github.com/Raudbjorn/pdq-wasm
- https://huggingface.co/elastic/multilingual-e5-small
- https://github.com/unitaryai/detoxify
