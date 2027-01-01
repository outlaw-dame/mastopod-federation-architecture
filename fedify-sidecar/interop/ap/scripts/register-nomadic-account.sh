#!/bin/sh
# Makes a nomadic account (FEP-ef61) and registers it at Mitra. Minimitra runs here, on the person's side: it makes the
# did:key, keeps its secret and signs every activity; Mitra stores and passes them on. The account follows back nobody
# and approves its followers by hand (count-nomadic-followers.mjs does that).
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
COMPOSE_FILE="${AP_INTEROP_COMPOSE_FILE:-${SCRIPT_DIR}/../docker-compose.ap-interop.yml}"
OVERLAY="${AP_INTEROP_MITRA_OVERLAY:-${SCRIPT_DIR}/../docker-compose.mitra.yml}"
USERNAME="${AP_INTEROP_MITRA_USERNAME:-interop}"
RUNTIME_DIR="${SCRIPT_DIR}/../runtime/minimitra"
CA="$(cd "${SCRIPT_DIR}/../runtime/certs" && pwd)/rootCA.crt"
URL=https://codeberg.org/silverpill/-/packages/generic/minimitra/v0.7.0/files/20448815
SHA256=536f45e51a004c3feb2d58dc41e5cc32049434650b9a5ef4017625040f02e48a

printf '%s' "${USERNAME}" | LC_ALL=C grep -Eq '^[a-z0-9_]{1,20}$' || { echo "Invalid username" >&2; exit 2; }
# This script changes folder, and the workflow gives paths from the repository's.
COMPOSE_FILE=$(realpath "${COMPOSE_FILE}")
OVERLAY=$(realpath "${OVERLAY}")
compose() { docker compose -f "${COMPOSE_FILE}" -f "${OVERLAY}" "$@"; }

rm -rf "${RUNTIME_DIR}"
mkdir -p "${RUNTIME_DIR}/files/web"
cd "${RUNTIME_DIR}"
curl -fsSL --retry 4 --retry-delay 5 -o minimitra "${URL}"
printf '%s  minimitra\n' "${SHA256}" | sha256sum -c - >/dev/null
chmod u+x minimitra
export SSL_CERT_FILE="${CA}"

./minimitra config > config.default.toml
sed -E -e 's#^gateway_url =.*#gateway_url = "https://mitra.test"#' \
  -e 's#^\[federation\]#[federation]\nssrf_protection_enabled = false#' config.default.toml > config.toml

umask 077
password=$(openssl rand -hex 16)
[ -n "${GITHUB_ACTIONS:-}" ] && echo "::add-mask::${password}"
printf '%s' "${password}" > password
# Its log goes to the same place as its answer, so only the last line counts.
answer=$(compose exec -T mitra-app mitra generate-invite-code 2>&1) || { echo "${answer}" >&2; exit 1; }
invite=$(printf '%s\n' "${answer}" | grep -v DEBUG | tail -n 1 | grep -Eo '[A-Za-z0-9_-]{8,}$' || true)
[ -n "${invite}" ] || { echo "Mitra made no invite code:" >&2; printf '%s\n' "${answer}" | grep -v DEBUG | tail -n 15 >&2; exit 1; }
# Its own small database can refuse the first connection while it is being set up.
for attempt in 1 2 3; do
  ./minimitra account create "${USERNAME}" "${password}" admin && break
  [ "${attempt}" -lt 3 ] || { grep -v '^#' config.default.toml | sed -E 's/(key|password|secret|token)(.*)=.*/\1\2= .../' >&2; node --version >&2; exit 1; }
  sleep 3
done
./minimitra gateway register "${USERNAME}" --invite-code "${invite}"
nohup ./minimitra server > server.log 2>&1 &
echo "$!" > server.pid

actor=$(curl --cacert "${CA}" -fsS "https://mitra.test/.well-known/webfinger?resource=acct:${USERNAME}@mitra.test" \
  | node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(j.links.find(l=>l.rel==="self"&&/activity\+json|ld\+json/.test(l.type)).href)')
case "${actor}" in
  https://mitra.test/.well-known/apgateway/did:key:*) ;;
  *) echo "Not a nomadic account: ${actor}" >&2; exit 1 ;;
esac
printf 'TARGET_ACTOR_URI=%s\n' "${actor}" > "${SCRIPT_DIR}/../runtime/mitra-actor.env"
echo "Registered the nomadic account ${USERNAME}: ${actor}"
curl --cacert "${CA}" -fsS -H 'Accept: application/activity+json' "${actor}" || true
