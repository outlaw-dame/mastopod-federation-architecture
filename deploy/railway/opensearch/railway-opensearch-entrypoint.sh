#!/bin/sh
set -eu
data=/usr/share/opensearch/data
# Initialize only the dedicated mounted data directory. Never recursively
# change ownership of existing persisted data or follow a symlink.
[ "$(id -u)" = 0 ] || { echo "Volume initializer requires uid 0" >&2; exit 1; }
[ -d "$data" ] && [ ! -L "$data" ] || { echo "Invalid OpenSearch data directory" >&2; exit 1; }
owner="$(stat -c '%u:%g' "$data")"
if [ "$owner" != "1000:1000" ]; then
  [ -z "$(find "$data" -mindepth 1 -maxdepth 1 -print -quit)" ] || {
    echo "Nonempty volume has unexpected ownership; operator review required" >&2; exit 1;
  }
  chown 1000:1000 "$data"
fi
chmod 0750 "$data"
# No root Java process, no supplementary groups, no privilege escalation.
exec setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs ./opensearch-docker-entrypoint.sh "$@"
