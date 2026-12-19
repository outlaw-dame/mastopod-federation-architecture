#!/bin/sh
# The other direction of the real-server federation proof, run after a Pod has
# followed <target>'s interop account (assert-real-follow-accepted.sh):
#
#   wafrn        a WAFRN post reaches the Pod; WAFRN's user follows the Pod and
#                the Pod accepts; a Pod post reaches WAFRN.
#   peertube     a new video on the followed channel reaches the Pod (PeerTube shares
#                it with channel followers as an Announce); a Pod reply
#                to it is stored as a PeerTube comment. (PeerTube users can only
#                follow channels, so they can't follow a Pod.)
#   writefreely  a new blog post reaches the Pod. (WriteFreely blogs can't follow
#                anyone and keep no replies.)
#
# Usage, from activitypods/pod-provider/backend:
#   exchange-real-posts.sh <target> <mode> <pod-actor-uri> <pod-dataset> <local-username>
# Prints one JSON line per proven step and a final summary line; exits non-zero
# on the first step that isn't proven.
set -eu

TARGET="${1:?target}"
MODE="${2:?mode}"
POD_ACTOR="${3:?pod actor uri}"
POD_DATASET="${4:?pod dataset}"
USERNAME="${5:?local username}"
WORKSPACE="${GITHUB_WORKSPACE:?GITHUB_WORKSPACE}"
SCRIPT_DIR="${WORKSPACE}/fedify-sidecar/interop/ap/scripts"
EXCHANGE="${SCRIPT_DIR}/pod-exchange.cjs"
WAIT_SECONDS="${AP_INTEROP_EXCHANGE_WAIT_SECONDS:-180}"

fail() { echo "exchange-real-posts: $*" >&2; exit 1; }

case "${MODE}" in native|external) ;; *) fail "mode must be native or external" ;; esac
printf '%s\n' "${USERNAME}" | LC_ALL=C grep -Eq '^[a-z0-9_]{1,32}$' || fail "unsupported username"
printf '%s\n' "${POD_DATASET}" | LC_ALL=C grep -Eq '^[A-Za-z0-9_.-]{1,64}$' || fail "unsupported dataset"
case "${POD_ACTOR}" in https://*) ;; *) fail "pod actor must be https" ;; esac
case "${POD_ACTOR}" in *"'"*|*'"'*|*' '*) fail "pod actor has unsupported characters" ;; esac

compose() {
  (cd "${WORKSPACE}" && docker compose -f "${COMPOSE_FILE:?COMPOSE_FILE}" -f "${TARGET_COMPOSE_OVERLAY:?TARGET_COMPOSE_OVERLAY}" "$@")
}

marker() { printf 'apinterop%s%s' "$1" "$(openssl rand -hex 8)"; }

# Polls a remote SQL count until it reaches 1 or the wait runs out.
await_count() {
  label="$1"; shift
  deadline=$(( $(date +%s) + WAIT_SECONDS ))
  count=0
  while [ "$(date +%s)" -lt "${deadline}" ]; do
    count=$("$@" 2>/dev/null | tr -d '[:space:]' || true)
    case "${count}" in ''|*[!0-9]*) count=0 ;; esac
    [ "${count}" -ge 1 ] && { printf '{"ok":true,"step":"%s","mode":"%s","count":%s}\n' "${label}" "${MODE}" "${count}"; return 0; }
    sleep 3
  done
  printf '{"ok":false,"step":"%s","mode":"%s","count":%s}\n' "${label}" "${MODE}" "${count}"
  return 1
}

# Starts the Pod-side inbox listener, runs the remote action once it listens,
# and returns the listener's verdict: pod_receives <remote actors> <marker> <command...>
pod_receives() {
  remote_actors="$1"; marker_value="$2"; shift 2
  ready="$(mktemp -u)"; out="$(mktemp)"
  node "${EXCHANGE}" await-inbox "${POD_ACTOR}" "${remote_actors}" "${marker_value}" "${WAIT_SECONDS}" "${ready}" "${out}.action" > "${out}" &
  listener=$!
  i=0
  while [ ! -f "${ready}" ] && kill -0 "${listener}" 2>/dev/null && [ "${i}" -lt 120 ]; do sleep 1; i=$((i + 1)); done
  [ -f "${ready}" ] || { wait "${listener}" || true; cat "${out}"; fail "the Pod inbox listener did not start"; }
  "$@" > "${out}.action" || { kill "${listener}" 2>/dev/null || true; cat "${out}.action" >&2; fail "the remote action failed"; }
  status=0; wait "${listener}" || status=$?
  cat "${out}"
  cp "${out}.action" "${EXCHANGE_ACTION_OUTPUT:-/tmp/ap-exchange-action.out}"
  rm -f "${ready}" "${out}" "${out}.action"
  return "${status}"
}

json_field() { node -e 'const v=JSON.parse(require("fs").readFileSync(0,"utf8"));const f=process.argv[1].split(".").reduce((o,k)=>o==null?o:o[k],v);process.stdout.write(f==null?"":String(f))' "$1"; }

# --- WAFRN -------------------------------------------------------------------

wafrn_sql() {
  compose exec -T wafrn-db psql -U wafrn -d wafrn -tAc "$1"
}

wafrn_api() {
  # $1 path, $2 JSON body, $3 optional bearer token
  compose exec -T -e AP_PATH="$1" -e AP_BODY="$2" -e AP_TOKEN="${3:-}" wafrn-backend node -e '
    const http = require("http");
    const body = process.env.AP_BODY;
    const headers = { host: "wafrn.test", "x-forwarded-proto": "https", "content-type": "application/json", "content-length": Buffer.byteLength(body) };
    if (process.env.AP_TOKEN) headers.authorization = "Bearer " + process.env.AP_TOKEN;
    const req = http.request({ host: "127.0.0.1", port: 9000, path: process.env.AP_PATH, method: "POST", headers }, res => {
      let text = ""; res.on("data", c => { text += c; });
      res.on("end", () => { if (res.statusCode >= 300) { console.error(res.statusCode + " " + text.slice(0, 400)); process.exit(1); } process.stdout.write(text); });
    });
    req.on("error", e => { console.error(e.message); process.exit(1); });
    req.end(body);
  '
}

wafrn_exchange() {
  remote_actor="https://wafrn.test/fediverse/blog/${USERNAME}"
  login=$(wafrn_api /api/login "{\"email\":\"${USERNAME}@wafrn.test\",\"password\":\"${WAFRN_ADMIN_PASSWORD:?WAFRN_ADMIN_PASSWORD}\"}")
  token=$(printf '%s' "${login}" | json_field token)
  [ -n "${token}" ] || fail "WAFRN login returned no token"

  # 1. A WAFRN post reaches the Pod that follows its author.
  m1=$(marker wafrnpost)
  pod_receives "${remote_actor}" "${m1}" wafrn_api /api/v3/createPost \
    "{\"content\":\"WAFRN to Pod ${m1}\",\"content_warning\":\"\",\"privacy\":0,\"tags\":\"\",\"medias\":[],\"mentionedUsers\":[]}" "${token}"

  # 2. WAFRN's user follows the Pod, through WAFRN's own follow service, and the Pod accepts.
  compose exec -T -w /app/packages/backend -e AP_POD_ACTOR="${POD_ACTOR}" wafrn-backend /bin/sh -c '
    pick() { find /app/packages/backend -name "$1" -not -path "*/node_modules/*" 2>/dev/null | grep "$2" | head -n 1 | sed "s/\.ts\$/.js/"; }
    cat > /app/packages/backend/ap-interop-follow.ts <<TS
import { User } from "$(pick index.ts /models/)"
import { completeEnvironment } from "$(pick backendOptions.ts /utils/)"
import { getRemoteActor } from "$(pick getRemoteActor.ts /activitypub/)"
import { follow } from "$(pick follow.ts /services/)"
const admin = await User.findOne({ where: { url: completeEnvironment.adminUser } })
const pod = await getRemoteActor(process.env.AP_POD_ACTOR as string, admin)
if (!admin || !pod || pod.remoteId !== process.env.AP_POD_ACTOR) {
  console.error("WAFRN could not load the Pod actor:", pod?.url, pod?.remoteId)
  process.exit(1)
}
const ok = await follow(admin.id, pod.id)
console.log(JSON.stringify({ wafrnFollowQueued: ok, podUserId: pod.id }))
process.exit(ok ? 0 : 1)
TS
    timeout 120 /app/node_modules/.bin/tsx ap-interop-follow.ts; status=$?
    rm -f /app/packages/backend/ap-interop-follow.ts
    exit ${status}
  '
  actor_sql=$(printf '%s' "${POD_ACTOR}" | sed "s/'/''/g")
  await_count wafrn-follow-accepted-by-pod wafrn_sql \
    "select count(*) from follows f join users follower on follower.id=f.\"followerId\" join users followed on followed.id=f.\"followedId\" where follower.url='${USERNAME}' and follower.\"remoteId\" is null and followed.\"remoteId\"='${actor_sql}' and f.accepted"
  node "${EXCHANGE}" followers "${POD_ACTOR}" > /tmp/ap-pod-followers.json
  cat /tmp/ap-pod-followers.json
  node -e 'const v=JSON.parse(require("fs").readFileSync("/tmp/ap-pod-followers.json","utf8")); if(v.readable && !v.followers.includes(process.argv[1])) { console.error("the Pod does not list WAFRN as a follower"); process.exit(1); }' "${remote_actor}"

  # 3. A Pod post reaches its WAFRN follower.
  m3=$(marker podpost)
  node "${EXCHANGE}" post "${POD_ACTOR}" "${POD_DATASET}" "Pod to WAFRN ${m3}"
  await_count pod-post-stored-by-wafrn wafrn_sql \
    "select count(*) from posts p join users u on u.id=p.\"userId\" where u.\"remoteId\"='${actor_sql}' and p.content like '%${m3}%'"
}

# --- PeerTube ----------------------------------------------------------------

peertube_exchange() {
  account_actor="https://peertube.test/accounts/${USERNAME}"
  channel_actor="https://peertube.test/video-channels/${USERNAME}_channel"
  m1=$(marker peertubevideo)
  # 1. A new video on the channel the Pod follows reaches the Pod.
  pod_receives "${account_actor},${channel_actor}" "${m1}" peertube_upload "${m1}"
  video=$(cat /tmp/ap-exchange-action.out)
  echo "${video}"
  video_url=$(printf '%s' "${video}" | json_field url)
  [ -n "${video_url}" ] || fail "PeerTube upload returned no video"
  video_id="${video_url}"

  # 2. A Pod reply to the video is stored as a PeerTube comment.
  m2=$(marker podreply)
  reply=$(node "${EXCHANGE}" post "${POD_ACTOR}" "${POD_DATASET}" "Pod reply ${m2}" "${video_id}" "${account_actor}" "${channel_actor}")
  echo "${reply}"
  note_sql=$(printf '%s' "${reply}" | json_field objectId | sed "s/'/''/g")
  await_count pod-reply-stored-as-peertube-comment compose exec -T peertube-db \
    psql -U peertube -d peertube -tAc "select count(*) from \"videoComment\" where url='${note_sql}'"
}

peertube_upload() {
  compose exec -T -e AP_USERNAME="${USERNAME}" -e AP_PASSWORD="${PEERTUBE_USER_PASSWORD:?PEERTUBE_USER_PASSWORD}" -e AP_MARKER="$1" \
    peertube-app /bin/sh -c '
      set -e
      ffmpeg -loglevel error -y -f lavfi -i testsrc=duration=2:size=128x72:rate=10 -pix_fmt yuv420p /tmp/ap-interop.mp4
      node - <<"NODE"
const http = require("http");
const fs = require("fs");
const call = (method, path, { body, form, token, multipart } = {}) => new Promise((resolve, reject) => {
  let payload; const headers = { host: "peertube.test", "x-forwarded-proto": "https" };
  if (form) { payload = Buffer.from(new URLSearchParams(form).toString()); headers["content-type"] = "application/x-www-form-urlencoded"; }
  else if (multipart) { payload = multipart.body; headers["content-type"] = "multipart/form-data; boundary=" + multipart.boundary; }
  else if (body) { payload = Buffer.from(JSON.stringify(body)); headers["content-type"] = "application/json"; }
  if (payload) headers["content-length"] = payload.length;
  if (token) headers.authorization = "Bearer " + token;
  const req = http.request({ host: "127.0.0.1", port: 9000, path, method, headers }, res => {
    let text = ""; res.on("data", c => { text += c; }); res.on("end", () => resolve({ status: res.statusCode, text }));
  });
  req.on("error", reject); if (payload) req.write(payload); req.end();
});
(async () => {
  const client = JSON.parse((await call("GET", "/api/v1/oauth-clients/local")).text);
  const login = await call("POST", "/api/v1/users/token", { form: { client_id: client.client_id, client_secret: client.client_secret, grant_type: "password", username: process.env.AP_USERNAME, password: process.env.AP_PASSWORD } });
  if (login.status !== 200) throw new Error("login " + login.status + " " + login.text);
  const token = JSON.parse(login.text).access_token;
  const channel = await call("GET", "/api/v1/video-channels/" + process.env.AP_USERNAME + "_channel");
  if (channel.status !== 200) throw new Error("channel " + channel.status);
  const boundary = "apinterop" + Date.now();
  const fields = { name: "Video " + process.env.AP_MARKER, channelId: String(JSON.parse(channel.text).id), privacy: "1", waitTranscoding: "false", commentsPolicy: "1" };
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from("--" + boundary + "\r\nContent-Disposition: form-data; name=\"" + k + "\"\r\n\r\n" + v + "\r\n"));
  parts.push(Buffer.from("--" + boundary + "\r\nContent-Disposition: form-data; name=\"videofile\"; filename=\"ap-interop.mp4\"\r\nContent-Type: video/mp4\r\n\r\n"));
  parts.push(fs.readFileSync("/tmp/ap-interop.mp4"));
  parts.push(Buffer.from("\r\n--" + boundary + "--\r\n"));
  const upload = await call("POST", "/api/v1/videos/upload", { token, multipart: { boundary, body: Buffer.concat(parts) } });
  if (upload.status !== 200) throw new Error("upload " + upload.status + " " + upload.text);
  const uuid = JSON.parse(upload.text).video.uuid;
  process.stdout.write(JSON.stringify({ uuid, url: "https://peertube.test/videos/watch/" + uuid }));
})().catch(e => { console.error(e.message); process.exit(1); });
NODE
    '
}

# --- WriteFreely --------------------------------------------------------------

writefreely_exchange() {
  blog_actor="https://writefreely.test/api/collections/${USERNAME}"
  m1=$(marker writefreelypost)
  # A new blog post reaches the Pod that follows the blog.
  pod_receives "${blog_actor}" "${m1}" writefreely_post "${m1}"
}

writefreely_post() {
  compose exec -T -e AP_USERNAME="${USERNAME}" -e AP_PASSWORD="${WRITEFREELY_USER_PASSWORD:?WRITEFREELY_USER_PASSWORD}" -e AP_MARKER="$1" \
    writefreely-app /bin/sh -c '
      set -e
      api() { wget -qO- --header "Content-Type: application/json" ${2:+--header "Authorization: $2"} --post-data "$3" "http://127.0.0.1:8080$1"; }
      login=$(api /api/auth/login "" "{\"alias\":\"${AP_USERNAME}\",\"pass\":\"${AP_PASSWORD}\"}")
      token=$(printf "%s" "${login}" | sed -n "s/.*\"access_token\":\"\([^\"]*\)\".*/\1/p")
      [ -n "${token}" ] || { echo "WriteFreely login returned no token" >&2; exit 1; }
      api "/api/collections/${AP_USERNAME}/posts" "${token}" "{\"title\":\"Blog ${AP_MARKER}\",\"body\":\"WriteFreely to Pod ${AP_MARKER}\"}"
    '
}

# Sourced with AP_EXCHANGE_LIBRARY=1 (prove-follows-and-threads.sh), this file
# only defines its helpers.
if [ "${AP_EXCHANGE_LIBRARY:-}" != 1 ]; then
  case "${TARGET}" in
    wafrn) wafrn_exchange ;;
    peertube) peertube_exchange ;;
    writefreely) writefreely_exchange ;;
    *) fail "no reverse-direction proof for ${TARGET}" ;;
  esac
  printf '{"schema":"ap.interop.reverse-exchange.v1","ok":true,"target":"%s","mode":"%s","podActor":"%s"}\n' "${TARGET}" "${MODE}" "${POD_ACTOR}"
fi
