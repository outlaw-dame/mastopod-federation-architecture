#!/bin/sh
# Starts the pinned Inkwell fixture and creates the interop account.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
AP_DIR=$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)
COMPOSE_FILE="${AP_INTEROP_COMPOSE_FILE:-${AP_DIR}/docker-compose.ap-interop.yml}"
INKWELL_OVERLAY="${AP_INTEROP_INKWELL_OVERLAY:-${AP_DIR}/docker-compose.inkwell.yml}"
USERNAME="${AP_INTEROP_INKWELL_USERNAME:-interop}"
ROOT_CA="${AP_DIR}/runtime/certs/rootCA.crt"
CA_BUNDLE="${AP_DIR}/runtime/inkwell-ca-bundle.crt"

compose() {
  docker compose -f "${COMPOSE_FILE}" -f "${INKWELL_OVERLAY}" "$@"
}

case "${USERNAME}" in
  ''|*[!A-Za-z0-9_]*) echo "Inkwell usernames are letters, digits and _" >&2; exit 2 ;;
esac
[ -f "${ROOT_CA}" ] || { echo "Missing harness CA ${ROOT_CA}; run generate-certs.sh first" >&2; exit 1; }

# Inkwell's :httpc client trusts the OS bundle (:public_key.cacerts_get()).
# Start from the image's own bundle and add only the ephemeral harness CA.
api_image=$(compose config --images inkwell-api | head -n 1)
docker run --rm --entrypoint cat "${api_image}" /etc/ssl/certs/ca-certificates.crt > "${CA_BUNDLE}.tmp"
cat "${ROOT_CA}" >> "${CA_BUNDLE}.tmp"
mv "${CA_BUNDLE}.tmp" "${CA_BUNDLE}"
chmod 0644 "${CA_BUNDLE}"

# The API runs its migrations on start (rel/docker-entrypoint.sh).
compose up -d inkwell-db inkwell-api inkwell-web

ready=false
for attempt in $(seq 1 120); do
  if compose exec -T inkwell-api bin/inkwell rpc 'IO.puts("AP_INTEROP_RPC_READY")' 2>/dev/null | grep -q '^AP_INTEROP_RPC_READY$' \
    && compose exec -T inkwell-api curl -fsS -o /dev/null http://127.0.0.1:4000/health 2>/dev/null; then
    ready=true
    break
  fi
  sleep 2
done
if [ "${ready}" != true ]; then
  compose logs --no-color inkwell-api inkwell-web >&2 || true
  exit 1
fi

# `rpc` runs inside the already running node, which can't see variables
# passed to `exec`, so the (validated) username goes in the code itself.
compose exec -T inkwell-api bin/inkwell rpc '
username = "'"${USERNAME}"'"
case Inkwell.Accounts.get_user_by_username(username) do
  nil ->
    case Inkwell.Accounts.create_user(%{username: username, email: username <> "@inkwell.test", display_name: "Interop"}) do
      {:ok, _} -> IO.puts("AP_INTEROP_USER_CREATED")
      other -> raise inspect(other)
    end
  _ -> IO.puts("AP_INTEROP_USER_EXISTS")
end
' | grep -Eq '^AP_INTEROP_USER_(CREATED|EXISTS)$'

echo "Inkwell account '${USERNAME}' is ready."
