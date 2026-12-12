#!/bin/sh
# Starts the pinned PeerTube fixture and creates the interop user, whose
# channel <username>_channel is the account Pods follow.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
AP_DIR=$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)
COMPOSE_FILE="${AP_INTEROP_COMPOSE_FILE:-${AP_DIR}/docker-compose.ap-interop.yml}"
PEERTUBE_OVERLAY="${AP_INTEROP_PEERTUBE_OVERLAY:-${AP_DIR}/docker-compose.peertube.yml}"
USERNAME="${AP_INTEROP_PEERTUBE_USERNAME:-interop}"
ROOT_CA="${AP_DIR}/runtime/certs/rootCA.crt"

compose() {
  docker compose -f "${COMPOSE_FILE}" -f "${PEERTUBE_OVERLAY}" "$@"
}

case "${USERNAME}" in
  ''|*[!a-z0-9_]*) echo "PeerTube usernames here are lower-case letters, digits and _" >&2; exit 2 ;;
esac
[ -f "${ROOT_CA}" ] || { echo "Missing harness CA ${ROOT_CA}; run generate-certs.sh first" >&2; exit 1; }
: "${PEERTUBE_ROOT_PASSWORD:?PEERTUBE_ROOT_PASSWORD is required}"
: "${PEERTUBE_USER_PASSWORD:?PEERTUBE_USER_PASSWORD is required}"

compose up -d peertube-db peertube-redis peertube-app

ready=false
for attempt in $(seq 1 180); do
  if compose exec -T peertube-app node -e "require('http').get('http://127.0.0.1:9000/api/v1/ping', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))" 2>/dev/null; then
    ready=true
    break
  fi
  sleep 2
done
if [ "${ready}" != true ]; then
  compose logs --no-color peertube-app >&2 || true
  exit 1
fi

# PeerTube has no user-creation CLI: log in as root through its own API (with
# the Host its local OAuth client is bound to) and create the user, which also
# creates its default channel.
compose exec -T \
  -e AP_USERNAME="${USERNAME}" -e AP_ROOT_PASSWORD="${PEERTUBE_ROOT_PASSWORD}" -e AP_USER_PASSWORD="${PEERTUBE_USER_PASSWORD}" \
  peertube-app node - <<'NODE'
const http = require('http');
const call = (method, path, { body, form, token } = {}) => new Promise((resolve, reject) => {
  const payload = form ? new URLSearchParams(form).toString() : body ? JSON.stringify(body) : undefined;
  const headers = { host: 'peertube.test', 'x-forwarded-proto': 'https' };
  if (payload) {
    headers['content-type'] = form ? 'application/x-www-form-urlencoded' : 'application/json';
    headers['content-length'] = Buffer.byteLength(payload);
  }
  if (token) headers.authorization = `Bearer ${token}`;
  const req = http.request({ host: '127.0.0.1', port: 9000, path, method, headers }, res => {
    let text = '';
    res.on('data', chunk => { text += chunk; });
    res.on('end', () => resolve({ status: res.statusCode, text }));
  });
  req.on('error', reject);
  if (payload) req.write(payload);
  req.end();
});
(async () => {
  const username = process.env.AP_USERNAME;
  const client = await call('GET', '/api/v1/oauth-clients/local');
  if (client.status !== 200) throw new Error(`local OAuth client: ${client.status} ${client.text}`);
  const { client_id, client_secret } = JSON.parse(client.text);
  const login = await call('POST', '/api/v1/users/token', {
    form: { client_id, client_secret, grant_type: 'password', username: 'root', password: process.env.AP_ROOT_PASSWORD }
  });
  if (login.status !== 200) throw new Error(`root login: ${login.status} ${login.text}`);
  const { access_token } = JSON.parse(login.text);
  const existing = await call('GET', `/api/v1/accounts/${username}`, { token: access_token });
  if (existing.status === 200) { console.log('AP_INTEROP_USER_EXISTS'); return; }
  const created = await call('POST', '/api/v1/users', {
    token: access_token,
    body: {
      username,
      password: process.env.AP_USER_PASSWORD,
      email: `${username}@peertube.test`,
      role: 2,
      videoQuota: -1,
      videoQuotaDaily: -1,
      channelName: `${username}_channel`
    }
  });
  if (created.status !== 200) throw new Error(`create user: ${created.status} ${created.text}`);
  console.log('AP_INTEROP_USER_CREATED');
})().catch(error => { console.error(error.message); process.exit(1); });
NODE

echo "PeerTube account '${USERNAME}' with channel '${USERNAME}_channel' is ready."
