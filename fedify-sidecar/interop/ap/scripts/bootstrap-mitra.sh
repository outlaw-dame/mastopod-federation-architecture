#!/bin/sh
# Starts Mitra as the gateway for a nomadic account (FEP-ef61), with the image's own config.yaml set for mitra.test.
# The account is registered later, over TLS (register-nomadic-account.sh).
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
COMPOSE_FILE="${AP_INTEROP_COMPOSE_FILE:-${SCRIPT_DIR}/../docker-compose.ap-interop.yml}"
OVERLAY="${AP_INTEROP_MITRA_OVERLAY:-${SCRIPT_DIR}/../docker-compose.mitra.yml}"
RUNTIME_DIR="${SCRIPT_DIR}/../runtime/mitra"
IMAGE=codeberg.org/silverpill/mitra:6.2.0

compose() { docker compose -f "${COMPOSE_FILE}" -f "${OVERLAY}" "$@"; }

mkdir -p "${RUNTIME_DIR}"
docker pull -q "${IMAGE}" >/dev/null
docker run --rm --entrypoint cat "${IMAGE}" /etc/mitra/config.yaml > "${RUNTIME_DIR}/config.default.yaml"
sed -E \
  -e "s#^database_url:.*#database_url: postgres://mitra@mitra-db:5432/mitra#" \
  -e "s#^http_host:.*#http_host: '0.0.0.0'#" \
  -e "s#^instance_url:.*#instance_url: https://mitra.test#" \
  "${RUNTIME_DIR}/config.default.yaml" > "${RUNTIME_DIR}/config.yaml"
# The interop network is private: Mitra may reach the other servers on it. Gateways are off as Mitra ships.
cat >> "${RUNTIME_DIR}/config.yaml" <<'YAML'

log_level: debug
federation:
  enabled: true
  ssrf_protection_enabled: false
  fep_ef61_gateway_enabled: true
YAML

compose up -d mitra-app
for attempt in $(seq 1 60); do
  if compose exec -T mitra-app wget -q -O /dev/null http://127.0.0.1:8383/api/v1/instance 2>/dev/null; then
    echo "Mitra answers"
    exit 0
  fi
  sleep 2
done
compose logs --no-color mitra-app | tail -n 60 >&2
exit 1
