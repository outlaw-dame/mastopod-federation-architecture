#!/bin/sh
# Starts Lemmy 0.19 with an admin made from the setup block of its config, and makes the community the lanes
# follow (https://lemmy.test/c/<username>).
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
COMPOSE_FILE="${AP_INTEROP_COMPOSE_FILE:-${SCRIPT_DIR}/../docker-compose.ap-interop.yml}"
OVERLAY="${AP_INTEROP_LEMMY_OVERLAY:-${SCRIPT_DIR}/../docker-compose.lemmy.yml}"
USERNAME="${AP_INTEROP_LEMMY_COMMUNITY:-interop}"
RUNTIME_DIR="${SCRIPT_DIR}/../runtime/lemmy"
: "${LEMMY_DB_PASSWORD:?LEMMY_DB_PASSWORD is required}"
: "${LEMMY_ADMIN_PASSWORD:?LEMMY_ADMIN_PASSWORD is required}"

printf '%s' "${USERNAME}" | LC_ALL=C grep -Eq '^[a-z0-9_]{1,20}$' || { echo "Invalid Lemmy community name" >&2; exit 2; }
for value in "${LEMMY_DB_PASSWORD}" "${LEMMY_ADMIN_PASSWORD}"; do
  printf '%s' "${value}" | LC_ALL=C grep -Eq '^[0-9a-f]{32,60}$' || { echo "Lemmy secrets must be 32 to 60 lowercase hex characters" >&2; exit 2; }
done

mkdir -p "${RUNTIME_DIR}"
umask 077
cat >"${RUNTIME_DIR}/config.hjson" <<HJSON
{
  database: { uri: "postgres://lemmy:${LEMMY_DB_PASSWORD}@lemmy-db:5432/lemmy" }
  hostname: "lemmy.test"
  bind: "0.0.0.0"
  port: 8536
  tls_enabled: true
  setup: { admin_username: "interop_admin", admin_password: "${LEMMY_ADMIN_PASSWORD}", site_name: "Lemmy Interop" }
}
HJSON
chmod 0644 "${RUNTIME_DIR}/config.hjson"

compose() { docker compose -f "${COMPOSE_FILE}" -f "${OVERLAY}" "$@"; }
api() {
  # $1 method, $2 path, $3 JSON body (optional), $4 bearer token (optional)
  compose run --rm -T --no-deps lemmy-api-client -fsS -X "$1" \
    -H 'content-type: application/json' ${4:+-H "authorization: Bearer $4"} \
    ${3:+--data "$3"} "http://lemmy-app:8536$2"
}

compose up -d lemmy-db lemmy-app
ready=false
for _ in $(seq 1 90); do
  if api GET /api/v3/site >/dev/null 2>&1; then ready=true; break; fi
  sleep 2
done
[ "${ready}" = true ] || { compose logs --no-color lemmy-app >&2; exit 1; }

login=$(api POST /api/v3/user/login "{\"username_or_email\":\"interop_admin\",\"password\":\"${LEMMY_ADMIN_PASSWORD}\"}")
jwt=$(printf '%s' "${login}" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).jwt||""))')
[ -n "${jwt}" ] || { echo "Lemmy admin login returned no token" >&2; exit 1; }

if ! api GET "/api/v3/community?name=${USERNAME}" "" "${jwt}" >/dev/null 2>&1; then
  api POST /api/v3/community "{\"name\":\"${USERNAME}\",\"title\":\"Interop\"}" "${jwt}" >/dev/null
fi
api GET "/api/v3/community?name=${USERNAME}" "" "${jwt}" | node -e '
  let s=""; process.stdin.on("data",c=>s+=c).on("end",()=>{
    const v = JSON.parse(s).community_view?.community;
    if (!v || v.actor_id !== `https://lemmy.test/c/${process.argv[1]}`) { console.error("Lemmy community missing", v?.actor_id); process.exit(1); }
  });' "${USERNAME}"
echo "Bootstrapped Lemmy community ${USERNAME}"
