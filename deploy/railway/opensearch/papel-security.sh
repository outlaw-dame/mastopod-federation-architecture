#!/bin/sh
# Managed security for the hosted staging node, run as the database user after
# the volume initializer. With PAPEL_OPENSEARCH_SECURITY unset nothing changes.
#
# With PAPEL_OPENSEARCH_SECURITY=managed the node gets its TLS material and
# service passwords from the environment (Railway shared variables made by the
# OpenSearch provision workflow; no person sees them), writes a scoped security
# configuration, starts, and applies that configuration to the security index
# with the admin certificate, which is deleted once the configuration is in.
# Every start re-applies it, so a changed password or role takes effect on restart.
set -eu

upstream=/usr/share/opensearch/opensearch-docker-entrypoint.sh
home=/usr/share/opensearch

case "${PAPEL_OPENSEARCH_SECURITY:-}" in
  '') exec "$upstream" "$@" ;;
  managed) ;;
  *) echo "papel-security: PAPEL_OPENSEARCH_SECURITY must be unset or managed" >&2; exit 1 ;;
esac

if [ "${DISABLE_SECURITY_PLUGIN:-}" = true ]; then
  echo "papel-security: managed security cannot run with the security plugin disabled" >&2
  exit 1
fi

need() {
  eval "value=\${$1:-}"
  if [ -z "$value" ]; then echo "papel-security: $1 is not set" >&2; exit 1; fi
}
for name in PAPEL_OS_CA_PEM PAPEL_OS_NODE_CERT_PEM PAPEL_OS_NODE_KEY_PEM \
            PAPEL_OS_ADMIN_CERT_PEM PAPEL_OS_ADMIN_KEY_PEM \
            PAPEL_OS_WRITER_PASSWORD PAPEL_OS_READER_PASSWORD PAPEL_OS_BOOTSTRAP_PASSWORD PAPEL_OS_MEDIA_PASSWORD; do
  need "$name"
done

umask 077
tls="$home/config/papel-tls"
admin="$home/config/papel-admin"
sec="$home/config/opensearch-security"
mkdir -p "$tls" "$admin"
printf '%s\n' "$PAPEL_OS_CA_PEM" > "$tls/root-ca.pem"
printf '%s\n' "$PAPEL_OS_NODE_CERT_PEM" > "$tls/node.pem"
printf '%s\n' "$PAPEL_OS_NODE_KEY_PEM" > "$tls/node-key.pem"
printf '%s\n' "$PAPEL_OS_ADMIN_CERT_PEM" > "$admin/admin.pem"
printf '%s\n' "$PAPEL_OS_ADMIN_KEY_PEM" > "$admin/admin-key.pem"
cp "$tls/root-ca.pem" "$admin/root-ca.pem"
for file in "$tls/root-ca.pem" "$tls/node.pem" "$admin/admin.pem"; do
  grep -q 'BEGIN CERTIFICATE' "$file" || { echo "papel-security: $(basename "$file") is not a certificate" >&2; exit 1; }
done
for file in "$tls/node-key.pem" "$admin/admin-key.pem"; do
  grep -q 'BEGIN PRIVATE KEY' "$file" || { echo "papel-security: $(basename "$file") is not a PKCS#8 key" >&2; exit 1; }
done

# The certificates name these subjects (see provision.mjs). This file replaces
# the image's opensearch.yml, so it keeps that file's listen address; settings
# passed as environment variables (network.host and the like) still win.
cat > "$home/config/opensearch.yml" <<'YAML'
network.host: 0.0.0.0
plugins.security.ssl.transport.pemcert_filepath: papel-tls/node.pem
plugins.security.ssl.transport.pemkey_filepath: papel-tls/node-key.pem
plugins.security.ssl.transport.pemtrustedcas_filepath: papel-tls/root-ca.pem
plugins.security.ssl.transport.enforce_hostname_verification: false
plugins.security.ssl.http.enabled: true
plugins.security.ssl.http.pemcert_filepath: papel-tls/node.pem
plugins.security.ssl.http.pemkey_filepath: papel-tls/node-key.pem
plugins.security.ssl.http.pemtrustedcas_filepath: papel-tls/root-ca.pem
plugins.security.nodes_dn: ["CN=papel-staging-node,O=Papel"]
plugins.security.authcz.admin_dn: ["CN=papel-staging-admin,O=Papel"]
plugins.security.allow_default_init_securityindex: false
plugins.security.restapi.roles_enabled: []
YAML

hash() {
  # The password reaches the hash tool through its environment, never argv.
  PAPEL_HASH_INPUT="$1" "$home/plugins/opensearch-security/tools/hash.sh" -env PAPEL_HASH_INPUT 2>/dev/null \
    | grep -E '^\$2[aby]\$' | tail -1
}
users="$sec/internal_users.yml"
printf '_meta:\n  type: "internalusers"\n  config_version: 2\n' > "$users.tmp"
for role in writer reader bootstrap media; do
  eval "secret=\$PAPEL_OS_$(echo "$role" | tr a-z A-Z)_PASSWORD"
  hashed="$(hash "$secret")"
  [ -n "$hashed" ] || { echo "papel-security: could not hash the $role password" >&2; exit 1; }
  printf 'papel-%s:\n  hash: "%s"\n  reserved: false\n' "$role" "$hashed" >> "$users.tmp"
done
mv "$users.tmp" "$users"
cp "$home/papel-security/roles.yml" "$sec/roles.yml"
cp "$home/papel-security/roles_mapping.yml" "$sec/roles_mapping.yml"
cat > "$sec/config.yml" <<'YAML'
_meta:
  type: "config"
  config_version: 2
config:
  dynamic:
    http:
      anonymous_auth_enabled: false
    authc:
      basic_internal_auth_domain:
        http_enabled: true
        transport_enabled: true
        order: 0
        http_authenticator:
          type: basic
          challenge: true
        authentication_backend:
          type: intern
YAML
unset PAPEL_OS_NODE_KEY_PEM PAPEL_OS_ADMIN_KEY_PEM PAPEL_OS_ADMIN_CERT_PEM \
      PAPEL_OS_WRITER_PASSWORD PAPEL_OS_READER_PASSWORD PAPEL_OS_BOOTSTRAP_PASSWORD PAPEL_OS_MEDIA_PASSWORD

apply_security() {
  for attempt in $(seq 1 "${PAPEL_OS_APPLY_ATTEMPTS:-120}"); do
    if "$home/plugins/opensearch-security/tools/securityadmin.sh" -cd "$sec" -icl -h localhost \
        -cacert "$admin/root-ca.pem" -cert "$admin/admin.pem" -key "$admin/admin-key.pem" >/dev/null 2>&1; then
      rm -f "$admin/admin-key.pem"
      echo "papel-security: scoped security configuration applied"
      return 0
    fi
    sleep 5
  done
  rm -f "$admin/admin-key.pem"
  # A node left on its previous security configuration (the demo users, or a
  # password being rotated out) must not look like a healthy deployment.
  echo "papel-security: could not apply the security configuration; stopping the node" >&2
  kill -TERM "$node_pid" 2>/dev/null || true
  return 1
}
# This shell's PID becomes the node's once it execs the upstream entrypoint.
node_pid=$$
apply_security &

export DISABLE_INSTALL_DEMO_CONFIG=true
exec "$upstream" "$@"
