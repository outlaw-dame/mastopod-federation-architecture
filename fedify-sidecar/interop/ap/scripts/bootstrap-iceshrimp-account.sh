#!/bin/sh
# Starts Iceshrimp.NET with the image's own configuration.ini, set for iceshrimp.test, and makes the interop account
# with Iceshrimp's own command. The account's password is made by Iceshrimp, kept only in runtime/iceshrimp (mode 600)
# for the interaction proof's sign-in, and masked in the job log.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
COMPOSE_FILE="${AP_INTEROP_COMPOSE_FILE:-${SCRIPT_DIR}/../docker-compose.ap-interop.yml}"
OVERLAY="${AP_INTEROP_ICESHRIMP_OVERLAY:-${SCRIPT_DIR}/../docker-compose.iceshrimp.yml}"
USERNAME="${AP_INTEROP_ICESHRIMP_USERNAME:-interop}"
RUNTIME_DIR="${SCRIPT_DIR}/../runtime/iceshrimp"
IMAGE="${ICESHRIMP_IMAGE:-iceshrimp.dev/iceshrimp/iceshrimp.net:latest}"
: "${ICESHRIMP_DB_PASSWORD:?ICESHRIMP_DB_PASSWORD is required}"

printf '%s' "${USERNAME}" | LC_ALL=C grep -Eq '^[a-z0-9_]{1,20}$' || { echo "Invalid Iceshrimp username" >&2; exit 2; }
printf '%s' "${ICESHRIMP_DB_PASSWORD}" | LC_ALL=C grep -Eq '^[0-9a-f]{32,64}$' || { echo "ICESHRIMP_DB_PASSWORD must be 32 to 64 lowercase hex characters" >&2; exit 2; }

compose() { docker compose -f "${COMPOSE_FILE}" -f "${OVERLAY}" "$@"; }

mkdir -p "${RUNTIME_DIR}"
docker pull -q "${IMAGE}" >/dev/null
docker run --rm --entrypoint cat "${IMAGE}" /app/configuration.ini > "${RUNTIME_DIR}/configuration.ini.default"
ICESHRIMP_DB_PASSWORD="${ICESHRIMP_DB_PASSWORD}" python3 -I - "${RUNTIME_DIR}/configuration.ini.default" "${RUNTIME_DIR}/configuration.ini" <<'PY'
import os, re, sys
s = open(sys.argv[1]).read()
def setk(section, key, value):
    global s
    m = re.search(r'(?ms)^\[%s\]\n(.*?)(?=^\[|\Z)' % re.escape(section), s)
    if not m:
        raise SystemExit('configuration.ini has no [%s] section' % section)
    body = m.group(1)
    pattern = r'(?m)^;?\s*%s\s*=.*$' % re.escape(key)
    body = re.sub(pattern, '%s = %s' % (key, value), body, count=1) if re.search(pattern, body) else '%s = %s\n' % (key, value) + body
    s = s[:m.start(1)] + body + s[m.end(1):]
setk('Instance', 'WebDomain', 'iceshrimp.test')
setk('Instance', 'AccountDomain', 'iceshrimp.test')
setk('Instance', 'ListenHost', '0.0.0.0')
setk('Database', 'Host', 'iceshrimp-db')
setk('Database', 'Username', 'iceshrimp')
setk('Database', 'Password', os.environ['ICESHRIMP_DB_PASSWORD'])
setk('Database', 'Database', 'iceshrimp')
# The interop network is private: let Iceshrimp reach the other servers on it.
setk('Security', 'AllowLocalIPv4', 'true')
# Media goes to a directory that exists in the image; the test keeps none of it.
setk('Storage:Local', 'Path', '/tmp')
open(sys.argv[2], 'w').write(s)
PY
chmod 0644 "${RUNTIME_DIR}/configuration.ini"

# Its tools don't wait for the database, so wait for it here.
compose up -d --wait iceshrimp-db
cli() { compose run --rm -T --no-deps --entrypoint ./Iceshrimp.Backend iceshrimp-app "$@"; }
cli --environment Production --migrate >/dev/null

umask 077
output=$(cli --create-user "${USERNAME}" --environment Production 2>&1) || { printf '%s\n' "${output}" | grep -v -i password >&2; exit 1; }
password=$(printf '%s\n' "${output}" | sed -n 's/.*Password: *//p' | tr -d '[:space:]')
[ -n "${password}" ] || { echo "Iceshrimp made no password for ${USERNAME}" >&2; exit 1; }
[ -n "${GITHUB_ACTIONS:-}" ] && echo "::add-mask::${password}"
printf '%s' "${password}" > "${RUNTIME_DIR}/interop-password"
umask 022

# Like Misskey, Iceshrimp names its actors by user id: https://iceshrimp.test/users/<id>.
user_id=$(compose exec -T iceshrimp-db psql -U iceshrimp -d iceshrimp -tAc "select id from \"user\" where username='${USERNAME}' and host is null;" | tr -d '[:space:]')
printf '%s' "${user_id}" | LC_ALL=C grep -Eq '^[a-z0-9]{8,32}$' || { echo "Iceshrimp has no local user ${USERNAME}" >&2; exit 1; }
printf 'TARGET_ACTOR_URI=https://iceshrimp.test/users/%s\n' "${user_id}" > "${SCRIPT_DIR}/../runtime/iceshrimp-actor.env"

compose up -d iceshrimp-app
echo "Bootstrapped Iceshrimp.NET account ${USERNAME} (https://iceshrimp.test/users/${user_id})"
