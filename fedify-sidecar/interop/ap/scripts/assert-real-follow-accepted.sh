#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
COMPOSE_FILE="${AP_INTEROP_COMPOSE_FILE:-${SCRIPT_DIR}/../docker-compose.ap-interop.yml}"
COMPOSE_OVERLAY="${AP_INTEROP_COMPOSE_OVERLAY:-}"
TARGET="${1:-}"
ACTOR_URI="${2:-}"
LOCAL_USERNAME="${3:-interop}"
EXPECTED_COUNT="${AP_INTEROP_EXPECTED_FOLLOW_COUNT:-1}"
ATTEMPTS="${AP_INTEROP_FOLLOW_ASSERT_ATTEMPTS:-60}"
DELAY_SECONDS="${AP_INTEROP_FOLLOW_ASSERT_DELAY_SECONDS:-2}"

fail() {
  echo "$*" >&2
  exit 2
}

canonicalize_compose_path() {
  path="$1"
  case "${path}" in
    /*) printf '%s\n' "${path}" ;;
    *)
      if [ -n "${GITHUB_WORKSPACE:-}" ] && [ -f "${GITHUB_WORKSPACE}/${path}" ]; then
        printf '%s\n' "${GITHUB_WORKSPACE}/${path}"
      elif [ -f "${path}" ]; then
        path_dir=$(CDPATH= cd -- "$(dirname -- "${path}")" && pwd)
        printf '%s/%s\n' "${path_dir}" "$(basename -- "${path}")"
      else
        printf '%s\n' "${path}"
      fi
      ;;
  esac
}

COMPOSE_FILE=$(canonicalize_compose_path "${COMPOSE_FILE}")
if [ -n "${COMPOSE_OVERLAY}" ]; then
  COMPOSE_OVERLAY=$(canonicalize_compose_path "${COMPOSE_OVERLAY}")
fi

[ -f "${COMPOSE_FILE}" ] || fail "ActivityPub interop compose file does not exist: ${COMPOSE_FILE}"
if [ -n "${COMPOSE_OVERLAY}" ]; then
  [ -f "${COMPOSE_OVERLAY}" ] || fail "ActivityPub interop compose overlay does not exist: ${COMPOSE_OVERLAY}"
fi

if [ -z "${TARGET}" ] || [ -z "${ACTOR_URI}" ]; then
  echo "usage: assert-real-follow-accepted.sh <mastodon|gotosocial|akkoma|pleroma|pixelfed|bonfire|misskey|catodon|sharkey|lemmy|friendica|castopod|inkwell|peertube|writefreely|wafrn> <actor-uri> [local-username]" >&2
  exit 2
fi

case "${TARGET}" in
  mastodon|gotosocial|akkoma|pleroma|pixelfed|bonfire|misskey|catodon|sharkey|iceshrimp|mitra|lemmy|piefed|friendica|castopod|inkwell|peertube|writefreely|wafrn) ;;
  *) fail "unsupported target '${TARGET}'" ;;
esac
case "${EXPECTED_COUNT}:${ATTEMPTS}:${DELAY_SECONDS}" in
  *[!0-9:]*|:*|*::*|*:) fail "follow assertion counts, attempts, and delay must be non-negative integers" ;;
esac
[ "${EXPECTED_COUNT}" -ge 1 ] || fail "AP_INTEROP_EXPECTED_FOLLOW_COUNT must be at least 1"
[ "${ATTEMPTS}" -ge 1 ] && [ "${ATTEMPTS}" -le 300 ] || fail "AP_INTEROP_FOLLOW_ASSERT_ATTEMPTS must be between 1 and 300"
[ "${DELAY_SECONDS}" -le 30 ] || fail "AP_INTEROP_FOLLOW_ASSERT_DELAY_SECONDS must be at most 30"
printf '%s\n' "${LOCAL_USERNAME}" | LC_ALL=C grep -Eq '^[A-Za-z0-9_.-]{1,64}$' || fail "local username contains unsupported characters"
node -e '
  const value = process.argv[1];
  let parsed;
  try { parsed = new URL(value); } catch { process.exit(1); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash || parsed.href !== value) process.exit(1);
' "${ACTOR_URI}" || fail "actor URI must be a canonical credential-free HTTPS URL"

compose() {
  if [ -n "${COMPOSE_OVERLAY}" ]; then
    docker compose -f "${COMPOSE_FILE}" -f "${COMPOSE_OVERLAY}" "$@"
  else
    docker compose -f "${COMPOSE_FILE}" "$@"
  fi
}

sql_quote() {
  printf "%s" "$1" | sed "s/'/''/g"
}

actor_sql=$(sql_quote "${ACTOR_URI}")
username_sql=$(sql_quote "${LOCAL_USERNAME}")

query_count() {
  case "${TARGET}" in
    mastodon)
      compose exec -T mastodon-db /bin/sh -lc \
        "PGPASSWORD=postgres psql -U postgres -d mastodon_production -v ON_ERROR_STOP=1 -tAc \"select count(*) from follows f join accounts follower on follower.id=f.account_id join accounts target on target.id=f.target_account_id where follower.uri='${actor_sql}' and target.username='${username_sql}' and target.domain is null;\""
      ;;
    gotosocial)
      db_file="${SCRIPT_DIR}/../runtime/gotosocial/sqlite.db"
      if [ ! -f "${db_file}" ]; then
        echo "GoToSocial persistence database is missing: ${db_file}" >&2
        return 1
      fi
      sqlite3 "${db_file}" \
        "PRAGMA busy_timeout=30000; select count(*) from follows f join accounts follower on follower.id=f.account_id join accounts target on target.id=f.target_account_id where follower.uri='${actor_sql}' and target.username='${username_sql}' and target.domain is null;"
      ;;
    akkoma|pleroma)
      compose --profile akkoma exec -T akkoma-db /bin/sh -lc \
        "PGPASSWORD=postgres psql -U postgres -d akkoma -v ON_ERROR_STOP=1 -tAc \"select count(*) from following_relationships fr join users follower on follower.id=fr.follower_id join users target on target.id=fr.following_id where follower.ap_id='${actor_sql}' and target.nickname='${username_sql}' and fr.state=2;\""
      ;;
    pixelfed)
      compose exec -T pixelfed-db /bin/sh -lc \
        "MYSQL_PWD=\"\$MYSQL_PASSWORD\" mysql --batch --skip-column-names -u pixelfed pixelfed -e \"select count(*) from followers f join profiles follower on follower.id=f.profile_id join profiles target on target.id=f.following_id where follower.remote_url='${actor_sql}' and target.username='${username_sql}' and target.domain is null;\""
      ;;
    bonfire)
      # `rpc` runs inside the running node, which can't see variables passed
      # to `exec`: the values go in as base64 literals instead.
      actor_b64=$(printf '%s' "${ACTOR_URI}" | base64 | tr -d '\n')
      username_b64=$(printf '%s' "${LOCAL_USERNAME}" | base64 | tr -d '\n')
      output=$(compose exec -T bonfire-app bin/bonfire rpc \
        "with {:ok, follower} <- Bonfire.Federate.ActivityPub.AdapterUtils.get_or_fetch_character_by_ap_id(Base.decode64!(\"${actor_b64}\")), {:ok, target} <- Bonfire.Me.Users.by_username(Base.decode64!(\"${username_b64}\")) do IO.puts(if Bonfire.Social.Graph.Follows.following?(follower, target), do: \"1\", else: \"0\") else _ -> IO.puts(\"0\") end")
      value=$(printf '%s\n' "${output}" | awk '/^[01]$/{value=$0} END{print value}')
      [ -n "${value}" ] || return 1
      printf '%s\n' "${value}"
      ;;
    misskey|catodon|sharkey)
      compose exec -T misskey-db /bin/sh -lc \
        "PGPASSWORD=\"\$POSTGRES_PASSWORD\" psql -U misskey -d misskey -v ON_ERROR_STOP=1 -tAc \"select count(*) from \\\"following\\\" f join \\\"user\\\" follower on follower.id=f.\\\"followerId\\\" join \\\"user\\\" target on target.id=f.\\\"followeeId\\\" where follower.uri='${actor_sql}' and target.username='${username_sql}' and target.host is null;\""
      ;;
    iceshrimp)
      # Iceshrimp.NET keeps Misskey's tables for follows and users.
      compose exec -T iceshrimp-db /bin/sh -lc \
        "psql -U iceshrimp -d iceshrimp -v ON_ERROR_STOP=1 -tAc \"select count(*) from \\\"following\\\" f join \\\"user\\\" follower on follower.id=f.\\\"followerId\\\" join \\\"user\\\" target on target.id=f.\\\"followeeId\\\" where follower.uri='${actor_sql}' and target.username='${username_sql}' and target.host is null;\""
      ;;
    mitra)
      # The nomadic account's own program knows its followers; Mitra only passes the follow on.
      AP_INTEROP_ACTOR_URI="${ACTOR_URI}" AP_INTEROP_USERNAME="${LOCAL_USERNAME}" \
        AP_INTEROP_PASSWORD_FILE="${SCRIPT_DIR}/../runtime/minimitra/password" node "${SCRIPT_DIR}/count-nomadic-followers.mjs"
      ;;
    piefed)
      # PieFed: a community follow is a membership row once it is accepted (pending ones are join requests); instance 1 is the local one.
      compose exec -T piefed-db /bin/sh -lc \
        "psql -U piefed -d piefed -v ON_ERROR_STOP=1 -tAc \"select count(*) from community_member cm join community c on c.id=cm.community_id join \\\"user\\\" u on u.id=cm.user_id where u.ap_profile_id='${actor_sql}' and c.name='${username_sql}' and c.instance_id=1;\""
      ;;
    lemmy)
      # Lemmy 0.19: a community follow is accepted once it is no longer pending.
      compose exec -T lemmy-db /bin/sh -lc \
        "psql -U lemmy -d lemmy -v ON_ERROR_STOP=1 -tAc \"select count(*) from community_follower cf join community c on c.id=cf.community_id join person p on p.id=cf.person_id where p.actor_id='${actor_sql}' and c.name='${username_sql}' and c.local and not cf.pending;\""
      ;;
    friendica)
      compose exec -T friendica-db /bin/sh -lc \
        "MYSQL_PWD=\"\$MARIADB_PASSWORD\" mariadb --batch --skip-column-names -u friendica friendica -e \"select count(*) from contact c join user u on u.uid=c.uid where c.url='${actor_sql}' and u.nickname='${username_sql}' and c.rel in (1,3) and c.pending=0 and c.deleted=0;\""
      ;;
    inkwell)
      compose exec -T inkwell-db /bin/sh -lc \
        "psql -U inkwell -d inkwell -v ON_ERROR_STOP=1 -tAc \"select count(*) from relationships r join remote_actors follower on follower.id=r.remote_actor_id join users target on target.id=r.following_id where follower.ap_id='${actor_sql}' and target.username='${username_sql}' and r.status='accepted';\""
      ;;
    peertube)
      # The Pod follows the user's default channel, <username>_channel.
      compose exec -T peertube-db /bin/sh -lc \
        "psql -U peertube -d peertube -v ON_ERROR_STOP=1 -tAc \"select count(*) from \\\"actorFollow\\\" af join actor follower on follower.id=af.\\\"actorId\\\" join actor target on target.id=af.\\\"targetActorId\\\" where follower.url='${actor_sql}' and target.\\\"preferredUsername\\\"='${username_sql}_channel' and target.\\\"serverId\\\" is null and af.state='accepted';\""
      ;;
    writefreely)
      db_file="${SCRIPT_DIR}/../runtime/writefreely/writefreely.db"
      if [ ! -f "${db_file}" ]; then
        echo "WriteFreely persistence database is missing: ${db_file}" >&2
        return 1
      fi
      sqlite3 "${db_file}" \
        "PRAGMA busy_timeout=30000; select count(*) from remotefollows rf join remoteusers ru on ru.id=rf.remote_user_id join collections c on c.id=rf.collection_id where ru.actor_id='${actor_sql}' and c.alias='${username_sql}';"
      ;;
    wafrn)
      compose exec -T wafrn-db /bin/sh -lc \
        "psql -U wafrn -d wafrn -v ON_ERROR_STOP=1 -tAc \"select count(*) from follows f join users follower on follower.id=f.\\\"followerId\\\" join users target on target.id=f.\\\"followedId\\\" where follower.\\\"remoteId\\\"='${actor_sql}' and target.url='${username_sql}' and target.\\\"remoteId\\\" is null and f.accepted;\""
      ;;
    castopod)
      compose exec -T castopod-db /bin/sh -lc \
        "MYSQL_PWD=\"\$MARIADB_PASSWORD\" mariadb --batch --skip-column-names -u castopod castopod -e \"select count(*) from cp_fediverse_follows f join cp_fediverse_actors follower on follower.id=f.actor_id join cp_fediverse_actors target on target.id=f.target_actor_id where follower.uri='${actor_sql}' and target.username='${username_sql}' and target.domain='castopod.test';\""
      ;;
  esac
}

wafrn_diagnostics() {
  echo "WAFRN fail-closed persistence diagnostics:" >&2
  compose exec -T wafrn-db /bin/sh -lc \
    "psql -U wafrn -d wafrn -tAc \"
      select 'remote_user_rows=' || count(*) || ',with_public_key=' || count(\\\"publicKey\\\") from users where \\\"remoteId\\\"='${actor_sql}';
      select 'federated_hosts=' || coalesce(string_agg(\\\"displayName\\\" || ':blocked=' || blocked::text, ' '), 'none') from \\\"federatedHosts\\\";
      select 'admin_has_key=' || (\\\"privateKey\\\" is not null)::text from users where url='${username_sql}';\"" >&2 \
    || echo "WAFRN database diagnostics unavailable" >&2
  for queue in getRemoteActorId inbox; do
    counts=$(compose exec -T wafrn-redis /bin/sh -c \
      "printf 'wait=%s active=%s failed=%s completed=%s' \$(redis-cli LLEN bull:${queue}:wait) \$(redis-cli LLEN bull:${queue}:active) \$(redis-cli ZCARD bull:${queue}:failed) \$(redis-cli ZCARD bull:${queue}:completed)" 2>/dev/null || printf 'unknown')
    printf 'bullmq queue=%s %s\n' "${queue}" "${counts}" >&2
  done
  # A plain fetch of the Pod actor from inside WAFRN's container, without its SSRF guard.
  compose exec -T -w /app/packages/backend -e AP_INTEROP_ACTOR_URI="${ACTOR_URI}" wafrn-backend node --input-type=module -e '
    const { default: axios } = await import("axios");
    try {
      const r = await axios.get(process.env.AP_INTEROP_ACTOR_URI, { headers: { Accept: "application/activity+json,application/json" } });
      const d = r.data;
      console.error(JSON.stringify({ status: r.status, contentType: r.headers["content-type"], type: d?.type, preferredUsername: d?.preferredUsername, inbox: d?.inbox, sharedInbox: d?.endpoints?.sharedInbox, publicKeyIsArray: Array.isArray(d?.publicKey), publicKeyId: d?.publicKey?.id, hasPem: typeof d?.publicKey?.publicKeyPem === "string" }));
    } catch (e) {
      console.error("actor fetch failed:", e.code || "", e.message, e.response?.status || "");
    }
  ' >&2 || echo "WAFRN in-container actor fetch unavailable" >&2
  # WAFRN's own signed actor fetch (through its SSRF guard), the step that fills its
  # key cache, run once with its result shown.
  compose exec -T -w /app/packages/backend -e AP_INTEROP_ACTOR_URI="${ACTOR_URI}" wafrn-backend /bin/sh -c '
    pick() { find /app/packages/backend -name "$1" -not -path "*/node_modules/*" 2>/dev/null | grep "$2" | head -n 1 | sed "s/\.ts\$/.js/"; }
    models=$(pick index.ts /models/)
    options=$(pick backendOptions.ts /)
    petition=$(pick getPetitionSigned.ts /)
    ssrf=$(pick ssrfUtils.ts /utils/)
    echo "modules: models=${models} options=${options} petition=${petition} ssrf=${ssrf}"
    getent hosts "$(echo "${AP_INTEROP_ACTOR_URI}" | cut -d/ -f3)" || echo "actor host does not resolve"
    cat > /app/packages/backend/ap-interop-signed-fetch.ts <<TS
import { User } from "${models}"
import { completeEnvironment } from "${options}"
import { getPetitionSigned } from "${petition}"
import { safeAxios } from "${ssrf}"
try {
  const r = await safeAxios.get(process.env.AP_INTEROP_ACTOR_URI as string, { headers: { Accept: "application/activity+json" }, validateStatus: () => true })
  console.log("guarded fetch status:", r.status)
} catch (error: any) {
  console.log("guarded fetch failed:", error?.name ?? "", error?.code ?? "", error?.message ?? error, error?.cause?.message ?? "")
}
const admin = await User.findOne({ where: { url: completeEnvironment.adminUser } })
try {
  const result = await getPetitionSigned(admin, process.env.AP_INTEROP_ACTOR_URI as string)
  console.log("signed fetch result:", JSON.stringify(result)?.slice(0, 400) ?? String(result))
} catch (error: any) {
  console.log("signed fetch threw:", error?.code ?? "", error?.message ?? error)
}
process.exit(0)
TS
    timeout 90 /app/node_modules/.bin/tsx ap-interop-signed-fetch.ts 2>&1 | tail -n 40
    rm -f /app/packages/backend/ap-interop-signed-fetch.ts
  ' >&2 || echo "WAFRN signed actor fetch diagnostic unavailable" >&2
}

pixelfed_diagnostics() {
  echo "Pixelfed fail-closed persistence diagnostics:" >&2
  compose exec -T pixelfed-db /bin/sh -lc \
    "MYSQL_PWD=\"\$MYSQL_PASSWORD\" mysql --batch --skip-column-names -u pixelfed pixelfed -e \"
      select concat('remote_profile_count=', count(*), ',key_id_matches=', coalesce(sum(key_id=concat(remote_url, '#main-key')),0), ',public_key_count=', coalesce(sum(public_key is not null),0)) from profiles where remote_url='${actor_sql}';
      select concat('local_target_count=', count(*), ',private_count=', coalesce(sum(is_private=1),0)) from profiles where username='${username_sql}' and domain is null;
      select concat('follow_request_count=', count(*)) from follow_requests fr join profiles follower on follower.id=fr.follower_id join profiles target on target.id=fr.following_id where follower.remote_url='${actor_sql}' and target.username='${username_sql}' and target.domain is null;
      select concat('failed_job_count=', count(*)) from failed_jobs;\"" >&2 || echo "Pixelfed database diagnostics unavailable" >&2
  for queue in follow shared; do
    ready=$(compose exec -T pixelfed-redis redis-cli --raw LLEN "queues:${queue}" 2>/dev/null || printf 'unknown')
    reserved=$(compose exec -T pixelfed-redis redis-cli --raw ZCARD "queues:${queue}:reserved" 2>/dev/null || printf 'unknown')
    delayed=$(compose exec -T pixelfed-redis redis-cli --raw ZCARD "queues:${queue}:delayed" 2>/dev/null || printf 'unknown')
    printf 'queue=%s ready=%s reserved=%s delayed=%s\n' "${queue}" "${ready}" "${reserved}" "${delayed}" >&2
  done
  compose exec -T pixelfed-horizon php artisan horizon:status >&2 || echo "Pixelfed Horizon status unavailable" >&2
  compose exec -T -e AP_INTEROP_ACTOR_URI="${ACTOR_URI}" pixelfed-app /bin/sh -lc \
    'curl --connect-timeout 5 --max-time 30 -sS -D - -H "Accept: application/activity+json" "$AP_INTEROP_ACTOR_URI"' \
    >&2 || echo "Pixelfed in-container actor fetch unavailable" >&2
  compose exec -T -e AP_INTEROP_ACTOR_URI="${ACTOR_URI}" pixelfed-app php artisan tinker --execute=\
'$response = App\Services\ActivityPubFetchService::fetchRequest(getenv("AP_INTEROP_ACTOR_URI")); dump(["type" => gettype($response), "bytes" => is_string($response) ? strlen($response) : 0]);' \
    >&2 || echo "Pixelfed application actor-fetch diagnostic unavailable" >&2
  compose exec -T -e AP_INTEROP_ACTOR_URI="${ACTOR_URI}" pixelfed-app php artisan tinker --execute=\
'try { $url = getenv("AP_INTEROP_ACTOR_URI"); $headers = App\Util\ActivityPub\HttpSignature::instanceActorSign($url, false, ["Accept" => "application/activity+json"], "get"); $headers["Accept"] = "application/activity+json"; $response = Illuminate\Support\Facades\Http::withOptions(["allow_redirects" => ["max" => 2, "protocols" => ["https"]]])->withHeaders($headers)->timeout(30)->connectTimeout(5)->get($url); dump(["status" => $response->status(), "contentType" => $response->header("Content-Type"), "bytes" => strlen($response->body())]); } catch (Throwable $error) { dump(["errorClass" => get_class($error), "error" => $error->getMessage()]); }' \
    >&2 || echo "Pixelfed signed actor-fetch diagnostic unavailable" >&2
}

friendica_diagnostics() {
  echo "Friendica fail-closed persistence diagnostics:" >&2
  {
    printf '%s\n' "select concat('remote_contact_count=', count(*), ',local_relationship_count=', coalesce(sum(c.uid <> 0),0), ',accepted_count=', coalesce(sum(c.uid <> 0 and c.rel in (1,3) and c.pending=0 and c.deleted=0),0), ',pending_count=', coalesce(sum(c.uid <> 0 and c.pending=1 and c.deleted=0),0), ',blocked_count=', coalesce(sum(c.blocked=1 and c.deleted=0),0)) from contact c where c.url='${actor_sql}';"
    printf '%s\n' "select concat('inbox_entry_count=', count(*), ',trusted_count=', coalesce(sum(trust=1),0), ',follow_count=', coalesce(sum(type='as:Follow'),0)) from \`inbox-entry\` where signer='${actor_sql}';"
    printf '%s\n' "select concat('inbox_receiver_count=', count(*)) from \`inbox-entry-receiver\` r join \`inbox-entry\` e on e.id=r.\`queue-id\` where e.signer='${actor_sql}';"
    printf '%s\n' "select concat('introduction_count=', count(*)) from intro i join contact c on c.id=i.\`contact-id\` where c.url='${actor_sql}';"
    printf '%s\n' "select concat('pending_worker_count=', count(*), ',retrying_worker_count=', coalesce(sum(retrial > 0),0)) from workerqueue where done=0;"
  } | compose exec -T friendica-db /bin/sh -lc \
    'MYSQL_PWD="$MARIADB_PASSWORD" mariadb --batch --skip-column-names -u friendica friendica' \
    >&2 || echo "Friendica database diagnostics unavailable" >&2
}

query_error_file=$(mktemp "${TMPDIR:-/tmp}/ap-follow-query.XXXXXX")
trap 'rm -f "${query_error_file}"' EXIT HUP INT TERM
# AP_INTEROP_FOLLOW_COUNT_ONLY=1 prints the persisted follow count once (for
# checks that the follow is present before an Undo and gone after it) and
# exits 0, or exits 1 when the query fails, so a failure never reads as 0.
if [ "${AP_INTEROP_FOLLOW_COUNT_ONLY:-}" = 1 ]; then
  raw_count=$(query_count 2>"${query_error_file}") || { sed -n '1,20p' "${query_error_file}" >&2; exit 1; }
  count=$(printf '%s\n' "${raw_count}" | awk 'NF { value=$0 } END { gsub(/[[:space:]]/, "", value); print value }')
  case "${count}" in ''|*[!0-9]*) echo "persistence query returned a non-numeric result" >&2; exit 1 ;; esac
  printf '%s\n' "${count}"
  exit 0
fi

query_failures=0
count=""
attempt=1
while [ "${attempt}" -le "${ATTEMPTS}" ]; do
  if raw_count=$(query_count 2>"${query_error_file}"); then
    count=$(printf '%s\n' "${raw_count}" | awk 'NF { value=$0 } END { gsub(/[[:space:]]/, "", value); print value }')
    case "${count}" in
      ''|*[!0-9]*)
        printf 'persistence query returned a non-numeric result on attempt %s\n' "${attempt}" >"${query_error_file}"
        query_failures=$((query_failures + 1))
        count=""
        ;;
    esac
  else
    query_failures=$((query_failures + 1))
    count=""
  fi
  if [ "${count}" = "${EXPECTED_COUNT}" ]; then
    printf '{"ok":true,"target":"%s","actorUri":"%s","localUsername":"%s","persistedFollowCount":%s}\n' \
      "${TARGET}" "${ACTOR_URI}" "${LOCAL_USERNAME}" "${count}"
    exit 0
  fi
  if [ "${attempt}" -lt "${ATTEMPTS}" ]; then
    sleep "${DELAY_SECONDS}"
  fi
  attempt=$((attempt + 1))
done
# Says which half is missing: the follow at the nomadic account, or its approval at the Pod.
if [ "${TARGET}" = mitra ]; then query_count >&2 || true; fi

if [ "${query_failures}" -eq "${ATTEMPTS}" ]; then
  echo "${TARGET} persistence verification failed on every attempt; the remote state is unknown" >&2
  sed -n '1,20p' "${query_error_file}" >&2
  exit 1
fi
echo "${TARGET} did not persist the expected Follow from ${ACTOR_URI}; observed count=${count:-0}" >&2
case "${TARGET}" in
  mastodon)
    compose logs --no-color mastodon-web-app mastodon-sidekiq >&2 || true
    ;;
  gotosocial)
    compose logs --no-color gotosocial-app >&2 || true
    ;;
  akkoma|pleroma)
    compose --profile akkoma logs --no-color akkoma-app >&2 || true
    ;;
  pixelfed)
    pixelfed_diagnostics
    compose logs --no-color pixelfed-app pixelfed-horizon >&2 || true
    ;;
  bonfire)
    compose logs --no-color bonfire-app >&2 || true
    ;;
  misskey|catodon|sharkey)
    compose logs --no-color misskey-app >&2 || true
    ;;
  lemmy)
    compose logs --no-color lemmy-app >&2 || true
    ;;
  friendica)
    friendica_diagnostics
    compose logs --no-color friendica-app friendica-worker >&2 || true
    ;;
  castopod)
    compose logs --no-color castopod-app >&2 || true
    ;;
  inkwell)
    compose logs --no-color inkwell-api inkwell-web >&2 || true
    ;;
  peertube)
    compose logs --no-color peertube-app >&2 || true
    ;;
  writefreely)
    compose logs --no-color writefreely-app >&2 || true
    ;;
  wafrn)
    wafrn_diagnostics
    compose logs --no-color wafrn-backend >&2 || true
    ;;
esac
exit 1
