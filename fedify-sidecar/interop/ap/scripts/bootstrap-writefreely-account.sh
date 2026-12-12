#!/bin/sh
# Starts the pinned WriteFreely fixture (SQLite) and creates the interop user,
# whose blog <username> is the account Pods follow.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
AP_DIR=$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)
COMPOSE_FILE="${AP_INTEROP_COMPOSE_FILE:-${AP_DIR}/docker-compose.ap-interop.yml}"
WRITEFREELY_OVERLAY="${AP_INTEROP_WRITEFREELY_OVERLAY:-${AP_DIR}/docker-compose.writefreely.yml}"
USERNAME="${AP_INTEROP_WRITEFREELY_USERNAME:-interop}"
ROOT_CA="${AP_DIR}/runtime/certs/rootCA.crt"
DATA_DIR="${AP_DIR}/runtime/writefreely"

compose() {
  docker compose -f "${COMPOSE_FILE}" -f "${WRITEFREELY_OVERLAY}" "$@"
}

case "${USERNAME}" in
  ''|*[!a-z0-9]*) echo "WriteFreely usernames here are lower-case letters and digits" >&2; exit 2 ;;
esac
[ -f "${ROOT_CA}" ] || { echo "Missing harness CA ${ROOT_CA}; run generate-certs.sh first" >&2; exit 1; }
: "${WRITEFREELY_USER_PASSWORD:?WRITEFREELY_USER_PASSWORD is required}"

rm -rf "${DATA_DIR}"
mkdir -p "${DATA_DIR}"
# The image runs as daemon; the folder is a throwaway CI runtime directory.
chmod 0777 "${DATA_DIR}"
cat > "${DATA_DIR}/config.ini" <<'INI'
[server]
bind = 0.0.0.0
port = 8080
keys_parent_dir = /data

[database]
type = sqlite3
filename = /data/writefreely.db

[app]
site_name = WriteFreely Interop
host = https://writefreely.test
single_user = false
open_registration = false
min_username_len = 3
max_blogs = 1
federation = true
public_stats = false
private = false
local_timeline = false
update_checks = false
INI
chmod 0644 "${DATA_DIR}/config.ini"

compose run --rm --no-deps writefreely-app -c /data/config.ini --gen-keys
compose run --rm --no-deps writefreely-app -c /data/config.ini --init-db
compose run --rm --no-deps writefreely-app -c /data/config.ini --create-admin "${USERNAME}:${WRITEFREELY_USER_PASSWORD}"
compose up -d writefreely-app

ready=false
for attempt in $(seq 1 90); do
  status=$(docker inspect --format '{{.State.Health.Status}}' "$(compose ps -q writefreely-app)" 2>/dev/null || true)
  if [ "${status}" = healthy ]; then ready=true; break; fi
  sleep 2
done
if [ "${ready}" != true ]; then
  compose logs --no-color writefreely-app >&2 || true
  exit 1
fi

echo "WriteFreely blog '${USERNAME}' is ready."
