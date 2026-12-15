#!/bin/sh
# Starts the pinned WAFRN fixture. WAFRN creates its admin account from
# ADMIN_USER during its migrations; that account (<username>) is the one Pods
# follow, at https://wafrn.test/fediverse/blog/<username>.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
AP_DIR=$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)
COMPOSE_FILE="${AP_INTEROP_COMPOSE_FILE:-${AP_DIR}/docker-compose.ap-interop.yml}"
WAFRN_OVERLAY="${AP_INTEROP_WAFRN_OVERLAY:-${AP_DIR}/docker-compose.wafrn.yml}"
USERNAME="${AP_INTEROP_WAFRN_USERNAME:-interop}"
ROOT_CA="${AP_DIR}/runtime/certs/rootCA.crt"
ENV_FILE="${AP_DIR}/runtime/wafrn.env"
FRONTEND_DIR="${AP_DIR}/runtime/wafrn-frontend"
IMAGE="${WAFRN_IMAGE:-codeberg.org/wafrn/wafrn-backend:sha-6912f55@sha256:a298da38c887aabf7a375d57ac87ad8365827a888864b7b7989329081332aa10}"

compose() {
  docker compose -f "${COMPOSE_FILE}" -f "${WAFRN_OVERLAY}" "$@"
}

case "${USERNAME}" in
  ''|*[!a-z0-9_]*) echo "WAFRN usernames here are lower-case letters, digits and _" >&2; exit 2 ;;
esac
[ -f "${ROOT_CA}" ] || { echo "Missing harness CA ${ROOT_CA}; run generate-certs.sh first" >&2; exit 1; }
: "${WAFRN_DB_PASSWORD:?WAFRN_DB_PASSWORD is required}"
: "${WAFRN_ADMIN_PASSWORD:?WAFRN_ADMIN_PASSWORD is required}"
: "${WAFRN_JWT_SECRET:?WAFRN_JWT_SECRET is required}"

if ! docker pull "${IMAGE}"; then
  # Show which tags the registry has, so the pin can be corrected.
  token=$(curl -fsS "https://codeberg.org/v2/token?scope=repository:wafrn/wafrn-backend:pull&service=container_registry" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).token||""))' || true)
  curl -fsS -H "Authorization: Bearer ${token}" "https://codeberg.org/v2/wafrn/wafrn-backend/tags/list?n=200" >&2 || true
  exit 1
fi
# Record exactly which image ran.
docker image inspect --format '{{index .RepoDigests 0}}' "${IMAGE}"

# The image's environment.ts reads process.env. Point every Redis host
# variable it reads (one or more, depending on the release) at wafrn-redis.
redis_vars=$(docker run --rm --entrypoint sh "${IMAGE}" -c "grep -oE 'process\\.env\\.REDIS[A-Z_]*HOST' environment.ts | sed 's/process\\.env\\.//' | sort -u")
[ -n "${redis_vars}" ] || { echo "No Redis host variable found in the WAFRN image's environment.ts" >&2; exit 1; }

# WAFRN won't start without Web Push (VAPID) settings: a fresh P-256 key pair.
vapid=$(node -e 'const j=require("crypto").generateKeyPairSync("ec",{namedCurve:"prime256v1"}).privateKey.export({format:"jwk"});console.log(Buffer.concat([Buffer.from([4]),Buffer.from(j.x,"base64url"),Buffer.from(j.y,"base64url")]).toString("base64url")+" "+j.d)')
vapid_public=${vapid% *}
vapid_private=${vapid#* }

umask 077
{
  echo "WEBPUSH_EMAIL=mailto:${USERNAME}@wafrn.test"
  echo "WEBPUSH_PUBLIC=${vapid_public}"
  echo "WEBPUSH_PRIVATE=${vapid_private}"
  echo "DOMAIN_NAME=wafrn.test"
  echo "FRONTEND_FQDN_URL=https://wafrn.test"
  echo "FRONTEND_MEDIA_URL=https://wafrn.test/api/uploads"
  echo "FRONTEND_CACHE_URL=https://wafrn.test/api/cache?media="
  echo "ADMIN_USER=${USERNAME}"
  echo "ADMIN_EMAIL=${USERNAME}@wafrn.test"
  echo "ADMIN_PASSWORD=${WAFRN_ADMIN_PASSWORD}"
  echo "JWT_SECRET=${WAFRN_JWT_SECRET}"
  echo "POSTGRES_HOST=wafrn-db"
  echo "POSTGRES_PORT=5432"
  echo "POSTGRES_USER=wafrn"
  echo "POSTGRES_PASSWORD=${WAFRN_DB_PASSWORD}"
  echo "POSTGRES_DBNAME=wafrn"
  for name in ${redis_vars}; do echo "${name}=wafrn-redis"; done
  echo "USE_WORKERS=true"
  echo "LOG_DESTINATION=1"
  echo "LOG_LEVEL=debug"
  echo "ENABLE_BSKY=false"
  echo "ENABLE_BLUESKY_FALLBACK_DASHBOARD=false"
  echo "ENABLE_BLUESKY_FALLBACK_NOTIFICATIONS=false"
  echo "DISABLE_AUTOMATIC_BLOCKLIST_SYNC=true"
  echo "DISABLE_REQUIRE_SEND_EMAIL=true"
  echo "REVIEW_REGISTRATIONS=false"
  echo "AUTOFOLLOW_MAIN_ADMIN=false"
} > "${ENV_FILE}"
chmod 0644 "${ENV_FILE}"
umask 022

# The backend serves the frontend shell for some routes; federation never needs it.
mkdir -p "${FRONTEND_DIR}"
printf '<!doctype html><title>WAFRN interop</title>\n' > "${FRONTEND_DIR}/index.html"

compose up -d --wait --wait-timeout 150 wafrn-db wafrn-redis
compose run --rm --no-deps wafrn-backend npm exec tsx migrate.ts init-container
compose up -d wafrn-backend

ready=false
for attempt in $(seq 1 120); do
  status=$(docker inspect --format '{{.State.Health.Status}}' "$(compose ps -q wafrn-backend)" 2>/dev/null || true)
  if [ "${status}" = healthy ]; then ready=true; break; fi
  sleep 2
done
if [ "${ready}" != true ]; then
  compose logs --no-color wafrn-backend >&2 || true
  exit 1
fi

admin=$(compose exec -T wafrn-db psql -U wafrn -d wafrn -tAc "select count(*) from users where url='${USERNAME}' and activated and not banned;")
[ "${admin}" = 1 ] || { echo "WAFRN admin account '${USERNAME}' was not created" >&2; exit 1; }
echo "WAFRN account '${USERNAME}' is ready."
