#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
COMPOSE_FILE="${AP_INTEROP_COMPOSE_FILE:-${SCRIPT_DIR}/../docker-compose.ap-interop.yml}"
BONFIRE_OVERLAY="${AP_INTEROP_BONFIRE_OVERLAY:-${SCRIPT_DIR}/../docker-compose.bonfire.yml}"
USERNAME="${AP_INTEROP_BONFIRE_USERNAME:-interop}"

compose() {
  docker compose -f "${COMPOSE_FILE}" -f "${BONFIRE_OVERLAY}" "$@"
}

# Bonfire 1.1.2's deployment guide (docs/DEPLOY.md at v1.1.2) runs the
# migrations on the app's first start (EctoSparkles.AutoMigrator), with
# DB_MIGRATE_INDEXES_CONCURRENTLY=false as its public.env template sets
# (see docker-compose.bonfire.yml).
compose up -d bonfire-db
compose up -d bonfire-app

ready=false
for attempt in $(seq 1 300); do
  # The release VM accepts RPCs while EctoSparkles.AutoMigrator is still
  # running. The identity tables appear early, but the boundary circles that
  # sign-up links every new user to come from later migrations, so a sign-up
  # in between fails on bonfire_data_access_control_encircle_circle_id_fkey
  # and leaves a half-made account. The web endpoint is started after the
  # migrator in Bonfire's supervision tree, so wait for it too.
  if compose exec -T bonfire-app bin/bonfire rpc \
    'case {is_pid(Process.whereis(Bonfire.Web.Endpoint)), Bonfire.Common.Repo.query("select to_regclass($1) is not null and to_regclass($2) is not null", ["bonfire_data_identity_account", "bonfire_data_identity_character"])} do {true, {:ok, %{rows: [[true]]}}} -> IO.puts("AP_INTEROP_SCHEMA_READY"); _ -> :ok end' \
    2>/dev/null | grep -q '^AP_INTEROP_SCHEMA_READY$'; then
    ready=true
    break
  fi
  sleep 2
done
if [ "${ready}" != true ]; then
  compose logs --no-color bonfire-app >&2 || true
  exit 1
fi

# Bonfire configures its outbound Erlang TLS client with certifi's
# bundled CA file. Add only the ephemeral harness CA to that container-local
# bundle so actor/key dereferencing uses normal certificate verification.
certifi_path=$(compose exec -T bonfire-app bin/bonfire rpc ':certifi.cacertfile() |> IO.puts()' \
  | awk '/^\//{value=$0} END{print value}')
case "${certifi_path}" in
  /opt/app/*|/opt/bonfire/*) ;;
  *) echo "Unexpected Bonfire certifi CA path: ${certifi_path}" >&2; exit 1 ;;
esac
compose exec -T -u 0 bonfire-app /bin/sh -c \
  'cat /interop/runtime/certs/rootCA.crt >> "$1"' sh "${certifi_path}"

# Its federation client (Finch/Mint) doesn't read certifi: Mint verifies with
# the OTP trust store (:public_key.cacerts_get/0, loaded from the OS bundle)
# and otherwise CAStore. Without the harness CA there, every fetch of the
# follower's actor and key failed with {:tls_alert, {:unknown_ca, _}}. Add it
# to the OS bundle and CAStore's file, then have OTP reload its store.
castore_path=$(compose exec -T bonfire-app bin/bonfire rpc \
  'if Code.ensure_loaded?(CAStore), do: IO.puts(CAStore.file_path()), else: IO.puts("none")' \
  | awk '/^\//{value=$0} /^none$/{value="none"} END{print value}')
case "${castore_path}" in
  none) ;;
  /opt/app/*|/opt/bonfire/*)
    compose exec -T -u 0 bonfire-app /bin/sh -c \
      'cat /interop/runtime/certs/rootCA.crt >> "$1"' sh "${castore_path}" ;;
  *) echo "Unexpected Bonfire CAStore path: ${castore_path}" >&2; exit 1 ;;
esac
compose exec -T -u 0 bonfire-app /bin/sh -c \
  'for f in /etc/ssl/certs/ca-certificates.crt /etc/ssl/cert.pem; do [ -f "$f" ] && cat /interop/runtime/certs/rootCA.crt >> "$f"; done; true'
if ! compose exec -T bonfire-app bin/bonfire rpc \
  ':ok = :public_key.cacerts_load(); IO.puts("AP_INTEROP_CACERTS_RELOADED")' \
  | grep -q '^AP_INTEROP_CACERTS_RELOADED$'; then
  echo "Bonfire did not reload its OTP trust store" >&2
  exit 1
fi

exists=$(compose exec -T bonfire-app bin/bonfire rpc \
  "case Bonfire.Me.Users.by_username(\"${USERNAME}\") do {:ok, _} -> IO.puts(\"1\"); _ -> IO.puts(\"0\") end" \
  | awk '/^[01]$/{value=$0} END{print value}')
if [ "${exists}" != "1" ]; then
  # Later migrations may still be running: retry the sign-up for a while.
  created=false
  for attempt in $(seq 1 30); do
    if compose exec -T bonfire-app bin/bonfire rpc \
      "case Bonfire.Me.make_account_and_user(\"${USERNAME}\", \"${USERNAME}@bonfire.test\", \"Interop-Proof-Only-2026\") do {:ok, _} -> IO.puts(\"AP_INTEROP_USER_CREATED\"); other -> raise inspect(other) end" \
      | grep -q '^AP_INTEROP_USER_CREATED$'; then
      created=true
      break
    fi
    sleep 5
  done
  if [ "${created}" != true ]; then
    compose logs --no-color bonfire-app >&2 || true
    exit 1
  fi
fi

# Bonfire's prod config ships with federation off (config/prod.exs sets
# :activity_pub, :instance, federating: false; FEDERATE only applies to dev
# and test). An admin turns it on as an instance setting, which is what
# Bonfire.Federate.ActivityPub.set_federating(:instance, true) stores. Without
# it every inbound Follow is dropped with "Federation is disabled".
if ! compose exec -T bonfire-app bin/bonfire rpc \
  'Bonfire.Federate.ActivityPub.set_federating(:instance, true); if ActivityPub.Config.federating?() == true, do: IO.puts("AP_INTEROP_FEDERATING"), else: raise "federation still off"' \
  | grep -q '^AP_INTEROP_FEDERATING$'; then
  echo "Bonfire did not turn instance federation on" >&2
  compose logs --no-color --tail=200 bonfire-app >&2 || true
  exit 1
fi
