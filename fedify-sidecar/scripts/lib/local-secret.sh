#!/usr/bin/env sh
# Sourced by the local dev scripts; see ensure_local_secret below.

# Make sure a local-only secret exists. An empty variable is filled from the
# last NAME= line already in the given env file (so a later env file with an
# empty NAME= line can't throw it away); only when there is none is a fresh
# random value generated and appended to the file (mode 600, gitignored), so
# every local service started from this workspace shares it.
# There is deliberately no fixed default: a literal checked into the repo
# would be a working credential on any server that forgot to set its own.
ensure_local_secret() {
  name="$1"
  file="$2"
  eval "current=\${$name:-}"
  if [ -z "$current" ] && [ -f "$file" ]; then
    current=$(sed -n "s/^${name}=//p" "$file" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/")
  fi
  if [ -z "$current" ]; then
    current=$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')
    [ ${#current} -eq 64 ] || { printf '%s\n' "could not generate $name" >&2; exit 1; }
    [ -f "$file" ] || (umask 077 && : > "$file")
    chmod 600 "$file" 2>/dev/null || true
    # Keep the file line-based even if its last line has no newline.
    if [ -s "$file" ] && [ -n "$(tail -c 1 "$file")" ]; then
      printf '\n' >> "$file"
    fi
    printf '%s=%s\n' "$name" "$current" >> "$file"
  fi
  eval "$name=\$current"
  export "$name"
}
