#!/bin/sh
# The server reads its key from LLAMA_API_KEY. Without one anything on the network could use it, so it doesn't start.
set -eu
key=${LLAMA_API_KEY:-}
if [ "${#key}" -lt 16 ]; then
  echo 'LLAMA_API_KEY must hold at least 16 characters' >&2
  exit 1
fi
# One description at a time, of up to four small pictures. Threads are named because the server would otherwise start one
# for each processor of the machine, however few the container may use. "dio" reads the model past the system's file
# cache, which would keep 2 GB of it while the server sleeps, and be paid for.
exec /app/llama-server --model /models/model.gguf --mmproj /models/mmproj.gguf --alias alt-text --jinja \
  --host "${HOST:-::}" --port "${PORT:-8080}" \
  --threads "${THREADS:-4}" --threads-batch "${THREADS:-4}" \
  --ctx-size 4096 --parallel 1 --cache-ram 0 \
  --sleep-idle-seconds "${SLEEP_AFTER_SECONDS:-600}" \
  --load-mode dio --offline --no-ui --no-slots
