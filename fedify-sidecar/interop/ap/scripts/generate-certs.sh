#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
RUNTIME_DIR="${SCRIPT_DIR}/../runtime/certs"
CA_KEY="${RUNTIME_DIR}/rootCA.key"
CA_CERT="${RUNTIME_DIR}/rootCA.crt"

mkdir -p "${RUNTIME_DIR}"

# The CA states its key usage, and each certificate names the key that signed it: Python 3.13 and other strict
# verifiers (VERIFY_X509_STRICT) refuse a chain without them.
if [ ! -f "${CA_KEY}" ] || [ ! -f "${CA_CERT}" ]; then
  openssl genrsa -out "${CA_KEY}" 4096 >/dev/null 2>&1
  openssl req -x509 -new -nodes -key "${CA_KEY}" -sha256 -days 3650 \
    -subj "/CN=AP Interop Harness Root CA" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "subjectKeyIdentifier=hash" \
    -out "${CA_CERT}" >/dev/null 2>&1
fi

for host in sidecar gotosocial mastodon akkoma activitypods pixelfed.test bonfire.test misskey.test catodon.test sharkey.test iceshrimp.test mitra.test lemmy.test piefed.test friendica.test castopod.test inkwell.test peertube.test writefreely.test wafrn.test activitypods.test activitypods.internal person.interop-own-domain.org; do
  key_path="${RUNTIME_DIR}/${host}.key"
  csr_path="${RUNTIME_DIR}/${host}.csr"
  crt_path="${RUNTIME_DIR}/${host}.crt"
  ext_path="${RUNTIME_DIR}/${host}.ext"

  if [ ! -f "${key_path}" ] || [ ! -f "${crt_path}" ]; then
    openssl genrsa -out "${key_path}" 2048 >/dev/null 2>&1
    openssl req -new -key "${key_path}" \
      -subj "/CN=${host}" \
      -out "${csr_path}" >/dev/null 2>&1
    cat > "${ext_path}" <<EOF
subjectAltName = DNS:${host}
extendedKeyUsage = serverAuth
keyUsage = digitalSignature, keyEncipherment
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid,issuer
EOF
    openssl x509 -req -in "${csr_path}" \
      -CA "${CA_CERT}" -CAkey "${CA_KEY}" -CAcreateserial \
      -out "${crt_path}" -days 825 -sha256 -extfile "${ext_path}" >/dev/null 2>&1
  fi
done

echo "Generated AP interop harness certificates in ${RUNTIME_DIR}"
