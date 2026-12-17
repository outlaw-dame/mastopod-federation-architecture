#!/usr/bin/env bash
# Cross-server proof of follows, unfollows, followers-only delivery and reply
# threads between a real ActivityPods Pod and a real Mastodon or Akkoma.
# Run after activitypub-federation-follow-proof.js has made the Pod follow
# <target>'s interop account and assert-real-follow-accepted.sh has seen it.
#
# Cases, in order (each prints one JSON line; all run, the exit code says
# whether every one passed):
#   pod-following-lists-remote      the Pod's Following has the remote account (its Accept landed)
#   remote-follows-pod              the remote account follows the Pod, the Pod accepts and lists it
#   followers-only-reaches-follower a followers-only Pod post is stored by the remote server
#   remote-reads-fresh-collections  a new post's replies and context answer over HTTPS before any reply
#   remote-reply-in-replies         a remote reply lands in the post's replies and context
#   remote-reply-to-reply-in-context a reply to that reply lands in the root's context
#   pod-reply-threads-remotely      the Pod's reply to a remote post is a descendant there
#   remote-unfollow-removes-follower the remote unfollow takes it out of the Pod's followers
#   followers-only-stops-after-unfollow a later followers-only post does not reach it
#   pod-unfollow-reaches-remote     the Pod's Undo Follow ends the follow on both sides
#
# Usage, from activitypods/pod-provider/backend:
#   prove-follows-and-threads.sh <mastodon|akkoma> <pod-actor> <pod-dataset> <follow-activity-id> <remote-username>
set -uo pipefail

TARGET="${1:?target}"
POD_ACTOR="${2:?pod actor uri}"
POD_DATASET="${3:?pod dataset}"
FOLLOW_ID="${4:?follow activity id}"
USERNAME="${5:?remote username}"
WORKSPACE="${GITHUB_WORKSPACE:?GITHUB_WORKSPACE}"
AP_DIR="${WORKSPACE}/fedify-sidecar/interop/ap"
EXCHANGE="${AP_DIR}/scripts/pod-exchange.cjs"
CA="${AP_DIR}/runtime/certs/rootCA.crt"
WAIT="${AP_INTEROP_THREAD_WAIT_SECONDS:-180}"
RESULTS="${AP_INTEROP_THREAD_RESULTS:-/tmp/ap-threads-results.jsonl}"
AS_PUBLIC='https://www.w3.org/ns/activitystreams#Public'
: > "${RESULTS}"

fail() { echo "prove-follows-and-threads: $*" >&2; exit 2; }
case "${TARGET}" in mastodon|akkoma) ;; *) fail "target must be mastodon or akkoma" ;; esac
for value in "${POD_ACTOR}" "${FOLLOW_ID}"; do
  case "${value}" in https://*) ;; *) fail "pod URIs must be https" ;; esac
  case "${value}" in *"'"*|*'"'*|*' '*|*'\'*) fail "pod URIs have unsupported characters" ;; esac
done
printf '%s\n' "${POD_DATASET}" | LC_ALL=C grep -Eq '^[A-Za-z0-9_.-]{1,64}$' || fail "unsupported dataset"
printf '%s\n' "${USERNAME}" | LC_ALL=C grep -Eq '^[a-z0-9_]{1,32}$' || fail "unsupported username"
REMOTE_BASE="https://${TARGET}"
# The remote account's ActivityPub id, as its own server publishes it. Mastodon
# serves https://mastodon/ap/users/<number>, not /users/<name>, so it is read
# from WebFinger's self link rather than built here.
REMOTE_ACTOR=$(curl -fsS --cacert "${CA}" -H 'Accept: application/jrd+json' \
  "${REMOTE_BASE}/.well-known/webfinger?resource=acct:${USERNAME}@${TARGET}" \
  | jq -r '[.links[]? | select(.rel == "self" and ((.type // "") | test("activity\\+json|ld\\+json")))][0].href // empty') || true
case "${REMOTE_ACTOR}" in
  "${REMOTE_BASE}/"*) ;;
  *) fail "could not read ${USERNAME}@${TARGET}'s ActivityPub id from WebFinger" ;;
esac
case "${REMOTE_ACTOR}" in *"'"*|*'"'*|*' '*|*'\'*) fail "remote actor id has unsupported characters" ;; esac
echo "remote actor: ${REMOTE_ACTOR}"

compose() { (cd "${WORKSPACE}" && docker compose -f "${COMPOSE_FILE:?COMPOSE_FILE}" --profile "${TARGET}" "$@"); }
marker() { printf 'apthread%s%s' "$1" "$(openssl rand -hex 6)"; }
pod() { node "${EXCHANGE}" "$@"; }
jfield() { jq -r "$1 // empty"; }

record() { # case ok detail-json
  local line detail="${3:-}"
  [ -n "${detail}" ] || detail='{}'
  line=$(jq -cn --arg case "$1" --argjson ok "$2" --argjson detail "${detail}" --arg target "${TARGET}" \
    '{case:$case, target:$target, ok:$ok, detail:$detail}')
  printf '%s\n' "${line}" | tee -a "${RESULTS}"
}

# Runs "$@" every 3 s until it succeeds or WAIT runs out.
poll() {
  local deadline=$(( $(date +%s) + ${POLL_SECONDS:-${WAIT}} ))
  while [ "$(date +%s)" -lt "${deadline}" ]; do
    "$@" >/dev/null 2>&1 && return 0
    sleep 3
  done
  return 1
}

# --- the remote server -------------------------------------------------------

remote_sql() {
  case "${TARGET}" in
    mastodon) compose exec -T mastodon-db /bin/sh -lc "PGPASSWORD=postgres psql -U postgres -d mastodon_production -tAc \"$1\"" ;;
    akkoma) compose exec -T akkoma-db /bin/sh -lc "PGPASSWORD=postgres psql -U postgres -d akkoma -tAc \"$1\"" ;;
  esac
}

# Whether the remote server stored the object with this id, by its own database.
remote_has() {
  local n
  case "${TARGET}" in
    mastodon) n=$(remote_sql "select count(*) from statuses where uri='$1'") ;;
    akkoma) n=$(remote_sql "select count(*) from objects where data->>'id'='$1'") ;;
  esac
  n=$(printf '%s' "${n}" | tr -d '[:space:]')
  [ "${n:-0}" -ge 1 ]
}

remote_token() {
  case "${TARGET}" in
    mastodon)
      compose exec -T -e AP_USER="${USERNAME}" mastodon-web-app bin/rails runner '
        account = Account.find_local(ENV.fetch("AP_USER")) || raise("no local account")
        app = Doorkeeper::Application.create!(name: "thread-proof-#{SecureRandom.hex(4)}", redirect_uri: "urn:ietf:wg:oauth:2.0:oob", scopes: "read write follow")
        token = Doorkeeper::AccessToken.create!(application: app, resource_owner_id: account.user.id, scopes: "read write follow")
        puts "AP_TOKEN=#{token.token}"
      ' 2>/dev/null | sed -n 's/^AP_TOKEN=//p' | tail -n 1
      ;;
    akkoma)
      local app id secret
      app=$(curl -fsS --cacert "${CA}" -X POST "${REMOTE_BASE}/api/v1/apps" \
        --data-urlencode "client_name=thread-proof-$(openssl rand -hex 4)" \
        --data-urlencode 'redirect_uris=urn:ietf:wg:oauth:2.0:oob' --data-urlencode 'scopes=read write follow') || return 1
      id=$(printf '%s' "${app}" | jfield .client_id); secret=$(printf '%s' "${app}" | jfield .client_secret)
      curl -fsS --cacert "${CA}" -X POST "${REMOTE_BASE}/oauth/token" \
        --data-urlencode grant_type=password --data-urlencode "username=${USERNAME}" \
        --data-urlencode "password=${AP_INTEROP_AKKOMA_PASSWORD:-InteropPassword!123}" \
        --data-urlencode "client_id=${id}" --data-urlencode "client_secret=${secret}" \
        --data-urlencode 'scope=read write follow' | jfield .access_token
      ;;
  esac
}

api() { # method path [curl args...]
  local method="$1" path="$2"; shift 2
  curl -fsS --cacert "${CA}" -X "${method}" -H "Authorization: Bearer ${TOKEN}" "${REMOTE_BASE}${path}" "$@"
}

# The remote server's id for an account or status, resolving it from its origin.
remote_account_id() {
  api GET "/api/v2/search?type=accounts&resolve=true&q=$(jq -rn --arg v "$1" '$v|@uri')" \
    | jq -r --arg uri "$1" '[.accounts[] | select(.url == $uri or .uri == $uri)][0].id // .accounts[0].id // empty'
}
remote_status_id() {
  api GET "/api/v2/search?type=statuses&resolve=true&q=$(jq -rn --arg v "$1" '$v|@uri')" \
    | jq -r --arg uri "$1" '[.statuses[] | select(.uri == $uri or .url == $uri)][0].id // empty'
}
relationship() { api GET "/api/v1/accounts/relationships?id%5B%5D=$1" | jq -c '.[0]'; }
remote_post() { # text [in_reply_to_id]
  if [ -n "${2:-}" ]; then
    api POST /api/v1/statuses --data-urlencode "status=$1" --data-urlencode visibility=public --data-urlencode "in_reply_to_id=$2"
  else
    api POST /api/v1/statuses --data-urlencode "status=$1" --data-urlencode visibility=public
  fi
}

# --- the Pod -----------------------------------------------------------------

pod_lists() { # following|followers uri
  pod "$1" "${POD_ACTOR}" | jq -e --arg v "$2" --arg k "$1" '.readable == true and (.[$k] | index($v)) != null'
}
pod_lacks() {
  pod "$1" "${POD_ACTOR}" | jq -e --arg v "$2" --arg k "$1" '.readable == true and (.[$k] | index($v)) == null'
}
in_collection() { pod collection "$1" | jq -e --arg v "$2" '.ok == true and (.items | index($v)) != null'; }

pod_note() { # addressing-json content [inReplyTo]
  local activity
  activity=$(jq -cn --argjson a "$1" --arg c "$2" --arg actor "${POD_ACTOR}" --arg r "${3:-}" '
    {type:"Create", to:$a.to, cc:$a.cc,
     object:({type:"Note", attributedTo:$actor, content:$c, to:$a.to, cc:$a.cc} + (if $r == "" then {} else {inReplyTo:$r} end))}')
  pod outbox "${POD_ACTOR}" "${POD_DATASET}" "${activity}"
}

FOLLOWERS=$(pod object "${POD_ACTOR}" | jq -r '.body.followers // empty')
[ -n "${FOLLOWERS}" ] || fail "the Pod actor has no followers collection"
TOKEN=$(remote_token)
[ -n "${TOKEN}" ] || fail "could not get an API token on ${TARGET}"
echo "::add-mask::${TOKEN}"

# 1. The Pod followed the remote account before this script; its Accept must reach the Pod's Following.
if POLL_SECONDS=120 poll pod_lists following "${REMOTE_ACTOR}"; then
  record pod-following-lists-remote true
else
  record pod-following-lists-remote false "$(pod following "${POD_ACTOR}")"
fi

# 2. The remote account follows the Pod, and the Pod accepts.
POD_ACCT=$(remote_account_id "${POD_ACTOR}")
if [ -z "${POD_ACCT}" ]; then
  record remote-follows-pod false '{"error":"the remote server could not resolve the Pod actor"}'
else
  api POST "/api/v1/accounts/${POD_ACCT}/follow" >/dev/null || true
  accepted() { relationship "${POD_ACCT}" | jq -e '.following == true'; }
  if POLL_SECONDS=120 poll accepted && POLL_SECONDS=60 poll pod_lists followers "${REMOTE_ACTOR}"; then
    record remote-follows-pod true "$(jq -cn --argjson r "$(relationship "${POD_ACCT}")" '{relationship:$r}')"
  else
    record remote-follows-pod false "$(jq -cn --argjson r "$(relationship "${POD_ACCT}" || echo null)" --argjson f "$(pod followers "${POD_ACTOR}")" '{relationship:$r, podFollowers:$f}')"
  fi
fi

# 3. A followers-only post reaches the follower.
m=$(marker fonly)
FONLY=$(pod_note "$(jq -cn --arg f "${FOLLOWERS}" '{to:[$f], cc:[]}')" "Followers only ${m}" | jfield .objectId)
if [ -n "${FONLY}" ] && poll remote_has "${FONLY}"; then
  record followers-only-reaches-follower true "$(jq -cn --arg id "${FONLY}" '{object:$id}')"
else
  record followers-only-reaches-follower false "$(jq -cn --arg id "${FONLY}" '{object:$id}')"
fi

# 4. A new public post: its replies and context answer before any reply.
m=$(marker root)
ROOT=$(pod_note "$(jq -cn --arg f "${FOLLOWERS}" --arg p "${AS_PUBLIC}" --arg r "${REMOTE_ACTOR}" '{to:[$p,$r], cc:[$f]}')" "Thread root ${m}" | jfield .objectId)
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

# 5. A remote reply to that post lands in its replies and its context.
ROOT_REMOTE_ID=""
for _ in $(seq 1 20); do ROOT_REMOTE_ID=$(remote_status_id "${ROOT}" || true); [ -n "${ROOT_REMOTE_ID}" ] && break; sleep 3; done
R1=""; R1_ID=""
if [ -n "${ROOT_REMOTE_ID}" ]; then
  reply=$(remote_post "Reply from ${TARGET} $(marker reply)" "${ROOT_REMOTE_ID}" || true)
  R1=$(printf '%s' "${reply}" | jfield .uri); R1_ID=$(printf '%s' "${reply}" | jfield .id)
fi
if [ -n "${R1}" ] && poll in_collection "${REPLIES}" "${R1}" && POLL_SECONDS=60 poll in_collection "${CONTEXT}" "${R1}"; then
  record remote-reply-in-replies true "$(jq -cn --arg r "${R1}" '{reply:$r}')"
else
  record remote-reply-in-replies false "$(jq -cn --arg r "${R1}" --arg rid "${ROOT_REMOTE_ID}" --argjson rep "$(pod collection "${REPLIES:-https://invalid.invalid/}" || echo null)" --argjson ctx "$(pod collection "${CONTEXT:-https://invalid.invalid/}" || echo null)" '{reply:$r, remoteRootId:$rid, replies:$rep, context:$ctx}')"
fi

# 6. A reply to that reply lands in the root's context.
R2=""
if [ -n "${R1_ID}" ]; then
  R2=$(remote_post "Reply to the reply $(marker deep)" "${R1_ID}" | jfield .uri)
fi
if [ -n "${R2}" ] && poll in_collection "${CONTEXT}" "${R2}"; then
  record remote-reply-to-reply-in-context true "$(jq -cn --arg r "${R2}" --argjson c "$(pod collection "${CONTEXT}")" '{reply:$r, context:$c}')"
else
  record remote-reply-to-reply-in-context false "$(jq -cn --arg r "${R2}" --argjson c "$(pod collection "${CONTEXT:-https://invalid.invalid/}" || echo null)" '{reply:$r, context:$c}')"
fi

# 7. The Pod replies to a remote post, and the remote server threads it.
remote_root=$(remote_post "Remote thread root $(marker rroot)")
S=$(printf '%s' "${remote_root}" | jfield .uri); S_ID=$(printf '%s' "${remote_root}" | jfield .id)
POD_REPLY=""
if [ -n "${S}" ]; then
  sleep 5
  POD_REPLY=$(pod_note "$(jq -cn --arg f "${FOLLOWERS}" --arg p "${AS_PUBLIC}" --arg r "${REMOTE_ACTOR}" '{to:[$p,$r], cc:[$f]}')" "Pod reply $(marker preply)" "${S}" | jfield .objectId)
fi
descendant() { api GET "/api/v1/statuses/${S_ID}/context" | jq -e --arg u "${POD_REPLY}" '[.descendants[].uri] | index($u) != null'; }
if [ -n "${POD_REPLY}" ] && poll descendant; then
  record pod-reply-threads-remotely true "$(jq -cn --arg s "${S}" --arg r "${POD_REPLY}" --argjson doc "$(pod object "${POD_REPLY}" | jq '.body | {inReplyTo, context}')" '{remoteRoot:$s, podReply:$r, podReplyFields:$doc}')"
else
  record pod-reply-threads-remotely false "$(jq -cn --arg s "${S}" --arg r "${POD_REPLY}" --argjson ctx "$(api GET "/api/v1/statuses/${S_ID:-0}/context" || echo null)" '{remoteRoot:$s, podReply:$r, remoteContext:$ctx}')"
fi

# 8. The remote account unfollows the Pod; the Pod drops it from its followers.
if [ -n "${POD_ACCT}" ]; then
  api POST "/api/v1/accounts/${POD_ACCT}/unfollow" >/dev/null || true
  if POLL_SECONDS=120 poll pod_lacks followers "${REMOTE_ACTOR}"; then
    record remote-unfollow-removes-follower true
  else
    record remote-unfollow-removes-follower false "$(pod followers "${POD_ACTOR}")"
  fi
else
  record remote-unfollow-removes-follower false '{"error":"no remote follow to undo"}'
fi

# 9. A later followers-only post doesn't reach it. A direct post sent after it
#    shows when delivery has caught up.
LEAK=$(pod_note "$(jq -cn --arg f "${FOLLOWERS}" '{to:[$f], cc:[]}')" "Followers only after unfollow $(marker leak)" | jfield .objectId)
CONTROL=$(pod_note "$(jq -cn --arg r "${REMOTE_ACTOR}" '{to:[$r], cc:[]}')" "Direct after unfollow $(marker ctrl)" | jfield .objectId)
if [ -n "${CONTROL}" ] && poll remote_has "${CONTROL}"; then
  sleep 15
  if [ -n "${LEAK}" ] && ! remote_has "${LEAK}"; then
    record followers-only-stops-after-unfollow true "$(jq -cn --arg l "${LEAK}" --arg c "${CONTROL}" '{notDelivered:$l, controlDelivered:$c}')"
  else
    record followers-only-stops-after-unfollow false "$(jq -cn --arg l "${LEAK}" '{delivered:$l}')"
  fi
else
  record followers-only-stops-after-unfollow false "$(jq -cn --arg c "${CONTROL}" '{error:"the direct control post never arrived", control:$c}')"
fi

# 10. The Pod unfollows the remote account.
undo=$(jq -cn --arg f "${FOLLOW_ID}" --arg r "${REMOTE_ACTOR}" '{type:"Undo", object:$f, to:[$r]}')
pod outbox "${POD_ACTOR}" "${POD_DATASET}" "${undo}" >/dev/null || true
unfollowed() { relationship "${POD_ACCT}" | jq -e '.followed_by == false'; }
if [ -n "${POD_ACCT}" ] && POLL_SECONDS=120 poll unfollowed && POLL_SECONDS=60 poll pod_lacks following "${REMOTE_ACTOR}"; then
  record pod-unfollow-reaches-remote true
else
  record pod-unfollow-reaches-remote false "$(jq -cn --argjson r "$(relationship "${POD_ACCT:-0}" || echo null)" --argjson f "$(pod following "${POD_ACTOR}")" '{relationship:$r, podFollowing:$f}')"
fi

passed=$(jq -s '[.[] | select(.ok)] | length' "${RESULTS}")
total=$(jq -s 'length' "${RESULTS}")
jq -cn --arg t "${TARGET}" --argjson p "${passed}" --argjson n "${total}" '{summary:true, target:$t, passed:$p, total:$n, ok:($p == $n)}'
[ "${passed}" -eq "${total}" ]
