#!/bin/bash
# Fetches the pinned models and builds the page into ./site. Run in an empty work folder: prepare.sh repository
set -euo pipefail
S="$1/fedify-sidecar"; HF=https://huggingface.co
npm init -y >/dev/null; npm install --silent --ignore-scripts @huggingface/transformers@4.3.2 @litert-lm/core@0.21.0 playwright@1.66.1 esbuild@0.28.2; node node_modules/esbuild/install.js
mkdir -p site/models/onnx/onnx site/models/onnx-wasm/onnx site/ort site/litert
get() { curl -sSfL --retry 4 -o "$2" "$HF/$1"; }
R=$(node -p "require('$S/topic-model/model.json').revision")
for f in config.json tokenizer.json tokenizer_config.json onnx/model_q4.onnx onnx/model_q4.onnx_data; do get "onnx-community/embeddinggemma-2-ONNX/resolve/$R/$f" "site/models/onnx/$f"; get "sjenit/embeddinggemma-2-ONNX-wasm/resolve/main/$f" "site/models/onnx-wasm/$f"; done
get litert-community/embeddinggemma-2-text-270m-litert-lm/resolve/main/embeddinggemma-2-text-270m.litertlm site/models/text.litertlm
cp node_modules/@litert-lm/core/wasm/* site/litert/
O=$(dirname "$(node -p "require.resolve('onnxruntime-web', {paths: [require.resolve('@huggingface/transformers')]})")"); cp "$O"/ort-wasm-simd-threaded.asyncify.{mjs,wasm} site/ort/
cp "$S/topic-model/harm-classifier.json" site/harm.json
cp "$S/scripts/on-device/page.js" page.js; npx esbuild page.js --bundle --splitting --format=esm --minify --outdir=site/js --log-level=error --external:node:* --external:module
echo '<!doctype html><meta name="viewport" content="width=device-width"><title>t</title><body>starting</body><script type="module" src="/js/page.js"></script>' > site/index.html
echo "to download, MB (packed for the net where that helps):"; mb() { awk "BEGIN{printf \"%.1f\", $1/1e6}"; }
for f in site/models/text.litertlm site/models/onnx/onnx/model_q4.onnx_data; do echo "  $f $(mb "$(wc -c < $f)")"; done
for f in site/models/onnx/tokenizer.json site/ort/*.wasm site/litert/*.wasm; do echo "  $f $(mb "$(wc -c < "$f")") -> $(mb "$(gzip -9c "$f" | wc -c)")"; done
