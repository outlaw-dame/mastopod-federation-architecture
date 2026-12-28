#!/bin/sh
# Builds PieFed from its own source at a pinned commit, starts it with an admin made the way its init-db command
# makes one (that command reads the password from a terminal only), and makes the community the lanes follow
# (https://piefed.test/c/<name>).
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
COMPOSE_FILE="${AP_INTEROP_COMPOSE_FILE:-${SCRIPT_DIR}/../docker-compose.ap-interop.yml}"
OVERLAY="${AP_INTEROP_PIEFED_OVERLAY:-${SCRIPT_DIR}/../docker-compose.piefed.yml}"
COMMUNITY="${AP_INTEROP_PIEFED_COMMUNITY:-interop}"
RUNTIME_DIR="${SCRIPT_DIR}/../runtime/piefed"
SOURCE_REPO="${PIEFED_SOURCE_REPO:-https://codeberg.org/rimu/pyfedi.git}"
: "${PIEFED_SOURCE_COMMIT:?PIEFED_SOURCE_COMMIT is required}"
: "${PIEFED_IMAGE:?PIEFED_IMAGE is required}"
: "${PIEFED_DB_PASSWORD:?PIEFED_DB_PASSWORD is required}"
: "${PIEFED_ADMIN_PASSWORD:?PIEFED_ADMIN_PASSWORD is required}"
: "${PIEFED_SECRET_KEY:?PIEFED_SECRET_KEY is required}"

printf '%s' "${COMMUNITY}" | LC_ALL=C grep -Eq '^[a-z0-9_]{1,20}$' || { echo "Invalid PieFed community name" >&2; exit 2; }
printf '%s' "${PIEFED_SOURCE_COMMIT}" | LC_ALL=C grep -Eq '^[0-9a-f]{40}$' || { echo "PIEFED_SOURCE_COMMIT must be a full commit id" >&2; exit 2; }
for value in "${PIEFED_DB_PASSWORD}" "${PIEFED_ADMIN_PASSWORD}" "${PIEFED_SECRET_KEY}"; do
  printf '%s' "${value}" | LC_ALL=C grep -Eq '^[0-9a-f]{32,64}$' || { echo "PieFed secrets must be 32 to 64 lowercase hex characters" >&2; exit 2; }
done

mkdir -p "${RUNTIME_DIR}"
source_dir=$(mktemp -d)
git -c advice.detachedHead=false clone -q "${SOURCE_REPO}" "${source_dir}"
git -C "${source_dir}" checkout -q "${PIEFED_SOURCE_COMMIT}"
docker build -q -t "${PIEFED_IMAGE}" "${source_dir}" >/dev/null
rm -rf "${source_dir}"

umask 077
cat >"${RUNTIME_DIR}/env" <<ENV
SECRET_KEY=${PIEFED_SECRET_KEY}
SERVER_NAME=piefed.test
HTTP_PROTOCOL=https
DATABASE_URL=postgresql+psycopg2://piefed:${PIEFED_DB_PASSWORD}@piefed-db/piefed
CACHE_TYPE=RedisCache
CACHE_REDIS_URL=redis://piefed-redis:6379/0
CELERY_BROKER_URL=redis://piefed-redis:6379/1
ENABLE_ALPHA_API=true
FLASK_APP=pyfedi.py
# PieFed refuses to fetch from private addresses unless Flask runs in debug mode; the interop network is private.
FLASK_DEBUG=1
# The fixture's CA is the only one PieFed needs to trust here (httpx and requests both read these).
SSL_CERT_FILE=/certs/rootCA.crt
REQUESTS_CA_BUNDLE=/certs/rootCA.crt
ENV
chmod 0644 "${RUNTIME_DIR}/env"
umask 022

compose() { docker compose -f "${COMPOSE_FILE}" -f "${OVERLAY}" "$@"; }
flask() { compose run --rm -T --entrypoint sh piefed-app -c "$1"; }
compose up -d piefed-db piefed-redis
flask 'flask db upgrade >/dev/null 2>&1 && flask init-db --interactive no >/dev/null 2>&1 && echo initialised'
compose run --rm -T -e PIEFED_ADMIN_PASSWORD="${PIEFED_ADMIN_PASSWORD}" --entrypoint python piefed-app - <<'PY'
import os
import pyfedi
import app.cli as c
from app import db
with pyfedi.app.app_context():
    admin_role = c.Role.query.filter_by(name='Admin').one()
    url = c.current_app.config['SERVER_URL']
    private_key, public_key = c.RsaKeys.generate_keypair()
    u = c.User(user_name='interop_admin', title='interop_admin', email='admin@piefed.test', verification_token=c.random_token(16),
               instance_id=1, email_unread_sent=False, private_key=private_key, public_key=public_key, alt_user_name=c.gibberish(12))
    u.set_password(os.environ['PIEFED_ADMIN_PASSWORD'])
    u.roles.append(admin_role)
    u.verified = True
    u.last_seen = c.utcnow()
    u.ap_profile_id = f"{url}/u/interop_admin"
    u.ap_public_url = f"{url}/u/interop_admin"
    u.ap_inbox_url = f"{url}/u/interop_admin/inbox"
    db.session.add(u)
    db.session.commit()
    print('PieFed admin made at', u.ap_profile_id)
PY
compose up -d piefed-app piefed-celery

api() {
  # $1 method, $2 path, $3 JSON body (optional), $4 bearer token (optional)
  compose exec -T piefed-app curl -fsS -X "$1" -H 'host: piefed.test' -H 'content-type: application/json' \
    ${4:+-H "authorization: Bearer $4"} ${3:+--data "$3"} "http://127.0.0.1:5000$2"
}
ready=false
for _ in $(seq 1 90); do
  if api GET /api/alpha/site >/dev/null 2>&1; then ready=true; break; fi
  sleep 2
done
[ "${ready}" = true ] || { compose logs --no-color piefed-app >&2; exit 1; }

login=$(api POST /api/alpha/user/login "{\"username\":\"interop_admin\",\"password\":\"${PIEFED_ADMIN_PASSWORD}\"}")
jwt=$(printf '%s' "${login}" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).jwt||""))')
[ -n "${jwt}" ] || { echo "PieFed admin login returned no token" >&2; exit 1; }
if ! api GET "/api/alpha/community?name=${COMMUNITY}" "" "${jwt}" >/dev/null 2>&1; then
  api POST /api/alpha/community "{\"name\":\"${COMMUNITY}\",\"title\":\"Interop\"}" "${jwt}" >/dev/null
fi
api GET "/api/alpha/community?name=${COMMUNITY}" "" "${jwt}" | node -e '
  let s=""; process.stdin.on("data",c=>s+=c).on("end",()=>{
    const v = JSON.parse(s).community_view?.community;
    if (!v || v.actor_id !== `https://piefed.test/c/${process.argv[1]}`) { console.error("PieFed community missing", v?.actor_id); process.exit(1); }
  });' "${COMMUNITY}"
echo "Bootstrapped PieFed community ${COMMUNITY}"
