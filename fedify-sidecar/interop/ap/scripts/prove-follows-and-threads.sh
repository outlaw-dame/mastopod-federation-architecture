#!/usr/bin/env bash
# Cross-server proof of follows, unfollows, followers-only delivery and reply
# threads between a real ActivityPods Pod and a real remote server. Run after
# activitypub-federation-follow-proof.js has made the Pod follow <target>'s
# interop account and assert-real-follow-accepted.sh has seen it.
#
# Cases, in order (each prints one JSON line {case, target, ok, detail}; all
# run, and the exit code says whether any failed):
#   pod-following-lists-remote      the Pod's Following has the remote account (its Accept landed)
#   remote-follows-pod              the remote account follows the Pod, the Pod accepts and lists it
#   followers-only-reaches-follower a followers-only Pod post is stored by the remote server
#   remote-reads-fresh-collections  a new post's replies and context answer over HTTPS before any reply
#   remote-reply-in-replies         a remote reply lands in the post's replies and context
#   remote-reply-to-reply-in-context a reply to that reply lands in the root's context
#   pod-reply-threads-remotely      the Pod's reply to a remote post is stored there as its reply
#   remote-unfollow-removes-follower the remote unfollow takes it out of the Pod's followers
#   followers-only-stops-after-unfollow a later followers-only post does not reach it
#   pod-unfollow-reaches-remote     the Pod's Undo Follow ends the follow on both sides
#
# ok is true (proven), false (failed), or null: "notApplicable" when the
# platform has no such feature (the reason cites its docs or code), "notTested"
# when the case could not be run (an earlier case it depends on did not pass,
# or no adapter). Only false fails the run.
#
# Every "absent" check counts only after presence was established with the
# same identifier: the remote actor id is read from WebFinger, the Pod's
# followers and following are checked to list it first, and the remote follow
# row (assert-real-follow-accepted.sh's own query) is counted before the Undo.
#
# Usage, from activitypods/pod-provider/backend:
#   prove-follows-and-threads.sh <target> <pod-actor> <pod-dataset> <follow-activity-id> <remote-username>
# Environment: COMPOSE_FILE, TARGET_HOST (defaults to <target>),
# TARGET_COMPOSE_OVERLAY (the target's compose overlay, if any), and the
# target's fixture secrets.
set -uo pipefail

TARGET="${1:?target}"
POD_ACTOR="${2:?pod actor uri}"
POD_DATASET="${3:?pod dataset}"
FOLLOW_ID="${4:?follow activity id}"
USERNAME="${5:?remote username}"
WORKSPACE="${GITHUB_WORKSPACE:?GITHUB_WORKSPACE}"
AP_DIR="${WORKSPACE}/fedify-sidecar/interop/ap"
SCRIPT_DIR="${AP_DIR}/scripts"
EXCHANGE="${SCRIPT_DIR}/pod-exchange.cjs"
CA="${AP_DIR}/runtime/certs/rootCA.crt"
WAIT="${AP_INTEROP_THREAD_WAIT_SECONDS:-180}"
# How long a remote reply may take to reach the Pod. Friendica queues a
# comment on another server's thread for its delivery worker, which sent it
# four to five minutes later in CI (both replies then arrived together).
REPLY_WAIT="${WAIT}"; [ "${TARGET:-${1:-}}" = friendica ] && REPLY_WAIT=$(( WAIT > 420 ? WAIT : 420 ))
RESULTS="${AP_INTEROP_THREAD_RESULTS:-/tmp/ap-threads-results.jsonl}"
AS_PUBLIC='https://www.w3.org/ns/activitystreams#Public'
TARGET_HOST="${TARGET_HOST:-${TARGET}}"
OVERLAY="${TARGET_COMPOSE_OVERLAY:-}"
: > "${RESULTS}"

die() { echo "prove-follows-and-threads: $*" >&2; exit 2; }
case "${TARGET}" in
  mastodon|akkoma|gotosocial|pixelfed|friendica|misskey|bonfire|inkwell|wafrn|castopod|peertube|writefreely) ;;
  *) die "unsupported target ${TARGET}" ;;
esac
for value in "${POD_ACTOR}" "${FOLLOW_ID}"; do
  case "${value}" in https://*) ;; *) die "pod URIs must be https" ;; esac
  case "${value}" in *"'"*|*'"'*|*' '*|*'\'*) die "pod URIs have unsupported characters" ;; esac
done
printf '%s\n' "${POD_DATASET}" | LC_ALL=C grep -Eq '^[A-Za-z0-9_.-]{1,64}$' || die "unsupported dataset"
printf '%s\n' "${USERNAME}" | LC_ALL=C grep -Eq '^[a-z0-9_]{1,32}$' || die "unsupported username"
printf '%s\n' "${TARGET_HOST}" | LC_ALL=C grep -Eq '^[a-z0-9.-]{1,64}$' || die "unsupported target host"

# Helpers from the other-direction proof (wafrn_api, peertube_upload, ...).
# Sourced as a library: it defines functions only, and these definitions of
# compose/marker/die come after it.
: "${COMPOSE_FILE:?COMPOSE_FILE}"
set -- "${TARGET}" native "${POD_ACTOR}" "${POD_DATASET}" "${USERNAME}"
export AP_EXCHANGE_LIBRARY=1
. "${SCRIPT_DIR}/exchange-real-posts.sh"
set +e +u
set -o pipefail

compose() {
  if [ -n "${OVERLAY}" ]; then
    (cd "${WORKSPACE}" && docker compose -f "${COMPOSE_FILE}" -f "${OVERLAY}" --profile "${TARGET}" "$@")
  else
    (cd "${WORKSPACE}" && docker compose -f "${COMPOSE_FILE}" --profile "${TARGET}" "$@")
  fi
}
marker() { printf 'apthread%s%s' "$1" "$(openssl rand -hex 6)"; }
pod() { node "${EXCHANGE}" "$@"; }
jfield() { jq -r "$1 // empty"; }
b64() { printf '%s' "$1" | base64 | tr -d '\n'; }
uri_ok() { case "$1" in https://*) case "$1" in *"'"*|*'"'*|*' '*|*'\'*) return 1 ;; esac; return 0 ;; *) return 1 ;; esac; }

record() { # case ok(true|false) [detail-json]
  local line detail="${3:-}"
  [ -n "${detail}" ] || detail='{}'
  printf '%s' "${detail}" | jq -e . >/dev/null 2>&1 || detail=$(jq -cn --arg raw "${detail}" '{raw:$raw}')
  line=$(jq -cn --arg case "$1" --argjson ok "$2" --argjson detail "${detail}" --arg target "${TARGET}" \
    '{case:$case, target:$target, ok:$ok, detail:$detail}')
  printf '%s\n' "${line}" | tee -a "${RESULTS}"
}
na() { record "$1" null "$(jq -cn --arg r "$2" '{notApplicable:$r}')"; }
not_tested() { record "$1" null "$(jq -cn --arg r "$2" '{notTested:$r}')"; }

# Runs "$@" every 3 s until it succeeds or the wait runs out.
poll() {
  local deadline=$(( $(date +%s) + ${POLL_SECONDS:-${WAIT}} ))
  while [ "$(date +%s)" -lt "${deadline}" ]; do
    "$@" >/dev/null 2>&1 && return 0
    sleep 3
  done
  return 1
}
# Prints the first non-empty output of "$@", retrying every 3 s.
poll_value() {
  local deadline=$(( $(date +%s) + ${POLL_SECONDS:-${WAIT}} )) out
  while [ "$(date +%s)" -lt "${deadline}" ]; do
    out=$("$@" 2>/dev/null) && [ -n "${out}" ] && { printf '%s' "${out}"; return 0; }
    sleep 3
  done
  return 1
}

# --- what each platform can do ------------------------------------------------
# A case is not applicable only where the platform has no such feature.
declare -A NA=()
case "${TARGET}" in
  inkwell)
    NA[followers-only-reaches-follower]="Inkwell stores an incoming post that is not a reply only when it is public (FEDERATION.md, incoming activities: other public posts are stored; anything else is accepted with 202 and ignored), so a followers-only post is never kept"
    NA[followers-only-stops-after-unfollow]="${NA[followers-only-reaches-follower]}"
    ;;
  castopod)
    reason="Castopod podcasts never follow anyone: FollowModel::addFollower is only called from the inbox for remote follows of the podcast, and no admin page or command sends a Follow"
    NA[remote-follows-pod]="${reason}"; NA[followers-only-reaches-follower]="${reason}"
    NA[remote-unfollow-removes-follower]="${reason}"; NA[followers-only-stops-after-unfollow]="${reason}"
    reason="Castopod's inbox stores a remote Note only when it replies to a Castopod post (ActorController::inbox answers 501 to any other Create), so a podcast never holds a Pod post to reply to"
    NA[remote-reply-in-replies]="${reason}"; NA[remote-reply-to-reply-in-context]="${reason}"
    ;;
  peertube)
    reason="PeerTube users can only follow video channels (Group actors, POST /api/v1/users/me/subscriptions); a Pod actor is a Person"
    NA[remote-follows-pod]="${reason}"; NA[followers-only-reaches-follower]="${reason}"
    NA[remote-unfollow-removes-follower]="${reason}"; NA[followers-only-stops-after-unfollow]="${reason}"
    reason="PeerTube comments only attach to videos (videoComment.videoId); a PeerTube user cannot reply to a Pod Note"
    NA[remote-reply-in-replies]="${reason}"; NA[remote-reply-to-reply-in-context]="${reason}"
    ;;
  writefreely)
    reason="WriteFreely blogs follow no one: its code never sends a Follow, and its inbox (activitypub.go handleFetchCollectionInbox) handles only Follow, Undo, Like and Delete"
    NA[remote-follows-pod]="${reason}"; NA[followers-only-reaches-follower]="${reason}"
    NA[remote-unfollow-removes-follower]="${reason}"; NA[followers-only-stops-after-unfollow]="${reason}"
    reason="WriteFreely has no replies: it writes none, and its inbox (activitypub.go handleFetchCollectionInbox) handles only Follow, Undo, Like and Delete, so an incoming Create is ignored"
    NA[remote-reply-in-replies]="${reason}"; NA[remote-reply-to-reply-in-context]="${reason}"; NA[pod-reply-threads-remotely]="${reason}"
    ;;
esac
applicable() { [ -z "${NA[$1]:-}" ]; }

# --- the remote server: databases ---------------------------------------------

# One SQL statement on the remote server's own database, from stdin so nothing
# needs quoting; prints the first column of the first row.
remote_sql() {
  local out
  case "${TARGET}" in
    mastodon) out=$(printf '%s\n' "$1" | compose exec -T mastodon-db sh -c 'PGPASSWORD=postgres psql -q -v ON_ERROR_STOP=1 -U postgres -d mastodon_production -tA') ;;
    akkoma) out=$(printf '%s\n' "$1" | compose exec -T akkoma-db sh -c 'PGPASSWORD=postgres psql -q -v ON_ERROR_STOP=1 -U postgres -d akkoma -tA') ;;
    gotosocial) out=$(sqlite3 "${AP_DIR}/runtime/gotosocial/sqlite.db" "PRAGMA busy_timeout=30000; $1" | tail -n 1) ;;
    pixelfed) out=$(printf '%s\n' "$1" | compose exec -T pixelfed-db sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" mysql -N -B -u pixelfed pixelfed') ;;
    friendica) out=$(printf '%s\n' "$1" | compose exec -T friendica-db sh -c 'MYSQL_PWD="$MARIADB_PASSWORD" mariadb -N -B -u friendica friendica') ;;
    castopod) out=$(printf '%s\n' "$1" | compose exec -T castopod-db sh -c 'MYSQL_PWD="$MARIADB_PASSWORD" mariadb -N -B -u castopod castopod') ;;
    misskey) out=$(printf '%s\n' "$1" | compose exec -T misskey-db sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -q -v ON_ERROR_STOP=1 -U misskey -d misskey -tA') ;;
    inkwell) out=$(printf '%s\n' "$1" | compose exec -T inkwell-db sh -c 'psql -q -v ON_ERROR_STOP=1 -U inkwell -d inkwell -tA') ;;
    wafrn) out=$(printf '%s\n' "$1" | compose exec -T wafrn-db sh -c 'psql -q -v ON_ERROR_STOP=1 -U wafrn -d wafrn -tA') ;;
    peertube) out=$(printf '%s\n' "$1" | compose exec -T peertube-db sh -c 'psql -q -v ON_ERROR_STOP=1 -U peertube -d peertube -tA') ;;
    *) return 1 ;;
  esac || return 1
  printf '%s\n' "${out}" | head -n 1 | tr -d '\r' | sed 's/[[:space:]]*$//'
}
sql_count_positive() { local n; n=$(remote_sql "$1" | tr -d '[:space:]'); case "${n}" in ''|*[!0-9]*) return 1 ;; esac; [ "${n}" -ge 1 ]; }

# How many follows of the remote account by the Pod the remote server holds,
# by assert-real-follow-accepted.sh's own query.
remote_follow_rows() {
  AP_INTEROP_COMPOSE_FILE="${COMPOSE_FILE}" AP_INTEROP_COMPOSE_OVERLAY="${OVERLAY}" AP_INTEROP_FOLLOW_COUNT_ONLY=1 \
    sh "${SCRIPT_DIR}/assert-real-follow-accepted.sh" "${TARGET}" "${POD_ACTOR}" "${USERNAME}"
}

# Bonfire runs code in its own node; values go in as base64 literals.
bonfire_rpc() {
  compose exec -T bonfire-app bin/bonfire rpc "$1" 2>&1
}
bonfire_value() { bonfire_rpc "$1" | sed -n 's/^AP_VALUE=//p' | tail -n 1; }
BONFIRE_USER='{:ok, ap_user} = Bonfire.Me.Users.by_username("'"${USERNAME}"'")'

# Inkwell's own API, inside its container.
inkwell_api() { # method path [json-body]
  compose exec -T -e AP_TOKEN="${TOKEN}" -e AP_METHOD="$1" -e AP_PATH="$2" -e AP_BODY="${3:-}" inkwell-api sh -c \
    'if [ -n "$AP_BODY" ]; then curl -fsS -X "$AP_METHOD" -H "Authorization: Bearer $AP_TOKEN" -H "Content-Type: application/json" --data "$AP_BODY" "http://127.0.0.1:4000$AP_PATH";
     else curl -fsS -X "$AP_METHOD" -H "Authorization: Bearer $AP_TOKEN" "http://127.0.0.1:4000$AP_PATH"; fi'
}

# Misskey's own API, over HTTPS like any client.
misskey_api() { # endpoint json-without-i
  local body
  body=$(printf '%s' "$2" | jq -c --arg i "${TOKEN}" '. + {i:$i}')
  curl -fsS --cacert "${CA}" -X POST -H 'Content-Type: application/json' --data "${body}" "${REMOTE_BASE}/api/$1"
}

# --- the remote server: Mastodon-compatible API -------------------------------

api() { # method path [curl args...]
  local method="$1" path="$2"; shift 2
  if [ "${TARGET}" = friendica ]; then
    curl -fsS --cacert "${CA}" -X "${method}" -u "${USERNAME}:${FRIENDICA_PASSWORD}" "${REMOTE_BASE}${path}" "$@"
  else
    curl -fsS --cacert "${CA}" -X "${method}" -H "Authorization: Bearer ${TOKEN}" "${REMOTE_BASE}${path}" "$@"
  fi
}
masto_search() { # type uri
  api GET "/api/v2/search?type=$1&resolve=true&q=$(jq -rn --arg v "$2" '$v|@uri')"
}

# A small PNG for platforms that only take posts with a picture (Pixelfed).
png_file() {
  python3 -I - "$1" <<'PY'
import struct, sys, zlib
w = h = 64
raw = b''.join(b'\x00' + b''.join(bytes((x * 4 % 256, y * 4 % 256, 120)) for x in range(w)) for y in range(h))
def chunk(t, d):
    return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b'')
open(sys.argv[1], 'wb').write(png)
PY
}

# --- adapters -------------------------------------------------------------------
# r_init                 credentials (TOKEN and the like)
# r_pod_account          the remote server's own id for the Pod actor
# r_follow_pod / r_unfollow_pod
# r_follows_pod          the remote server's own record says it follows the Pod (accepted)
# r_has <uri>            the remote server stored the object with this id
# r_object_id <uri>      the remote server's own id for a Pod object
# r_post <text>          a public post; prints {"uri","id"}
# r_reply <text> <parent-id> <root-id>   a public reply; prints {"uri","id"}
# r_threaded <root-id> <root-uri> <reply-uri>   the remote server stores the reply as a reply to the root

r_init() {
  case "${TARGET}" in
    mastodon)
      TOKEN=$(compose exec -T -e AP_USER="${USERNAME}" mastodon-web-app bin/rails runner '
        account = Account.find_local(ENV.fetch("AP_USER")) || raise("no local account")
        app = Doorkeeper::Application.create!(name: "thread-proof-#{SecureRandom.hex(4)}", redirect_uri: "urn:ietf:wg:oauth:2.0:oob", scopes: "read write follow")
        token = Doorkeeper::AccessToken.create!(application: app, resource_owner_id: account.user.id, scopes: "read write follow")
        puts "AP_TOKEN=#{token.token}"
      ' 2>/dev/null | sed -n 's/^AP_TOKEN=//p' | tail -n 1) ;;
    akkoma)
      local app id secret
      app=$(curl -fsS --cacert "${CA}" -X POST "${REMOTE_BASE}/api/v1/apps" \
        --data-urlencode "client_name=thread-proof-$(openssl rand -hex 4)" \
        --data-urlencode 'redirect_uris=urn:ietf:wg:oauth:2.0:oob' --data-urlencode 'scopes=read write follow') || return 1
      id=$(printf '%s' "${app}" | jfield .client_id); secret=$(printf '%s' "${app}" | jfield .client_secret)
      TOKEN=$(curl -fsS --cacert "${CA}" -X POST "${REMOTE_BASE}/oauth/token" \
        --data-urlencode grant_type=password --data-urlencode "username=${USERNAME}" \
        --data-urlencode "password=${AP_INTEROP_AKKOMA_PASSWORD:-InteropPassword!123}" \
        --data-urlencode "client_id=${id}" --data-urlencode "client_secret=${secret}" \
        --data-urlencode 'scope=read write follow' | jfield .access_token) ;;
    gotosocial)
      # GoToSocial only issues user tokens through the authorization-code flow:
      # sign in through its own page, authorize, and exchange the code.
      local app id secret jar code redirect='urn:ietf:wg:oauth:2.0:oob'
      app=$(curl -fsS --cacert "${CA}" -X POST "${REMOTE_BASE}/api/v1/apps" \
        --data-urlencode "client_name=thread-proof-$(openssl rand -hex 4)" \
        --data-urlencode "redirect_uris=${redirect}" --data-urlencode 'scopes=read write follow') || return 1
      id=$(printf '%s' "${app}" | jfield .client_id); secret=$(printf '%s' "${app}" | jfield .client_secret)
      jar=$(mktemp)
      curl -sS --cacert "${CA}" -c "${jar}" -b "${jar}" -o /dev/null \
        "${REMOTE_BASE}/oauth/authorize?client_id=${id}&redirect_uri=$(jq -rn --arg v "${redirect}" '$v|@uri')&response_type=code&scope=read+write+follow"
      curl -sS --cacert "${CA}" -c "${jar}" -b "${jar}" -o /dev/null -X POST "${REMOTE_BASE}/auth/sign_in" \
        --data-urlencode "username=${AP_INTEROP_GOTOSOCIAL_EMAIL:-interop@gotosocial}" \
        --data-urlencode "password=${AP_INTEROP_GOTOSOCIAL_PASSWORD:-InteropPassword!123}"
      curl -sS --cacert "${CA}" -c "${jar}" -b "${jar}" -o /dev/null "${REMOTE_BASE}/oauth/authorize"
      code=$(curl -sS --cacert "${CA}" -c "${jar}" -b "${jar}" -X POST -D - -o "${jar}.body" "${REMOTE_BASE}/oauth/authorize" \
        | tr -d '\r' | sed -n 's/^[Ll]ocation: .*[?&]code=\([^&]*\).*/\1/p' | head -n 1)
      if [ -z "${code}" ]; then
        local next
        next=$(curl -sS --cacert "${CA}" -c "${jar}" -b "${jar}" -X POST -D - -o /dev/null "${REMOTE_BASE}/oauth/authorize" | tr -d '\r' | sed -n 's/^[Ll]ocation: //p' | head -n 1)
        case "${next}" in /*) next="${REMOTE_BASE}${next}" ;; esac
        [ -n "${next}" ] && code=$(curl -sS --cacert "${CA}" -c "${jar}" -b "${jar}" "${next}" | grep -o '<code>[^<]*</code>' | head -n 1 | sed 's/<[^>]*>//g')
      fi
      rm -f "${jar}" "${jar}.body"
      [ -n "${code}" ] || { echo "GoToSocial gave no authorization code" >&2; return 1; }
      TOKEN=$(curl -fsS --cacert "${CA}" -X POST "${REMOTE_BASE}/oauth/token" \
        --data-urlencode grant_type=authorization_code --data-urlencode "code=${code}" \
        --data-urlencode "client_id=${id}" --data-urlencode "client_secret=${secret}" \
        --data-urlencode "redirect_uri=${redirect}" | jfield .access_token) ;;
    pixelfed)
      # A personal access token (Passport), as Pixelfed's own Settings > Applications issues.
      compose exec -T pixelfed-app sh -c 'php artisan passport:keys >/dev/null 2>&1; chown www-data:www-data storage/oauth-*.key 2>/dev/null; chmod 600 storage/oauth-*.key 2>/dev/null; true' 
      compose exec -T pixelfed-app php artisan passport:client --personal --name=thread-proof --no-interaction >/dev/null 2>&1 || true
      TOKEN=$(compose exec -T -e AP_USER="${USERNAME}" pixelfed-app php artisan tinker --execute='echo "AP_TOKEN=".App\User::whereUsername(getenv("AP_USER"))->firstOrFail()->createToken("thread-proof", ["read", "write", "follow"])->accessToken.PHP_EOL;' 2>&1 \
        | tee /tmp/ap-pixelfed-token.log | sed -n 's/^AP_TOKEN=//p' | tail -n 1)
      [ -n "${TOKEN}" ] || sed -n '1,40p' /tmp/ap-pixelfed-token.log >&2 ;;
    friendica)
      # Friendica's API takes HTTP basic auth; give the account a known password.
      FRIENDICA_PASSWORD="Proof-$(openssl rand -hex 12)"
      echo "::add-mask::${FRIENDICA_PASSWORD}"
      compose exec -T -u www-data friendica-app php bin/console.php user password "${USERNAME}" "${FRIENDICA_PASSWORD}" >&2 || return 1
      TOKEN=basic ;;
    misskey)
      TOKEN=$(remote_sql "select token from \"user\" where username='${USERNAME}' and host is null") ;;
    inkwell)
      TOKEN=$(compose exec -T inkwell-api bin/inkwell rpc '
        user = Inkwell.Accounts.get_user_by_username("'"${USERNAME}"'")
        IO.puts("AP_TOKEN=" <> Inkwell.Auth.create_api_session_token(user.id))' 2>&1 | sed -n 's/^AP_TOKEN=//p' | tail -n 1) ;;
    wafrn)
      TOKEN=$(wafrn_api /api/login "{\"email\":\"${USERNAME}@wafrn.test\",\"password\":\"${WAFRN_ADMIN_PASSWORD:?WAFRN_ADMIN_PASSWORD}\"}" | jfield .token)
      WAFRN_ME=$(remote_sql "select id from users where url='${USERNAME}' and \"remoteId\" is null") ;;
    bonfire|castopod|peertube|writefreely) TOKEN=none ;;
  esac
  [ -n "${TOKEN:-}" ]
}

r_pod_account() {
  case "${TARGET}" in
    # Pixelfed's API account id is its profile id; Friendica's is the public contact's id.
    pixelfed) remote_sql "select id from profiles where remote_url='${POD_ACTOR}' and deleted_at is null limit 1" ;;
    friendica) remote_sql "select id from contact where uid=0 and url='${POD_ACTOR}' and deleted=0 limit 1" ;;
    mastodon|akkoma|gotosocial)
      masto_search accounts "${POD_ACTOR}" \
        | jq -r --arg uri "${POD_ACTOR}" '[.accounts[] | select(.url == $uri or .uri == $uri)][0].id // .accounts[0].id // empty' ;;
    misskey) misskey_api ap/show "$(jq -cn --arg u "${POD_ACTOR}" '{uri:$u}')" | jq -r 'select(.type == "User") | .object.id // empty' ;;
    inkwell) remote_sql "select id from remote_actors where ap_id='${POD_ACTOR}'" ;;
    wafrn) remote_sql "select id from users where \"remoteId\"='${POD_ACTOR}'" ;;
    bonfire) bonfire_value 'case Bonfire.Federate.ActivityPub.AdapterUtils.get_or_fetch_character_by_ap_id(Base.decode64!("'"$(b64 "${POD_ACTOR}")"'")) do {:ok, %{id: id}} -> IO.puts("AP_VALUE=" <> id); other -> IO.inspect(other) end' ;;
  esac
}

r_follow_pod() {
  case "${TARGET}" in
    mastodon|akkoma|gotosocial|pixelfed|friendica) api POST "/api/v1/accounts/${POD_ACCT}/follow" ;;
    misskey) misskey_api following/create "$(jq -cn --arg u "${POD_ACCT}" '{userId:$u}')" ;;
    inkwell) inkwell_api POST /api/fediverse/follow "$(jq -cn --arg u "${POD_ACTOR}" '{ap_id:$u}')" ;;
    wafrn) wafrn_api /api/follow "$(jq -cn --arg u "${POD_ACCT}" '{userId:$u}')" "${TOKEN}" ;;
    bonfire) bonfire_rpc "${BONFIRE_USER}; {:ok, pod} = Bonfire.Federate.ActivityPub.AdapterUtils.get_or_fetch_character_by_ap_id(Base.decode64!(\"$(b64 "${POD_ACTOR}")\")); IO.inspect(Bonfire.Social.Graph.Follows.follow(ap_user, pod))" ;;
  esac
}

r_unfollow_pod() {
  case "${TARGET}" in
    mastodon|akkoma|gotosocial|pixelfed|friendica) api POST "/api/v1/accounts/${POD_ACCT}/unfollow" ;;
    misskey) misskey_api following/delete "$(jq -cn --arg u "${POD_ACCT}" '{userId:$u}')" ;;
    inkwell) inkwell_api DELETE "/api/fediverse/unfollow?remote_actor_id=${POD_ACCT}" ;;
    wafrn) wafrn_api /api/unfollow "$(jq -cn --arg u "${POD_ACCT}" '{userId:$u}')" "${TOKEN}" ;;
    bonfire) bonfire_rpc "${BONFIRE_USER}; {:ok, pod} = Bonfire.Federate.ActivityPub.AdapterUtils.get_or_fetch_character_by_ap_id(Base.decode64!(\"$(b64 "${POD_ACTOR}")\")); IO.inspect(Bonfire.Social.Graph.Follows.unfollow(ap_user, pod))" ;;
  esac
}

r_follows_pod() {
  case "${TARGET}" in
    mastodon|akkoma|gotosocial|pixelfed|friendica)
      api GET "/api/v1/accounts/relationships?id%5B%5D=${POD_ACCT}" | jq -e '.[0].following == true' ;;
    misskey) sql_count_positive "select count(*) from \"following\" f join \"user\" me on me.id=f.\"followerId\" join \"user\" pod on pod.id=f.\"followeeId\" where me.username='${USERNAME}' and me.host is null and pod.uri='${POD_ACTOR}'" ;;
    inkwell) sql_count_positive "select count(*) from relationships r join users u on u.id=r.follower_id where u.username='${USERNAME}' and r.remote_actor_id='${POD_ACCT}' and r.status='accepted'" ;;
    wafrn) sql_count_positive "select count(*) from follows f join users followed on followed.id=f.\"followedId\" where f.\"followerId\"='${WAFRN_ME}' and followed.\"remoteId\"='${POD_ACTOR}' and f.accepted" ;;
    bonfire) [ "$(bonfire_value "${BONFIRE_USER}; {:ok, pod} = Bonfire.Federate.ActivityPub.AdapterUtils.get_or_fetch_character_by_ap_id(Base.decode64!(\"$(b64 "${POD_ACTOR}")\")); IO.puts(\"AP_VALUE=\" <> to_string(Bonfire.Social.Graph.Follows.following?(ap_user, pod)))")" = true ] ;;
    *) return 1 ;;
  esac
}

r_has() {
  case "${TARGET}" in
    mastodon) sql_count_positive "select count(*) from statuses where uri='$1'" ;;
    akkoma) sql_count_positive "select count(*) from objects where data->>'id'='$1'" ;;
    gotosocial) sql_count_positive "select count(*) from statuses where uri='$1'" ;;
    pixelfed) sql_count_positive "select count(*) from statuses where uri='$1' or object_url='$1'" ;;
    friendica) sql_count_positive "select count(*) from post p join \`item-uri\` u on u.id=p.\`uri-id\` where u.uri='$1'" ;;
    misskey) sql_count_positive "select count(*) from note where uri='$1'" ;;
    wafrn) sql_count_positive "select count(*) from posts where \"remotePostId\"='$1'" ;;
    bonfire) [ "$(bonfire_value "case ActivityPub.Object.get_cached(ap_id: Base.decode64!(\"$(b64 "$1")\")) do {:ok, %{pointer_id: p}} when not is_nil(p) -> IO.puts(\"AP_VALUE=1\"); _ -> IO.puts(\"AP_VALUE=0\") end")" = 1 ] ;;
    *) return 1 ;;
  esac
}

r_object_id() {
  case "${TARGET}" in
    # Pixelfed's API status id is its row id; Friendica's is the item's uri-id.
    pixelfed) remote_sql "select id from statuses where (uri='$1' or object_url='$1') and deleted_at is null limit 1" ;;
    friendica) remote_sql "select p.\`uri-id\` from post p join \`item-uri\` u on u.id=p.\`uri-id\` where u.uri='$1' limit 1" ;;
    mastodon|akkoma|gotosocial)
      masto_search statuses "$1" | jq -r --arg uri "$1" '[.statuses[] | select(.uri == $uri or .url == $uri)][0].id // empty' ;;
    misskey) misskey_api ap/show "$(jq -cn --arg u "$1" '{uri:$u}')" | jq -r 'select(.type == "Note") | .object.id // empty' ;;
    inkwell) remote_sql "select id from remote_entries where ap_id='$1'" ;;
    wafrn) remote_sql "select id from posts where \"remotePostId\"='$1'" ;;
    bonfire) bonfire_value "uri = Base.decode64!(\"$(b64 "$1")\"); case ActivityPub.Object.get_cached(ap_id: uri) do {:ok, %{pointer_id: p}} when not is_nil(p) -> IO.puts(\"AP_VALUE=\" <> p); _ -> case Bonfire.Federate.ActivityPub.AdapterUtils.get_or_fetch_and_create_by_uri(uri) do {:ok, %{id: id}} -> IO.puts(\"AP_VALUE=\" <> id); other -> IO.inspect(other) end end" ;;
  esac
}

# Prints {"uri","id"} for a new public post, or a reply when a parent is given.
r_reply() { # text parent-id root-id
  local text="$1" parent="${2:-}" root="${3:-}" out id uri
  case "${TARGET}" in
    mastodon|akkoma|gotosocial|pixelfed|friendica)
      if [ -n "${parent}" ]; then
        out=$(api POST /api/v1/statuses --data-urlencode "status=${text}" --data-urlencode visibility=public --data-urlencode "in_reply_to_id=${parent}")
      elif [ "${TARGET}" = pixelfed ]; then
        # Pixelfed takes no status without a picture (ApiV1Controller::statusCreate).
        local png media
        png=$(mktemp --suffix=.png); png_file "${png}"
        media=$(api POST /api/v1/media -F "file=@${png};type=image/png" | jfield .id); rm -f "${png}"
        out=$(api POST /api/v1/statuses --data-urlencode "status=${text}" --data-urlencode visibility=public --data-urlencode "media_ids[]=${media}")
      else
        out=$(api POST /api/v1/statuses --data-urlencode "status=${text}" --data-urlencode visibility=public)
      fi
      printf '%s' "${out}" | jq -c '{uri, id}' ;;
    misskey)
      out=$(misskey_api notes/create "$(jq -cn --arg t "${text}" --arg r "${parent}" '{text:$t, visibility:"public"} + (if $r == "" then {} else {replyId:$r} end)')")
      id=$(printf '%s' "${out}" | jfield .createdNote.id)
      [ -n "${id}" ] && jq -cn --arg id "${id}" --arg base "${REMOTE_BASE}" '{uri:($base + "/notes/" + $id), id:$id}' ;;
    inkwell)
      if [ -n "${root}" ]; then
        # A comment on the stored fediverse post; parent_comment_id when answering a comment.
        out=$(inkwell_api POST "/api/remote-entries/${root}/comments" "$(jq -cn --arg t "<p>${text}</p>" --arg p "$([ "${parent}" != "${root}" ] && printf '%s' "${parent}")" '{body_html:$t} + (if $p == "" then {} else {parent_comment_id:$p} end)')")
        id=$(printf '%s' "${out}" | jfield '.data.id')
        [ -n "${id}" ] || return 1
        # The id Inkwell federates and serves (ActivityBuilder.comment_ap_url:
        # /comments/<comment.id>); its ap_id column can hold another uuid.
        uri="${REMOTE_BASE}/comments/${id}"
      else
        out=$(inkwell_api POST /api/entries "$(jq -cn --arg t "${text}" '{title:$t, body_html:("<p>" + $t + "</p>"), privacy:"public", status:"published"}')")
        id=$(printf '%s' "${out}" | jfield '.data.id // .id')
        [ -n "${id}" ] || { printf '%s\n' "${out}" >&2; return 1; }
        uri=$(remote_sql "select coalesce(ap_id, '') from entries where id='${id}'")
        [ -n "${uri}" ] || uri="${REMOTE_BASE}/entries/${id}"
      fi
      jq -cn --arg id "${id}" --arg uri "${uri}" '{uri:$uri, id:$id}' ;;
    wafrn)
      local m="${text##* }" mentions='[]' handles=''
      if [ -n "${parent}" ]; then
        # WAFRN refuses a reply that doesn't mention the author it answers (and
        # the thread's root author, here the Pod): its editor sends their ids as
        # mentionedUserIds and writes their handles into the text.
        mentions=$(remote_sql "select coalesce(json_agg(distinct u), '[]') from (select \"userId\" as u from posts where id in ('${parent}', '${root}')) x where u <> '${WAFRN_ME}'")
        [ -n "${mentions}" ] || mentions='[]'
        handles=$(remote_sql "select string_agg(url, ' ') from users where id in (select \"userId\" from posts where id in ('${parent}', '${root}')) and id <> '${WAFRN_ME}' and url like '@%'")
      fi
      wafrn_api /api/v3/createPost "$(jq -cn --arg t "${text}" --arg h "${handles}" --arg p "${parent}" --argjson mu "${mentions}" '{content:((if $h == "" then "" else " " + $h + " " end) + $t), content_warning:"", privacy:0, tags:"", medias:[], mentionedUserIds:$mu} + (if $p == "" then {} else {parent:$p} end)')" "${TOKEN}" >&2 || return 1
      id=$(POLL_SECONDS=30 poll_value remote_sql "select id from posts where \"userId\"='${WAFRN_ME}' and content like '%${m}%' order by \"createdAt\" desc limit 1")
      [ -n "${id}" ] && jq -cn --arg id "${id}" --arg base "${REMOTE_BASE}" '{uri:($base + "/fediverse/post/" + $id), id:$id}' ;;
    bonfire)
      out=$(bonfire_rpc "${BONFIRE_USER}; parent = Base.decode64!(\"$(b64 "${parent}")\"); attrs = %{post_content: %{html_body: Base.decode64!(\"$(b64 "<p>${text}</p>")\")}}; attrs = if parent == \"\", do: attrs, else: Map.put(attrs, :reply_to_id, parent); {:ok, post} = Bonfire.Posts.publish(current_user: ap_user, post_attrs: attrs, boundary: \"public\"); IO.puts(\"AP_ID=\" <> post.id)")
      id=$(printf '%s\n' "${out}" | sed -n 's/^AP_ID=//p' | tail -n 1)
      [ -n "${id}" ] || { printf '%s\n' "${out}" | tail -n 20 >&2; return 1; }
      # Bonfire serves its own objects at /pub/objects/<id>, beside /pub/actors/<name>.
      uri="${REMOTE_BASE}/pub/objects/${id}"
      jq -cn --arg id "${id}" --arg uri "${uri}" '{uri:$uri, id:$id}' ;;
    castopod)
      out=$(compose exec -T -e AP_INTEROP_CASTOPOD_HANDLE="${USERNAME}" -e AP_INTEROP_CASTOPOD_POST="${text}" castopod-app php \
        -d auto_prepend_file=/var/www/castopod/app/Config/Boot/production.php spark interop:create-podcast 2>&1)
      uri=$(printf '%s\n' "${out}" | sed -n 's/^AP_POST_URI=//p' | tr -d '\r' | tail -n 1)
      [ -n "${uri}" ] || { printf '%s\n' "${out}" | tail -n 20 >&2; return 1; }
      jq -cn --arg uri "${uri}" '{uri:$uri, id:$uri}' ;;
    peertube)
      out=$(peertube_upload "${text##* }") || return 1
      printf '%s' "${out}" | jq -c '{uri:.url, id:.uuid}' ;;
    *) return 1 ;;
  esac
}
r_post() { r_reply "$1" "" ""; }

r_threaded() { # root-id root-uri reply-uri
  case "${TARGET}" in
    mastodon|akkoma|gotosocial)
      api GET "/api/v1/statuses/$1/context" | jq -e --arg u "$3" '[.descendants[].uri] | index($u) != null' ;;
    pixelfed) sql_count_positive "select count(*) from statuses where (uri='$3' or object_url='$3') and in_reply_to_id='$1'" ;;
    friendica) sql_count_positive "select count(*) from post p join \`item-uri\` u on u.id=p.\`uri-id\` join \`item-uri\` t on t.id=p.\`thr-parent-id\` where u.uri='$3' and t.uri='$2'" ;;
    misskey) sql_count_positive "select count(*) from note where uri='$3' and \"replyId\"='$1'" ;;
    inkwell) sql_count_positive "select count(*) from comments where ap_id='$3' and entry_id='$1'" ;;
    wafrn) sql_count_positive "select count(*) from posts where \"remotePostId\"='$3' and \"parentId\"='$1'" ;;
    castopod) sql_count_positive "select count(*) from cp_fediverse_posts r join cp_fediverse_posts p on p.id=r.in_reply_to_id where r.uri='$3' and p.uri='$2'" ;;
    peertube) sql_count_positive "select count(*) from \"videoComment\" c join video v on v.id=c.\"videoId\" where c.url='$3' and v.uuid='$1'" ;;
    bonfire) [ "$(bonfire_value "case ActivityPub.Object.get_cached(ap_id: Base.decode64!(\"$(b64 "$3")\")) do {:ok, %{pointer_id: p}} when not is_nil(p) -> case Bonfire.Common.Repo.get(Bonfire.Data.Social.Replied, p) do %{reply_to_id: \"$1\"} -> IO.puts(\"AP_VALUE=1\"); other -> IO.inspect(other); IO.puts(\"AP_VALUE=0\") end; other -> IO.inspect(other); IO.puts(\"AP_VALUE=0\") end")" = 1 ] ;;
    *) return 1 ;;
  esac
}

# A short description of what the remote server holds, for failure details.
remote_state() { # uri
  local has=false
  r_has "$1" >/dev/null 2>&1 && has=true
  jq -cn --arg u "$1" --argjson h "${has}" '{uri:$u, storedByRemote:$h}'
}

# --- the Pod --------------------------------------------------------------------

pod_lists() { # following|followers uri
  pod "$1" "${POD_ACTOR}" | jq -e --arg v "$2" --arg k "$1" '.readable == true and (.[$k] | index($v)) != null'
}
pod_lacks() {
  pod "$1" "${POD_ACTOR}" | jq -e --arg v "$2" --arg k "$1" '.readable == true and (.[$k] | index($v)) == null'
}
in_collection() { pod collection "$1" | jq -e --arg v "$2" '.ok == true and (.items | index($v)) != null'; }

pod_note() { # addressing-json content [inReplyTo]
  local activity media='[]'
  # Pixelfed is a photo service: its inbox stores a post that is not a reply
  # only when it carries an image (Inbox::handleCreateActivity calls
  # handleNoteCreate only for a Note with an attachment that
  # Helpers::verifyAttachments accepts), so a Pod post to it carries one.
  # That check validates attachment as a list ('*.type'), and JSON-LD
  # compaction turns a one-item list into a bare object, so send two.
  if [ "${TARGET}" = pixelfed ] && [ -z "${3:-}" ]; then
    media=$(jq -cn --arg u "${REMOTE_BASE}/img/pixelfed-icon-color.png" '[{type:"Image", mediaType:"image/png", url:$u, name:"interop image 1"}, {type:"Image", mediaType:"image/png", url:$u, name:"interop image 2"}]')
  fi
  activity=$(jq -cn --argjson a "$1" --arg c "$2" --arg actor "${POD_ACTOR}" --arg r "${3:-}" --argjson media "${media}" '
    {type:"Create", to:$a.to, cc:$a.cc,
     object:({type:"Note", attributedTo:$actor, content:$c, to:$a.to, cc:$a.cc}
       + (if $a.tag == null then {} else {tag:$a.tag} end)
       + (if $r == "" then {} else {inReplyTo:$r} end)
       + (if ($media | length) == 0 then {} else {attachment:$media} end))}')
  pod outbox "${POD_ACTOR}" "${POD_DATASET}" "${activity}"
}

# Evidence for a reply case: watches the Pod's inbox for an activity from the
# remote actor that carries <marker> (pod-exchange.cjs await-inbox), so a
# failure says whether the reply reached the Pod at all.
inbox_watch_start() { # marker [timeout-seconds]
  local ready
  WATCH_OUT=$(mktemp); ready=$(mktemp -u)
  pod await-inbox "${POD_ACTOR}" "${REMOTE_ACTOR}" "$1" "${2:-${REPLY_WAIT}}" "${ready}" > "${WATCH_OUT}" 2> "${WATCH_OUT}.err" &
  WATCH_PID=$!
  for _ in $(seq 1 90); do [ -f "${ready}" ] && return 0; kill -0 "${WATCH_PID}" 2>/dev/null || return 0; sleep 1; done
}
inbox_watch_result() { # prints what the watcher saw (it ends by itself within WAIT seconds)
  local out
  wait "${WATCH_PID}" 2>/dev/null
  out=$(tail -n 1 "${WATCH_OUT}" 2>/dev/null)
  printf '%s' "${out}" | jq -ce . 2>/dev/null \
    || jq -cn --arg e "$(tail -c 600 "${WATCH_OUT}.err" 2>/dev/null)" '{ok:false, error:"the inbox watcher gave no answer", stderr:$e}'
  rm -f "${WATCH_OUT}" "${WATCH_OUT}.err"
}
inbox_watch_stop() { kill "${WATCH_PID}" 2>/dev/null; wait "${WATCH_PID}" 2>/dev/null; rm -f "${WATCH_OUT}" "${WATCH_OUT}.err"; }
# What the Pod's signature check sees for the remote actor (its key lookup and
# its signed actor fetch), for a failure where the Pod refused the remote's
# signed activities.
key_evidence() {
  local out
  out=$(pod keycheck "${POD_ACTOR}" "${REMOTE_ACTOR}" 2>/dev/null | jq -c . 2>/dev/null)
  [ -n "${out}" ] && printf '%s' "${out}" || echo null
}
# The remote account's own view of its relationship to the Pod (Mastodon API
# servers): a reply to its own reply reaches the Pod only as a follower's copy.
remote_relationship() {
  case "${TARGET}" in
    mastodon|akkoma|gotosocial|pixelfed|friendica)
      local rel
      rel=$(api GET "/api/v1/accounts/relationships?id%5B%5D=${POD_ACCT}" 2>/dev/null | jq -c '.[0] | {following, followed_by, requested}' 2>/dev/null)
      [ -n "${rel}" ] && printf '%s' "${rel}" || echo null ;;
    *) echo null ;;
  esac
}
# What the remote server itself serves for an object (unsigned, through the router).
remote_view() {
  local out
  out=$(pod object "$1" 2>/dev/null | jq -c '{status, type:.body.type, id:.body.id, inReplyTo:.body.inReplyTo, context:.body.context, to:.body.to, cc:.body.cc, attachment:.body.attachment}' 2>/dev/null)
  [ -n "${out}" ] && printf '%s' "${out}" || echo null
}

# --- setup ------------------------------------------------------------------------

REMOTE_BASE="https://${TARGET_HOST}"
# The remote account's ActivityPub id, as its own server publishes it (Mastodon
# serves https://mastodon/ap/users/<number>, Misskey https://misskey.test/users/<id>).
# PeerTube Pods follow the user's channel, <username>_channel.
ACCT="${USERNAME}"; [ "${TARGET}" = peertube ] && ACCT="${USERNAME}_channel"
REMOTE_ACTOR=$(curl -fsS --cacert "${CA}" -H 'Accept: application/jrd+json' \
  "${REMOTE_BASE}/.well-known/webfinger?resource=acct:${ACCT}@${TARGET_HOST}" \
  | jq -r '[.links[]? | select(.rel == "self" and ((.type // "") | test("activity\\+json|ld\\+json")))][0].href // empty') || true
case "${REMOTE_ACTOR}" in
  "${REMOTE_BASE}/"*) ;;
  *) die "could not read ${ACCT}@${TARGET_HOST}'s ActivityPub id from WebFinger" ;;
esac
uri_ok "${REMOTE_ACTOR}" || die "remote actor id has unsupported characters"
echo "remote actor: ${REMOTE_ACTOR}"

# The actor the Pod's Follow named (follow.json remoteActorUri), for its Undo.
FOLLOW_TARGET="${AP_INTEROP_FOLLOW_TARGET:-${REMOTE_ACTOR}}"
uri_ok "${FOLLOW_TARGET}" || die "unsupported follow target"

FOLLOWERS=$(pod object "${POD_ACTOR}" | jq -r '.body.followers // empty')
[ -n "${FOLLOWERS}" ] || die "the Pod actor has no followers collection"
TOKEN=""
r_init || die "could not get credentials on ${TARGET}"
[ "${TOKEN}" = none ] || [ "${TOKEN}" = basic ] || echo "::add-mask::${TOKEN}"

# --- 1. The Pod followed the remote account before this script; its Accept must reach the Pod's Following.
A_OK=false
if POLL_SECONDS=120 poll pod_lists following "${REMOTE_ACTOR}"; then
  A_OK=true
  record pod-following-lists-remote true
else
  record pod-following-lists-remote false "$(jq -cn --argjson f "$(pod following "${POD_ACTOR}" || echo null)" --argjson k "$(key_evidence)" '$f + {podKeyLookup:$k}')"
fi
FOLLOW_ROWS_BEFORE=$(remote_follow_rows 2>/dev/null | tr -d '[:space:]')

# --- 2. The remote account follows the Pod, and the Pod accepts.
B_OK=false
POD_ACCT=""
if ! applicable remote-follows-pod; then
  na remote-follows-pod "${NA[remote-follows-pod]}"
else
  POD_ACCT=$(POLL_SECONDS=60 poll_value r_pod_account)
  if [ -z "${POD_ACCT}" ]; then
    record remote-follows-pod false '{"error":"the remote server could not resolve the Pod actor"}'
  else
    follow_out=$(r_follow_pod 2>&1 | tail -c 600)
    if POLL_SECONDS=120 poll r_follows_pod && POLL_SECONDS=60 poll pod_lists followers "${REMOTE_ACTOR}"; then
      B_OK=true
      record remote-follows-pod true "$(jq -cn --arg a "${POD_ACCT}" '{remoteIdOfPod:$a}')"
    else
      remote_follows=false; r_follows_pod >/dev/null 2>&1 && remote_follows=true
      record remote-follows-pod false "$(jq -cn --arg a "${POD_ACCT}" --arg out "${follow_out}" --argjson rf "${remote_follows}" --argjson f "$(pod followers "${POD_ACTOR}")" --argjson k "$(key_evidence)" '{remoteIdOfPod:$a, followCall:$out, remoteRecordsFollow:$rf, podFollowers:$f, podKeyLookup:$k}')"
    fi
  fi
fi

# --- 3. A followers-only post reaches the follower.
C_OK=false
if ! applicable followers-only-reaches-follower; then
  na followers-only-reaches-follower "${NA[followers-only-reaches-follower]}"
elif [ "${B_OK}" != true ]; then
  not_tested followers-only-reaches-follower "remote-follows-pod did not pass, so the remote account is not a follower"
else
  FONLY=$(pod_note "$(jq -cn --arg f "${FOLLOWERS}" '{to:[$f], cc:[]}')" "Followers only $(marker fonly)" | jfield .objectId)
  if [ -n "${FONLY}" ] && poll r_has "${FONLY}"; then
    C_OK=true
    record followers-only-reaches-follower true "$(jq -cn --arg id "${FONLY}" '{object:$id}')"
  else
    record followers-only-reaches-follower false "$(jq -cn --arg id "${FONLY}" '{object:$id, storedByRemote:false}')"
  fi
fi

# --- 4. A new public post: its replies and context answer before any reply.
ROOT=$(pod_note "$(jq -cn --arg f "${FOLLOWERS}" --arg p "${AS_PUBLIC}" --arg r "${REMOTE_ACTOR}" '{to:[$p,$r], cc:[$f]}')" "Thread root $(marker root)" | jfield .objectId)
ROOT_DOC=$(pod object "${ROOT}")
REPLIES=$(printf '%s' "${ROOT_DOC}" | jq -r '.body.replies | if type == "object" then .id else . end // empty')
CONTEXT=$(printf '%s' "${ROOT_DOC}" | jq -r '.body.context | if type == "object" then .id else . end // empty')
fresh_replies=$( [ -n "${REPLIES}" ] && pod collection "${REPLIES}" || echo '{"ok":false}')
fresh_context=$( [ -n "${CONTEXT}" ] && pod collection "${CONTEXT}" || echo '{"ok":false}')
if printf '%s' "${fresh_replies}" | jq -e '.ok == true and (.items | length) == 0' >/dev/null \
  && printf '%s' "${fresh_context}" | jq -e --arg root "${ROOT}" --arg a "${POD_ACTOR}" '.ok == true and (.items | index($root)) != null and .attributedTo == $a' >/dev/null; then
  record remote-reads-fresh-collections true "$(jq -cn --argjson r "${fresh_replies}" --argjson c "${fresh_context}" '{replies:$r, context:$c}')"
else
  record remote-reads-fresh-collections false "$(jq -cn --arg root "${ROOT}" --argjson r "${fresh_replies}" --argjson c "${fresh_context}" '{root:$root, replies:$r, context:$c}')"
fi

# --- 5. A remote reply to that post lands in its replies and its context.
R1=""; R1_ID=""; ROOT_REMOTE_ID=""
if ! applicable remote-reply-in-replies; then
  na remote-reply-in-replies "${NA[remote-reply-in-replies]}"
else
  [ -n "${ROOT}" ] && ROOT_REMOTE_ID=$(POLL_SECONDS=90 poll_value r_object_id "${ROOT}")
  WATCH_PID=""
  if [ -n "${ROOT_REMOTE_ID}" ]; then
    m=$(marker reply); inbox_watch_start "${m}"
    reply=$(r_reply "Reply from ${TARGET} ${m}" "${ROOT_REMOTE_ID}" "${ROOT_REMOTE_ID}" || true)
    R1=$(printf '%s' "${reply}" | jfield .uri); R1_ID=$(printf '%s' "${reply}" | jfield .id)
  fi
  if [ -n "${R1}" ] && POLL_SECONDS="${REPLY_WAIT}" poll in_collection "${REPLIES}" "${R1}" && POLL_SECONDS=60 poll in_collection "${CONTEXT}" "${R1}"; then
    [ -n "${WATCH_PID}" ] && inbox_watch_stop
    record remote-reply-in-replies true "$(jq -cn --arg r "${R1}" '{reply:$r}')"
  else
    inbox=null; [ -n "${WATCH_PID}" ] && inbox=$(inbox_watch_result)
    record remote-reply-in-replies false "$(jq -cn --arg r "${R1}" --arg rid "${ROOT_REMOTE_ID}" --argjson inbox "${inbox}" --argjson rv "$( [ -n "${R1}" ] && remote_view "${R1}" || echo null)" --argjson rep "$(pod collection "${REPLIES:-https://invalid.invalid/}" || echo null)" --argjson ctx "$(pod collection "${CONTEXT:-https://invalid.invalid/}" || echo null)" --argjson root "$( [ -z "${ROOT_REMOTE_ID}" ] && remote_view "${ROOT}" || echo null)" '{reply:$r, remoteRootId:$rid, podInbox:$inbox, remoteServes:$rv, replies:$rep, context:$ctx} + (if $rid == "" then {rootNeverStoredByRemote:true, rootAsPodServes:$root} else {} end)')"
  fi
fi

# --- 6. A reply to that reply lands in the root's context.
if ! applicable remote-reply-to-reply-in-context; then
  na remote-reply-to-reply-in-context "${NA[remote-reply-to-reply-in-context]}"
elif [ -z "${R1_ID}" ]; then
  not_tested remote-reply-to-reply-in-context "the remote server made no first reply to answer (remote-reply-in-replies)"
else
  m=$(marker deep); inbox_watch_start "${m}"
  R2=$(r_reply "Reply to the reply ${m}" "${R1_ID}" "${ROOT_REMOTE_ID}" | jfield .uri)
  if [ -n "${R2}" ] && POLL_SECONDS="${REPLY_WAIT}" poll in_collection "${CONTEXT}" "${R2}"; then
    inbox_watch_stop
    record remote-reply-to-reply-in-context true "$(jq -cn --arg r "${R2}" --argjson c "$(pod collection "${CONTEXT}")" '{reply:$r, context:$c}')"
  else
    inbox=$(inbox_watch_result)
    record remote-reply-to-reply-in-context false "$(jq -cn --arg r "${R2}" --argjson inbox "${inbox}" --argjson rv "$( [ -n "${R2}" ] && remote_view "${R2}" || echo null)" --argjson c "$(pod collection "${CONTEXT:-https://invalid.invalid/}" || echo null)" --argjson rel "$(remote_relationship)" '{reply:$r, podInbox:$inbox, remoteServes:$rv, context:$c, remoteRelationshipToPod:$rel}')"
  fi
fi

# --- 7. The Pod replies to a remote post, and the remote server threads it.
if ! applicable pod-reply-threads-remotely; then
  na pod-reply-threads-remotely "${NA[pod-reply-threads-remotely]}"
else
  remote_root=$(r_post "Remote thread root $(marker rroot)")
  S=$(printf '%s' "${remote_root}" | jfield .uri); S_ID=$(printf '%s' "${remote_root}" | jfield .id)
  POD_REPLY=""
  if [ -n "${S}" ] && uri_ok "${S}"; then
    sleep 5
    # Addressed like a Mastodon reply: public, to the author (PeerTube: its account and channel).
    to=$(jq -cn --arg p "${AS_PUBLIC}" --arg r "${REMOTE_ACTOR}" '[$p,$r]')
    [ "${TARGET}" = peertube ] && to=$(jq -cn --arg p "${AS_PUBLIC}" --arg r "${REMOTE_ACTOR}" --arg a "${REMOTE_BASE}/accounts/${USERNAME}" '[$p,$r,$a]')
    POD_REPLY=$(pod_note "$(jq -cn --arg f "${FOLLOWERS}" --argjson to "${to}" '{to:$to, cc:[$f]}')" "Pod reply $(marker preply)" "${S}" | jfield .objectId)
  fi
  if [ -n "${POD_REPLY}" ] && poll r_threaded "${S_ID}" "${S}" "${POD_REPLY}"; then
    record pod-reply-threads-remotely true "$(jq -cn --arg s "${S}" --arg r "${POD_REPLY}" --argjson doc "$(pod object "${POD_REPLY}" | jq '.body | {inReplyTo, context}')" '{remoteRoot:$s, podReply:$r, podReplyFields:$doc}')"
  else
    record pod-reply-threads-remotely false "$(jq -cn --arg s "${S}" --arg r "${POD_REPLY}" --argjson st "$( [ -n "${POD_REPLY}" ] && remote_state "${POD_REPLY}" || echo null)" '{remoteRoot:$s, podReply:$r, remote:$st}')"
  fi
fi

# --- 8. The remote account unfollows the Pod; the Pod drops it from its followers.
if ! applicable remote-unfollow-removes-follower; then
  na remote-unfollow-removes-follower "${NA[remote-unfollow-removes-follower]}"
elif [ "${B_OK}" != true ]; then
  not_tested remote-unfollow-removes-follower "the Pod never listed the remote account as a follower (remote-follows-pod), so its absence would prove nothing"
else
  unfollow_out=$(r_unfollow_pod 2>&1 | tail -c 600)
  if POLL_SECONDS=120 poll pod_lacks followers "${REMOTE_ACTOR}"; then
    record remote-unfollow-removes-follower true
  else
    record remote-unfollow-removes-follower false "$(jq -cn --arg out "${unfollow_out}" --argjson f "$(pod followers "${POD_ACTOR}")" '{unfollowCall:$out, podFollowers:$f}')"
  fi
fi

# --- 9. A later followers-only post doesn't reach it. A direct post sent after it
#        shows when delivery has caught up.
if ! applicable followers-only-stops-after-unfollow; then
  na followers-only-stops-after-unfollow "${NA[followers-only-stops-after-unfollow]}"
elif [ "${C_OK}" != true ]; then
  not_tested followers-only-stops-after-unfollow "followers-only-reaches-follower did not pass, so a missing post would prove nothing"
elif [ "${TARGET}" = pixelfed ]; then
  # Pixelfed drops a post that is not a reply from an account no one on the
  # instance follows (Inbox::handleNoteCreate returns when the author has no
  # local followers), and it stores a reply only by fetching it, which a
  # followers-only post refuses after the unfollow: a missing post can't show
  # that the Pod stopped delivering.
  not_tested followers-only-stops-after-unfollow "Pixelfed discards any post from an account it no longer follows (Inbox::handleNoteCreate), so the database can't show whether the Pod still delivered"
else
  LEAK=$(pod_note "$(jq -cn --arg f "${FOLLOWERS}" '{to:[$f], cc:[]}')" "Followers only after unfollow $(marker leak)" | jfield .objectId)
  # The control is a public post that mentions the remote account, which it
  # still receives after unfollowing. The Mention tag matters: GoToSocial keeps
  # a post from an account its user doesn't follow only when the post mentions
  # or answers that user, so addressing alone is not enough.
  mention=$(jq -cn --arg r "${REMOTE_ACTOR}" --arg n "@${USERNAME}@${REMOTE_BASE#*://}" '[{type:"Mention", href:$r, name:$n}]')
  CONTROL=$(pod_note "$(jq -cn --arg p "${AS_PUBLIC}" --arg r "${REMOTE_ACTOR}" --argjson t "${mention}" '{to:[$p,$r], cc:[], tag:$t}')" "@${USERNAME} Public after unfollow $(marker ctrl)" | jfield .objectId)
  if [ -n "${CONTROL}" ] && poll r_has "${CONTROL}"; then
    sleep 15
    if [ -n "${LEAK}" ] && ! r_has "${LEAK}"; then
      record followers-only-stops-after-unfollow true "$(jq -cn --arg l "${LEAK}" --arg c "${CONTROL}" '{notDelivered:$l, controlDelivered:$c}')"
    else
      record followers-only-stops-after-unfollow false "$(jq -cn --arg l "${LEAK}" '{delivered:$l}')"
    fi
  else
    record followers-only-stops-after-unfollow false "$(jq -cn --arg c "${CONTROL}" '{error:"the control post addressed to the remote account never arrived", control:$c}')"
  fi
fi

# --- 10. The Pod unfollows the remote account; the remote server drops the follow.
if [ "${A_OK}" != true ]; then
  not_tested pod-unfollow-reaches-remote "the Pod never listed the remote account in its Following (pod-following-lists-remote), so its absence would prove nothing"
elif ! [ "${FOLLOW_ROWS_BEFORE:-x}" -ge 1 ] 2>/dev/null; then
  record pod-unfollow-reaches-remote false "$(jq -cn --arg n "${FOLLOW_ROWS_BEFORE}" '{error:"the remote server held no follow by the Pod before the Undo", remoteFollowRows:$n}')"
else
  # The Undo carries the Follow it undoes, as the Pod's own frontend posts its
  # Undos (an embedded object) and as Mastodon sends them.
  undo=$(jq -cn --arg f "${FOLLOW_ID}" --arg a "${POD_ACTOR}" --arg o "${FOLLOW_TARGET}" --arg r "${REMOTE_ACTOR}" \
    '{type:"Undo", object:{id:$f, type:"Follow", actor:$a, object:$o}, to:[$r]}')
  pod outbox "${POD_ACTOR}" "${POD_DATASET}" "${undo}" >/dev/null || true
  remote_dropped() { [ "$(remote_follow_rows 2>/dev/null | tr -d '[:space:]')" = 0 ]; }
  if POLL_SECONDS=120 poll remote_dropped && POLL_SECONDS=60 poll pod_lacks following "${REMOTE_ACTOR}"; then
    record pod-unfollow-reaches-remote true "$(jq -cn --arg n "${FOLLOW_ROWS_BEFORE}" '{remoteFollowRowsBefore:($n|tonumber), remoteFollowRowsAfter:0}')"
  else
    record pod-unfollow-reaches-remote false "$(jq -cn --arg b "${FOLLOW_ROWS_BEFORE}" --arg a "$(remote_follow_rows 2>/dev/null | tr -d '[:space:]')" --argjson f "$(pod following "${POD_ACTOR}")" '{remoteFollowRowsBefore:$b, remoteFollowRowsAfter:$a, podFollowing:$f}')"
  fi
fi

passed=$(jq -s '[.[] | select(.ok == true)] | length' "${RESULTS}")
failed=$(jq -s '[.[] | select(.ok == false)] | length' "${RESULTS}")
skipped=$(jq -s '[.[] | select(.ok == null)] | length' "${RESULTS}")
jq -cn --arg t "${TARGET}" --argjson p "${passed}" --argjson f "${failed}" --argjson s "${skipped}" '{summary:true, target:$t, passed:$p, failed:$f, notApplicableOrNotTested:$s, ok:($f == 0)}'
[ "${failed}" -eq 0 ]
