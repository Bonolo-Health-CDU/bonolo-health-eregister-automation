#!/usr/bin/env bash
# Adds EREGISTER_<CODE>_PASSWORD to .env, with a fresh random value, for every
# facility in openhim/facility-clients.json that doesn't have one yet. Existing
# passwords are never changed. Prints the variable names it adds, never the
# values. Then run ./scripts/setup-openhim.sh to create the clients.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ ! -f .env ]]; then
  echo "No .env here: create it first (scripts/new-env.sh on a server)." >&2
  exit 1
fi

added=0
while IFS=$'\t' read -r code name; do
  var="EREGISTER_$(tr 'a-z-' 'A-Z_' <<<"$code")_PASSWORD"
  grep -q "^$var=" .env && continue
  if (( added == 0 )); then
    printf '\n# eRegister facility clients (openhim/facility-clients.json)\n' >> .env
  fi
  printf '%s=%s\n' "$var" "$(openssl rand -hex 24)" >> .env
  echo "  added $var ($name)"
  added=$((added + 1))
done < <(jq -r '.[] | [.code, .name] | @tsv' openhim/facility-clients.json)

echo "$added facility password(s) added to .env."
