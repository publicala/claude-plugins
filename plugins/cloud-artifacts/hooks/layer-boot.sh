#!/bin/sh
# Runs the boot script of the layer that layer.sh applies, in the background.
# Claude Code starts both SessionStart entries together, so this waits for the
# run's applied.json first. A boot script runs once per machine and version.
# A failure exits 2, which wakes Claude with a fixed notice on stderr. The
# notice names the log and never quotes it, so the script's output (which can
# hold anything it fetched) reaches Claude only when Claude reads the log.

[ "${CLOUD_LAYERS:-}" = 1 ] && [ -n "${CLOUD_ARTIFACTS_URL:-}" ] || exit 0
command -v jq >/dev/null 2>&1 || exit 0

state_directory="${CLOUD_LAYERS_STATE:-$HOME/.local/state/cloud-layers}"
applied_file="$state_directory/applied.json"
boot_file="$state_directory/boot.json"
log_file="$state_directory/boot.log"
wait_seconds="${CLOUD_LAYERS_BOOT_WAIT_SECONDS:-200}"
limit_seconds="${CLOUD_LAYERS_BOOT_SECONDS:-300}"
started=$(date +%s)

# A record from a few seconds before this hook started belongs to the same
# session start, since both hooks start together.
is_current_run() {
  jq -e --argjson started "$started" \
    '(.applied_at | fromdateiso8601) >= $started - 5' "$applied_file" >/dev/null 2>&1
}

until is_current_run; do
  [ $(($(date +%s) - started)) -lt "$wait_seconds" ] || exit 0
  sleep 1
done

record=$(jq -c '{status, package, version, directory, boot}' "$applied_file") || exit 0
field() {
  printf '%s' "$record" | jq -r --arg key "$1" '.[$key] // empty'
}

[ "$(field status)" = applied ] || exit 0
script=$(field boot)
[ -n "$script" ] || exit 0
package=$(field package)
version=$(field version)

if [ -f "$boot_file" ] && jq -e --arg package "$package" --arg version "$version" \
  '.package == $package and .version == $version' "$boot_file" >/dev/null 2>&1; then
  exit 0
fi

record_boot() {
  state=$(mktemp "$state_directory/boot.XXXXXX") || return 0
  jq --null-input \
    --arg package "$package" --arg version "$version" --arg script "$script" \
    --arg status "$1" --argjson exit_code "${2:-null}" \
    --arg started_at "$started_at" --arg finished_at "${3:-}" --arg log "$log_file" \
    '{package: $package, version: $version, script: $script, status: $status,
      exit_code: $exit_code, started_at: $started_at,
      finished_at: (if $finished_at == "" then null else $finished_at end), log: $log}' \
    >"$state" && mv "$state" "$boot_file"
}

started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
record_boot running

directory=$(field directory)
working_directory="$directory/repos"
[ -d "$working_directory" ] || working_directory=$directory

limit=''
command -v timeout >/dev/null 2>&1 && limit="timeout --kill-after=10 $limit_seconds"

# shellcheck disable=SC2086 # $limit is the timeout command and its arguments.
(cd "$working_directory" && LAYER_DIR="$directory" LAYER_VERSION="$version" exec $limit bash "$script") \
  </dev/null >"$log_file" 2>&1
exit_code=$?
finished=$(date +%s)
finished_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
seconds=$((finished - started))

if [ "$exit_code" -eq 0 ]; then
  record_boot ok 0 "$finished_at"
  exit 0
fi

if [ -n "$limit" ] && { [ "$exit_code" -eq 124 ] || [ "$exit_code" -eq 137 ]; }; then
  record_boot timed-out "$exit_code" "$finished_at"
  problem="ran past its $limit_seconds-second limit and was stopped"
else
  record_boot failed "$exit_code" "$finished_at"
  problem="failed with exit code $exit_code"
fi

printf 'cloud-layers: the boot script of %s %s %s after %s seconds. The rest of the layer applied. Its output is in %s.\n' \
  "$package" "$version" "$problem" "$seconds" "$log_file" >&2
exit 2
