#!/bin/sh
# Starts the public broker from Railway variables. Prints no secret.
#
#   PUBLIC_FIREHOSE_SUPERUSER, PUBLIC_FIREHOSE_SUPERUSER_PASSWORD  the sidecar's account (made at first start)
#   PUBLIC_FIREHOSE_PUBLIC_ADDRESS   host:port subscribers reach (the TCP proxy), advertised on the public listener
#   PUBLIC_FIREHOSE_TLS_CERT_PEM, PUBLIC_FIREHOSE_TLS_KEY_PEM       the public listener's certificate and key
#   PUBLIC_BROKER_PRIVATE_HOST       this service's private name (default redpanda-public.railway.internal)
#   PUBLIC_BROKER_MEMORY             Redpanda's memory (default 1G)
set -eu

fail() { echo "public broker: $1" >&2; exit 1; }
user="${PUBLIC_FIREHOSE_SUPERUSER:-}"; pass="${PUBLIC_FIREHOSE_SUPERUSER_PASSWORD:-}"
public="${PUBLIC_FIREHOSE_PUBLIC_ADDRESS:-}"
[ -n "$user" ] || fail "PUBLIC_FIREHOSE_SUPERUSER is not set"
[ -n "$pass" ] || fail "PUBLIC_FIREHOSE_SUPERUSER_PASSWORD is not set"
printf '%s' "$user" | grep -Eq '^[A-Za-z0-9_-]{3,64}$' || fail "PUBLIC_FIREHOSE_SUPERUSER must be 3-64 letters, digits, - or _"
printf '%s' "$public" | grep -Eq '^[A-Za-z0-9.-]+:[0-9]{1,5}$' || fail "PUBLIC_FIREHOSE_PUBLIC_ADDRESS must be host:port"
[ -n "${PUBLIC_FIREHOSE_TLS_CERT_PEM:-}" ] || fail "PUBLIC_FIREHOSE_TLS_CERT_PEM is not set"
[ -n "${PUBLIC_FIREHOSE_TLS_KEY_PEM:-}" ] || fail "PUBLIC_FIREHOSE_TLS_KEY_PEM is not set"
private="${PUBLIC_BROKER_PRIVATE_HOST:-redpanda-public.railway.internal}"
memory="${PUBLIC_BROKER_MEMORY:-1G}"
public_host="${public%:*}"; public_port="${public##*:}"

umask 077
certs=/etc/redpanda/certs
mkdir -p "$certs"
# Railway may keep line breaks as \n; restore them.
printf '%s\n' "$PUBLIC_FIREHOSE_TLS_CERT_PEM" | sed 's/\\n/\n/g' > "$certs/node.crt"
printf '%s\n' "$PUBLIC_FIREHOSE_TLS_KEY_PEM" | sed 's/\\n/\n/g' > "$certs/node.key"

cat > /etc/redpanda/redpanda.yaml <<YAML
redpanda:
  data_directory: /var/lib/redpanda/data
  node_id: 0
  empty_seed_starts_cluster: true
  seed_servers: []
  rpc_server: { address: 0.0.0.0, port: 33145 }
  advertised_rpc_api: { address: ${private}, port: 33145 }
  kafka_api:
    - { name: internal, address: 0.0.0.0, port: 9092, authentication_method: sasl }
    - { name: external, address: 0.0.0.0, port: 9093, authentication_method: sasl }
  advertised_kafka_api:
    - { name: internal, address: ${private}, port: 9092 }
    - { name: external, address: ${public_host}, port: ${public_port} }
  kafka_api_tls:
    - { name: external, enabled: true, cert_file: ${certs}/node.crt, key_file: ${certs}/node.key, require_client_auth: false }
  admin:
    - { address: 0.0.0.0, port: 9644 }
  developer_mode: false
YAML

# Read on the cluster's first start only. Authorization is on from the start, so
# no account (but the superuser) can do anything an ACL does not grant.
cat > /etc/redpanda/.bootstrap.yaml <<YAML
superusers: [ "${user}" ]
kafka_enable_authorization: true
admin_api_require_auth: true
auto_create_topics_enabled: false
default_topic_replications: 1
write_caching_default: "false"
YAML

export RP_BOOTSTRAP_USER="${user}:${pass}:SCRAM-SHA-512"
rpk redpanda mode production >/dev/null
exec rpk redpanda start --config /etc/redpanda/redpanda.yaml --smp 1 --memory "$memory" --reserve-memory 0M \
  --overprovisioned --check=false \
  --pandaproxy-addr 127.0.0.1:8082 --schema-registry-addr 127.0.0.1:8081
