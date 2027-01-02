#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
COMPOSE_FILE="${AP_INTEROP_COMPOSE_FILE:-${SCRIPT_DIR}/../docker-compose.ap-interop.yml}"
OVERLAY="${AP_INTEROP_FRIENDICA_OVERLAY:-${SCRIPT_DIR}/../docker-compose.friendica.yml}"
USERNAME="${AP_INTEROP_FRIENDICA_USERNAME:-interop}"
: "${FRIENDICA_DB_PASSWORD:?FRIENDICA_DB_PASSWORD is required}"
: "${FRIENDICA_DB_ROOT_PASSWORD:?FRIENDICA_DB_ROOT_PASSWORD is required}"

printf '%s' "${USERNAME}" | LC_ALL=C grep -Eq '^[a-z0-9_]{1,32}$' || { echo "Invalid Friendica username" >&2; exit 2; }
for value in "${FRIENDICA_DB_PASSWORD}" "${FRIENDICA_DB_ROOT_PASSWORD}"; do
  [ "${#value}" -eq 64 ] && printf '%s' "${value}" | LC_ALL=C grep -Eq '^[0-9a-f]{64}$' || {
    echo "Friendica database credentials must be 64 lowercase hex characters" >&2
    exit 2
  }
done

compose() { docker compose -f "${COMPOSE_FILE}" -f "${OVERLAY}" "$@"; }
compose up -d friendica-db friendica-app

installed=false
attempt=1
while [ "${attempt}" -le 90 ]; do
  if compose exec -T friendica-db /bin/sh -lc \
    "MYSQL_PWD=\"\$MARIADB_PASSWORD\" mariadb --batch --skip-column-names -u friendica friendica -e \"select count(*) from user;\"" >/dev/null 2>&1; then
    installed=true
    break
  fi
  sleep 2
  attempt=$((attempt + 1))
done
[ "${installed}" = true ] || { compose logs --no-color friendica-app >&2; exit 1; }

if ! compose exec -T friendica-db /bin/sh -lc \
  "MYSQL_PWD=\"\$MARIADB_PASSWORD\" mariadb --batch --skip-column-names -u friendica friendica -e \"select 1 from user where nickname='${USERNAME}' limit 1;\"" | grep -qx 1; then
  # Supplying a newline answers only the documented optional avatar prompt.
  # Run as the web server user: `user add` renders mail templates, and Smarty
  # compiled directories created by root stop Apache (www-data) from
  # rendering any page that shares them.
  printf '\n' | compose exec -T -u www-data friendica-app php bin/console.php user add \
    "Interop Federation" "${USERNAME}" "interop@friendi.ca" en
fi

# Friendica's worker daemon runs queued deliveries only when its cron timer fires (5 minutes by
# default): the web process cannot wake a daemon that runs in another container. So activities
# from Friendica reached the Pod in batches up to 5 minutes apart, past every step's limit. Fire
# it each minute, as a busy instance's own traffic would, and restart a daemon already running.
compose exec -T -u www-data friendica-app php bin/console.php config system cron_interval 1 >/dev/null
if [ -n "$(compose ps -q friendica-worker 2>/dev/null)" ]; then compose restart friendica-worker >/dev/null; fi

# Friendica's schema install creates the reserved uid=0 system-actor row with
# nickname='' (empty string, not NULL). User::getActorName() checks
# isset($systemuser['nickname']) to decide whether the system actor already
# has a name — but isset() treats an empty string as "set", so it returns ''
# immediately instead of falling through to its own sensible fallback list
# (friendica/actor/system/internal). User::createSystemAccount() then aborts
# on that empty name, so User::getSystemAccount() never creates Friendica's
# own relay/system contact — and HTTPSignature::fetchRaw() (used for every
# signed outbound dereference of a remote actor, including while processing
# an inbound Follow) throws "Could not find owner for uid 0" and is caught
# and swallowed several layers up. The result: Receiver::processInbox()
# logs "Unable to retrieve AP contact for actor - message is discarded" and
# silently drops the activity — even though it was successfully delivered
# (HTTP 202) and the remote actor is genuinely reachable end-to-end. This
# reproduces on every inbound activity, not just Follow, since it blocks
# any actor lookup Friendica itself has to make.
#
# Root-caused and verified live for real (not guessed): patched a running
# instance to trace the exact call chain (User::getActorName ->
# createSystemAccount -> getSystemAccount -> HTTPSignature::fetchRaw),
# confirmed the empty-string nickname on uid=0 via direct query, and
# confirmed that setting it unblocks processing past the exact point that
# was failing (the signed actor fetch that previously threw now succeeds).
#
# Give the reserved system row a real nickname before any inbound activity
# needs Friendica to dereference a remote actor.
compose exec -T friendica-db /bin/sh -lc \
  "MYSQL_PWD=\"\$MARIADB_PASSWORD\" mariadb --batch --skip-column-names -u friendica friendica -e \"update user set nickname='friendica' where uid=0 and nickname='';\""

# Friendica's stream logger only writes to a log file that already exists
# and is writable; otherwise it logs nothing. Create it so the CI job can
# print receiver, signature and worker decisions when the fixture fails.
compose exec -T friendica-app sh -c \
  'touch /var/www/html/friendica.log && chown www-data:www-data /var/www/html/friendica.log'

# Friendica resolves the type of its own local profile (the object of an
# inbound Follow) by fetching it over HTTPS, and first checks that its own
# host answers on "/". That page is rendered with Smarty; if any compiled
# template directory is not writable by www-data, "/" returns 503, Friendica
# marks its own host unreachable, cannot tell that the Follow targets a
# Person, and drops the Follow without storing a contact. Make sure the
# template cache belongs to the web server user.
compose exec -T friendica-app chown -R www-data:www-data /var/www/html/view/smarty3
# The installer stores system.debugging=false in the database, which the web
# requests (where inbox handling happens) read instead of the environment.
compose exec -T -u www-data friendica-app php bin/console.php config system debugging 1
# Same for the log level: web requests otherwise log only notices.
compose exec -T -u www-data friendica-app php bin/console.php config system loglevel info || true

# A Friendica account created with `user add` is a normal personal account,
# which holds every inbound Follow as a pending request for manual approval.
# The fixture asserts an accepted follow (like the other targets, which accept
# by default), so make the account a public profile (User::PAGE_FLAGS_SOAPBOX)
# that approves followers automatically.
compose exec -T friendica-db /bin/sh -lc \
  "MYSQL_PWD=\"\$MARIADB_PASSWORD\" mariadb --batch --skip-column-names -u friendica friendica -e \"update user set \\\`page-flags\\\`=1 where nickname='${USERNAME}';\""

# Friendica 2026.05 hangs (the web worker spins until the client times out)
# when it receives an HTTP-signed request whose key is one of its own local
# actors while that actor has no row in its apcontact table yet. On an
# inbound Follow it fetches its own local profile with exactly such a signed
# request to learn the object's type, so on a fresh install the fetch times
# out and the Follow is dropped. Serving the actor's outbox makes Friendica
# store that row from local data, so prime it before any inbound activity.
# The row is not always there the moment the outbox answers (twice on Dec 12
# a fresh install had none half a second later), so ask again until
# Friendica has stored it, for up to 30 seconds.
stored=
for attempt in $(seq 1 15); do
  compose exec -T friendica-app curl -fsS -o /dev/null \
    -H 'Host: friendica.test' -H 'Accept: application/activity+json' \
    "http://127.0.0.1/outbox/${USERNAME}"
  if compose exec -T friendica-db /bin/sh -lc \
    "MYSQL_PWD=\"\$MARIADB_PASSWORD\" mariadb --batch --skip-column-names -u friendica friendica -e \"select 1 from apcontact where url='https://friendica.test/profile/${USERNAME}' and type='Person' limit 1;\"" | grep -qx 1; then
    stored=1
    echo "Friendica stored its own actor ${USERNAME} (attempt ${attempt})"
    break
  fi
  sleep 2
done
if [ -z "${stored}" ]; then
  echo "Friendica did not store its own actor ${USERNAME}; inbound Follows would be dropped" >&2
  exit 1
fi

compose up -d friendica-worker
echo "Bootstrapped Friendica federation target ${USERNAME}"
