#!/bin/sh
# Adds an account on another server to those Mastodon's interop user has, as Settings > Account aliases does.
# Usage: name-mastodon-account.sh @name@server
set -eu

HANDLE="${1:?handle}"
printf '%s\n' "${HANDLE}" | LC_ALL=C grep -Eq '^@[A-Za-z0-9_.-]{1,64}@[a-z0-9.-]{1,253}$' || { echo "unsupported handle" >&2; exit 1; }

cd "${GITHUB_WORKSPACE:?GITHUB_WORKSPACE}"
docker compose -f "${COMPOSE_FILE:?COMPOSE_FILE}" exec -T \
  -e AP_USERNAME="${TARGET_USERNAME:-interop}" -e AP_HANDLE="${HANDLE}" mastodon-web-app bin/rails runner '
    Account.find_local(ENV.fetch("AP_USERNAME")).aliases.create!(acct: ENV.fetch("AP_HANDLE").delete_prefix("@"))
  '
