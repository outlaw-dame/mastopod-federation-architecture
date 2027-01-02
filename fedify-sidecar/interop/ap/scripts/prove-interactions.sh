#!/bin/sh
# Posts, edits, deletes, likes, reposts and quote posts between a Pod and a real server, both
# ways (prove-interactions.cjs), after the Pod follows the server's interop account.
#
# Usage, from activitypods/pod-provider/backend:
#   prove-interactions.sh <target> <mode> <pod-actor-uri> <pod-dataset> <server-username>
# Prints one JSON line per step and a summary line; exits non-zero if a step that ran failed.
set -eu

TARGET="${1:?target}"
MODE="${2:?mode}"
POD_ACTOR="${3:?pod actor uri}"
POD_DATASET="${4:?pod dataset}"
USERNAME="${5:?server username}"
WORKSPACE="${GITHUB_WORKSPACE:?GITHUB_WORKSPACE}"
SCRIPT_DIR="${WORKSPACE}/fedify-sidecar/interop/ap/scripts"

fail() { echo "prove-interactions: $*" >&2; exit 1; }

case "${MODE}" in native|external) ;; *) fail "mode must be native or external" ;; esac
printf '%s\n' "${USERNAME}" | LC_ALL=C grep -Eq '^[a-z0-9_]{1,32}$' || fail "unsupported username"
printf '%s\n' "${POD_DATASET}" | LC_ALL=C grep -Eq '^[A-Za-z0-9_.-]{1,64}$' || fail "unsupported dataset"

compose() {
  if [ -n "${TARGET_COMPOSE_OVERLAY:-}" ]; then
    (cd "${WORKSPACE}" && docker compose -f "${COMPOSE_FILE:?COMPOSE_FILE}" -f "${TARGET_COMPOSE_OVERLAY}" "$@")
  else
    (cd "${WORKSPACE}" && docker compose -f "${COMPOSE_FILE:?COMPOSE_FILE}" "$@")
  fi
}

# An API token for the server's interop account, made by the server's own tools.
token_for() {
  case "${TARGET}" in
    mastodon)
      compose exec -T -e AP_USERNAME="${USERNAME}" mastodon-web-app bin/rails runner '
        account = Account.find_local(ENV.fetch("AP_USERNAME"))
        app = Doorkeeper::Application.find_or_create_by!(name: "ap-interop") do |a|
          a.redirect_uri = "urn:ietf:wg:oauth:2.0:oob"
          a.scopes = "read write follow"
        end
        token = Doorkeeper::AccessToken.create!(application: app, resource_owner_id: account.user.id, scopes: "read write follow")
        puts token.token
      ' | tail -n 1
      ;;
    misskey|catodon|sharkey)
      # Misskey and its forks keep each local user's API token with the user.
      compose exec -T misskey-db /bin/sh -lc \
        "PGPASSWORD=\"\$POSTGRES_PASSWORD\" psql -U misskey -d misskey -tAc \"select token from \\\"user\\\" where username='${USERNAME}' and host is null;\"" \
        | tr -d '[:space:]'
      ;;
    akkoma|pleroma|lemmy|piefed|gotosocial|iceshrimp) ;; # a password login, in prove-interactions.cjs
    friendica)
      # Friendica's API takes HTTP Basic: give the account a password made for this run, never printed.
      friendica_password=$(openssl rand -hex 24)
      compose exec -T -u www-data friendica-app php bin/console.php user password "${USERNAME}" "${friendica_password}" >/dev/null
      printf 'basic:%s:%s' "${USERNAME}" "${friendica_password}"
      ;;
    *) fail "no API token recipe for ${TARGET}" ;;
  esac
}

REMOTE_ACTOR="${TARGET_ACTOR_URI:?TARGET_ACTOR_URI}"
LOGIN=""; PASSWORD=""; NAME_ACCOUNT=""; SIGN_IN=""; STEP_SECONDS=""; DELETE_SEEN=""
case "${TARGET}" in
  mastodon) FAMILY=mastodon-api; BASE=https://mastodon; SKIP=""; NAME_ACCOUNT="${SCRIPT_DIR}/name-mastodon-account.sh" ;;
  # Friendica sends and takes in activities from a worker queue that runs each minute (bootstrap sets it).
  # Its API serves a deleted post until a later job removes it, so a delete is read from the account's timeline.
  # Its Mastodon API edits a post without setting its `edited` time, and Friendica sends an edit only when that
  # time changes (Item::update), so an edit made through that API never leaves the server: nothing to receive.
  friendica)
    FAMILY=mastodon-api; BASE=https://friendica.test; SKIP="server-edit-reaches-pod"; STEP_SECONDS=150
    DELETE_SEEN=account-list
    ;;
  # GoToSocial has no password grant: the token comes through its sign-in page.
  gotosocial)
    # GoToSocial 0.21 has no quote posts: it marks its own posts author-only to quote and shows no quotes.
    FAMILY=mastodon-api; BASE=https://gotosocial; SIGN_IN=page
    SKIP="server-quote-reaches-pod,pod-approves-server-quote,pod-quote-reaches-server"
    LOGIN="${AP_INTEROP_GOTOSOCIAL_EMAIL:-${USERNAME}@gotosocial}"; PASSWORD="${AP_INTEROP_GOTOSOCIAL_PASSWORD:-InteropPassword!123}"
    ;;
  akkoma|pleroma)
    FAMILY=mastodon-api; BASE=https://akkoma; SKIP=""
    LOGIN="${USERNAME}"; PASSWORD="${AP_INTEROP_AKKOMA_PASSWORD:-InteropPassword!123}"
    ;;
  # Misskey has no way to edit a post, and ignores edits other servers send; its forks Sharkey and Catodon do both.
  misskey) FAMILY=misskey-api; BASE=https://misskey.test; SKIP="server-edit-reaches-pod,pod-edit-reaches-server" ;;
  catodon|sharkey) FAMILY=misskey-api; BASE="https://${TARGET_HOST:?TARGET_HOST}"; SKIP="" ;;
  # Iceshrimp.NET has no password grant: its authorize page takes the user name and password itself.
  iceshrimp)
    FAMILY=mastodon-api; BASE=https://iceshrimp.test; SIGN_IN=authorize-form; SKIP=""
    LOGIN="${USERNAME}"; PASSWORD="$(cat "${WORKSPACE}/fedify-sidecar/interop/ap/runtime/iceshrimp/interop-password")"
    ;;
  # The threadiverse: the Pod follows the community and posts, replies and votes in it, as the admin does.
  piefed)
    FAMILY=piefed-api; BASE=https://piefed.test; SKIP=""
    LOGIN=interop_admin; PASSWORD="${PIEFED_ADMIN_PASSWORD:?PIEFED_ADMIN_PASSWORD}"
    ;;
  lemmy)
    FAMILY=lemmy-api; BASE=https://lemmy.test; SKIP=""
    LOGIN=interop_admin; PASSWORD="${LEMMY_ADMIN_PASSWORD:?LEMMY_ADMIN_PASSWORD}"
    ;;
  *) fail "no interaction proof for ${TARGET} yet" ;;
esac

token=$(token_for)
[ -n "${token}" ] || [ -n "${PASSWORD}" ] || fail "the server gave no API token"

AP_INTEROP_REMOTE_TOKEN="${token}" \
AP_INTEROP_REMOTE_LOGIN="${LOGIN}" \
AP_INTEROP_REMOTE_PASSWORD="${PASSWORD}" \
AP_INTEROP_REMOTE_SIGN_IN="${SIGN_IN}" \
AP_INTEROP_STEP_SECONDS="${AP_INTEROP_STEP_SECONDS:-${STEP_SECONDS:-90}}" \
AP_INTEROP_CA="${WORKSPACE}/fedify-sidecar/interop/ap/runtime/certs/rootCA.crt" \
AP_INTEROP_SKIP="${SKIP}" \
AP_INTEROP_DELETE_SEEN="${DELETE_SEEN}" \
AP_INTEROP_REMOTE_USERNAME="${USERNAME}" \
AP_INTEROP_OLD_POSTS="${AP_INTEROP_OLD_POSTS:-}" \
AP_INTEROP_OLD_POSTS_MANY="${AP_INTEROP_OLD_POSTS_MANY:-}" \
AP_INTEROP_OWN_DOMAIN="${AP_INTEROP_OWN_DOMAIN:-}" \
AP_INTEROP_NAME_ACCOUNT="${NAME_ACCOUNT}" \
  node "${SCRIPT_DIR}/prove-interactions.cjs" "${FAMILY}" "${BASE}" "${REMOTE_ACTOR}" "${POD_ACTOR}" "${POD_DATASET}"
