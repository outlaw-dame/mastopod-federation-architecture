#!/bin/sh
# Live conversation backfill proof on real servers.
#
# A real thread is written on Mastodon, with one reply from Akkoma and one
# from an account the sidecar blocks. Only the last reply is delivered to the
# sidecar (its author is followed); the sidecar must bring in the rest of the
# thread, each post read from its own server, leave out the blocked account's
# post, and still bring in the reply under it.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
AP_DIR=$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)
COMPOSE_FILE="${AP_DIR}/docker-compose.ap-interop.yml"
OVERLAY="${AP_DIR}/docker-compose.conversation-backfill.yml"
RUNTIME_DIR="${AP_DIR}/runtime"
CERTS_DIR="${RUNTIME_DIR}/certs"
ENV_FILE="${RUNTIME_DIR}/mastodon.env"
SEED_RB="${AP_DIR}/mastodon/conversation-thread-seed.rb"
SKIP_BUILD="${AP_INTEROP_SKIP_BUILD:-0}"
MARKER="${AP_BACKFILL_MARKER:-backfill-$(date +%s)}"
PROOF_SCRIPT="src/interop/ap/ApConversationBackfillProof.ts"

compose() {
  docker compose -f "${COMPOSE_FILE}" -f "${OVERLAY}" "$@"
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || { echo "run-conversation-backfill-proof.sh needs '$1'" >&2; exit 1; }
}
require_command docker
require_command jq

if [ ! -f "${CERTS_DIR}/rootCA.crt" ] || [ ! -f "${CERTS_DIR}/mastodon.crt" ] || [ ! -f "${CERTS_DIR}/akkoma.crt" ]; then
  "${SCRIPT_DIR}/generate-certs.sh"
fi
if [ ! -f "${ENV_FILE}" ]; then
  "${SCRIPT_DIR}/prepare-mastodon-env.sh"
fi
set -a
. "${ENV_FILE}"
set +a

if [ "${SKIP_BUILD}" != "1" ]; then
  compose --profile akkoma build mock-activitypods fedify-sidecar ap-interop-proof akkoma-app
fi

# Fresh Akkoma state (its bootstrap writes config into the runtime dir).
docker compose -f "${COMPOSE_FILE}" --profile akkoma down --volumes --remove-orphans >/dev/null 2>&1 || true
rm -rf "${RUNTIME_DIR}/akkoma"
mkdir -p "${RUNTIME_DIR}/akkoma/etc" "${RUNTIME_DIR}/akkoma/lib"
rm -f "${RUNTIME_DIR}"/conversation-thread-*.json "${RUNTIME_DIR}/conversation-backfill-result.json"

compose --profile mastodon --profile akkoma up -d \
  redis redpanda mock-activitypods mastodon-db mastodon-redis akkoma-db
compose run --rm fedify-sidecar npm run topics:bootstrap >/dev/null
compose up -d fedify-sidecar ap-proxy

echo "=== Accounts ==="
AP_INTEROP_MASTODON_ENV_FILE="${ENV_FILE}" "${SCRIPT_DIR}/bootstrap-mastodon-account.sh"
for username in mpeer mpeer2 mblocked; do
  AP_INTEROP_MASTODON_ENV_FILE="${ENV_FILE}" \
  AP_INTEROP_MASTODON_USERNAME="${username}" \
  AP_INTEROP_MASTODON_EMAIL="${username}-ci@mastodon.social" \
    "${SCRIPT_DIR}/bootstrap-mastodon-account.sh"
done
AP_INTEROP_AKKOMA_USERNAME=interop "${SCRIPT_DIR}/bootstrap-akkoma-account.sh"

"${SCRIPT_DIR}/reset-harness-redis-state.sh"

echo "=== The sidecar's user follows interop@mastodon ==="
AP_INTEROP_TARGET=mastodon \
AP_INTEROP_TARGET_USERNAME=interop \
AP_INTEROP_ATTACHMENT_PROOF_ENABLED=false \
AP_INTEROP_RESULT_PATH=/interop/runtime/conversation-backfill-follow.json \
  compose --profile proof run --rm ap-interop-proof

echo "=== Block mblocked@mastodon with a subject rule ==="
compose exec -T fedify-sidecar node -e '
(async () => {
  // Mastodon 4.5 names actors by number (/ap/users/<id>): ask WebFinger.
  const wf = await fetch("https://mastodon/.well-known/webfinger?resource=acct:mblocked@mastodon", {
    headers: { accept: "application/jrd+json" },
  });
  if (!wf.ok) throw new Error(`webfinger answered ${wf.status}`);
  const links = (await wf.json()).links || [];
  const self = links.find((l) => l.rel === "self" && /activity\+json|ld\+json/.test(l.type || ""));
  if (!self || !self.href) throw new Error("no ActivityPub actor for mblocked@mastodon");
  console.log("blocking", self.href);
  const body = {
    enabled: true,
    mode: "enforce",
    config: { rules: [{ id: "conversation-backfill-proof", action: "reject", actorUri: self.href }] },
  };
  const r = await fetch("http://127.0.0.1:8080/internal/admin/mrf/modules/activitypub-subject-policy", {
    method: "PATCH",
    headers: {
      authorization: "Bearer interop-mrf-admin-token",
      "x-provider-permissions": "provider:read,provider:write",
      "x-provider-actor": "interop:conversation-backfill-proof",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  console.log(r.status, text.slice(0, 400));
  if (!r.ok) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
'

seed_mastodon() {
  phase="$1"
  out="$2"
  shift 2
  log="${RUNTIME_DIR}/conversation-thread-${phase}.log"
  compose exec -T -e THREAD_MARKER="${MARKER}" -e THREAD_PHASE="${phase}" "$@" mastodon-web-app \
    bin/rails runner "$(cat "${SEED_RB}")" > "${log}" 2>&1 || { cat "${log}" >&2; exit 1; }
  json=$(sed -n 's/^THREAD_JSON=//p' "${log}" | tail -n 1)
  if [ -z "${json}" ]; then cat "${log}" >&2; echo "Mastodon seed phase ${phase} printed no THREAD_JSON" >&2; exit 1; fi
  printf '%s' "${json}" | jq --arg marker "${MARKER}" '. + {marker: $marker}' > "${out}"
  cat "${out}"
}

echo "=== Thread on Mastodon (marker ${MARKER}) ==="
seed_mastodon 1 "${RUNTIME_DIR}/conversation-thread-1.json"

echo "=== Reply from Akkoma ==="
compose --profile proof run --rm ap-interop-proof npx tsx "${PROOF_SCRIPT}" seed-akkoma
remote=$(jq -r '.remote' "${RUNTIME_DIR}/conversation-thread-akkoma.json")

echo "=== Answer on Mastodon, then the reply delivered to the sidecar ==="
seed_mastodon 2 "${RUNTIME_DIR}/conversation-thread-2.json" -e THREAD_REMOTE_URI="${remote}"

echo "=== Verify Stream2 ==="
compose --profile proof run --rm ap-interop-proof npx tsx "${PROOF_SCRIPT}" verify
