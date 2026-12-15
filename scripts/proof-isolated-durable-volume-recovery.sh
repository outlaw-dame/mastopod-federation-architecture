#!/usr/bin/env bash
set -euo pipefail
[[ "${CI:-}" == true && "${PAPEL_ISOLATED_RECOVERY:-}" == confirmed ]] || { echo 'Disposable CI only' >&2; exit 1; }
engine="${1:-}"
[[ "$engine" == valkey || "$engine" == redpanda ]]
root=measurements/isolated-recovery
mkdir -p "$root"
src="papel-recovery-$engine-source-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
dst="papel-recovery-$engine-target-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
cleanup() {
  for n in "$src" "$dst"; do
    docker logs "$n" > "$root/$n.log" 2>&1 || true
    docker rm -f "$n" >/dev/null 2>&1 || true
    docker volume rm "$n" >/dev/null 2>&1 || true
  done
}
for n in "$src" "$dst"; do
  if docker volume inspect "$n" >/dev/null 2>&1 || docker inspect "$n" >/dev/null 2>&1; then
    echo "Unexpected existing fixture $n" >&2
    exit 1
  fi
done
trap cleanup EXIT
docker volume create "$src"
docker volume create "$dst"
copy_volume() {
  # Source is stopped and mounted read-only. Destination is independent.
  docker run --rm --network none --user 0:0 --entrypoint /bin/sh \
    -v "$src:/source:ro" -v "$dst:/restore" "$image" \
    -ec 'test -z "$(ls -A /restore)"; cp -a /source/. /restore/; sync'
}
if [[ "$engine" == valkey ]]; then
  image=valkey/valkey:9.1.4-alpine
  docker pull "$image"
  docker image inspect --format '{{json .RepoDigests}}' "$image" > "$root/image.json"
  start() { docker run -d --network none --name "$1" -v "$1:/data" "$image" valkey-server --appendonly yes --appendfsync always --save ""; }
  cli() { docker exec "$1" valkey-cli --raw "${@:2}"; }
  ready() { for i in $(seq 1 30); do if [[ "$(cli "$1" ping 2>/dev/null || true)" == PONG ]]; then return 0; fi; sleep 1; done; return 1; }
  start "$src"; ready "$src"
  [[ "$(cli "$src" XADD proof:work 1-0 body first)" == 1-0 ]]
  [[ "$(cli "$src" XADD proof:work 2-0 body second)" == 2-0 ]]
  [[ "$(cli "$src" XGROUP CREATE proof:work proof 0)" == OK ]]
  cli "$src" XREADGROUP GROUP proof worker-a COUNT 1 STREAMS proof:work '>' > "$root/delivery.txt"
  grep -qx first "$root/delivery.txt"
  [[ "$(cli "$src" ZADD proof:delayed 1000 task)" == 1 ]]
  [[ "$(cli "$src" HSET proof:payload task payload)" == 1 ]]
  [[ "$(cli "$src" -n 2 SET proof:session fixture EX 3600)" == OK ]]
  cli "$src" XPENDING proof:work proof > "$root/pending-before.txt"
  docker stop -t 30 "$src"
  [[ "$(docker inspect -f '{{.State.ExitCode}}' "$src")" == 0 ]]
  copy_volume
  start "$dst"; ready "$dst"
  cli "$dst" XPENDING proof:work proof > "$root/pending-after.txt"
  cmp "$root/pending-before.txt" "$root/pending-after.txt"
  [[ "$(cli "$dst" XLEN proof:work)" == 2 ]]
  [[ "$(cli "$dst" ZSCORE proof:delayed task)" == 1000 ]]
  [[ "$(cli "$dst" HGET proof:payload task)" == payload ]]
  [[ "$(cli "$dst" -n 2 GET proof:session)" == fixture ]]
  ttl="$(cli "$dst" -n 2 TTL proof:session)"
  [[ "$ttl" -gt 0 && "$ttl" -le 3600 ]]
  cli "$dst" XAUTOCLAIM proof:work proof worker-b 0 0-0 COUNT 1 > "$root/reclaimed.txt"
  grep -qx first "$root/reclaimed.txt"
  [[ "$(cli "$dst" XACK proof:work proof 1-0)" == 1 ]]
  cli "$dst" XREADGROUP GROUP proof worker-b COUNT 1 STREAMS proof:work '>' > "$root/unread.txt"
  grep -qx second "$root/unread.txt"
  [[ "$(cli "$dst" XACK proof:work proof 2-0)" == 1 ]]
  [[ "$(cli "$dst" XPENDING proof:work proof | head -n 1)" == 0 ]]
  printf '%s\n' '{"engine":"valkey","independentVolume":true,"aofRestored":true,"pendingReclaimed":true,"unreadDelivered":true,"delayedStatePreserved":true,"sessionTtlPreserved":true}' | tee "$root/result.json"
else
  image=docker.redpanda.com/redpandadata/redpanda:v26.3.2@sha256:ba4172f2ca0b196344b96a41e0ce557ddd3fab46523b0724df313ab87886ecdd
  docker pull "$image"
  docker image inspect --format '{{json .RepoDigests}}' "$image" > "$root/image.json"
  start() {
    docker run -d --network none --cpus 1 --memory 3g --name "$1" \
      -v "$1:/var/lib/redpanda/data" --entrypoint /bin/sh "$image" \
      -ec 'rpk redpanda mode production; exec rpk redpanda start "$@"' sh \
      --smp 1 --memory 2G --reserve-memory 0M --overprovisioned --node-id 0 --check=false \
      --kafka-addr 127.0.0.1:9092 --advertise-kafka-addr 127.0.0.1:9092 \
      --rpc-addr 127.0.0.1:33145 --advertise-rpc-addr 127.0.0.1:33145
  }
  ready() { for i in $(seq 1 45); do if timeout 5 docker exec "$1" rpk cluster health --exit-when-healthy >/dev/null 2>&1; then return 0; fi; sleep 2; done; return 1; }
  start "$src"; ready "$src"
  docker exec "$src" rpk cluster config set write_caching_default disabled
  docker exec "$src" rpk cluster config set auto_create_topics_enabled false
  docker exec "$src" rpk topic create recovery-proof --partitions 1 --replicas 1
  seq 1 100 > "$root/expected.txt"
  timeout 90 docker exec -i "$src" rpk topic produce recovery-proof --acks -1 < "$root/expected.txt" > "$root/produced.txt"
  timeout 90 docker exec "$src" rpk topic consume recovery-proof -o start -n 100 -f '%v\n' > "$root/before.txt"
  cmp "$root/expected.txt" "$root/before.txt"
  docker stop -t 60 "$src"
  [[ "$(docker inspect -f '{{.State.ExitCode}}' "$src")" == 0 ]]
  copy_volume
  start "$dst"; ready "$dst"
  docker exec "$dst" rpk cluster config get write_caching_default | grep -Eq '^"?disabled"?[[:space:]]*$'
  timeout 90 docker exec "$dst" rpk topic consume recovery-proof -o start -n 100 -f '%v\n' > "$root/after.txt"
  cmp "$root/expected.txt" "$root/after.txt"
  printf '%s\n' '101' | timeout 90 docker exec -i "$dst" rpk topic produce recovery-proof --acks -1 >> "$root/produced.txt"
  timeout 90 docker exec "$dst" rpk topic consume recovery-proof -o start -n 101 -f '%v\n' > "$root/extended.txt"
  seq 1 101 > "$root/expected-extended.txt"
  cmp "$root/expected-extended.txt" "$root/extended.txt"
  printf '%s\n' '{"engine":"redpanda","independentVolume":true,"recordsRestored":100,"writeCachingDisabled":true,"appendAfterRestore":true}' | tee "$root/result.json"
fi
