#!/bin/sh
# Runs the boot script of the layer that layer.sh applies, in the background.
# Claude Code starts both SessionStart entries together, so this waits for
# applied.json to record this session start. A boot script runs once per
# machine and version. A failure exits 2, which wakes Claude with a fixed
# notice on stderr. The notice names the log and never quotes it, so the
# script's output (which can hold anything it fetched) reaches Claude only
# when Claude reads the log.

[ "${CLOUD_LAYERS:-}" = 1 ] && [ -n "${CLOUD_ARTIFACTS_URL:-}" ] || exit 0
command -v jq >/dev/null 2>&1 || exit 0

state_directory="${CLOUD_LAYERS_STATE:-$HOME/.local/state/cloud-layers}"
applied_file="$state_directory/applied.json"
# Equal to this entry's timeout in hooks.json, which a test checks.
hook_seconds=540
wait_seconds="${CLOUD_LAYERS_BOOT_WAIT_SECONDS:-200}"
limit_seconds="${CLOUD_LAYERS_BOOT_SECONDS:-300}"
started=$(date +%s)
session_id=$(jq -r '.session_id // empty' 2>/dev/null)

# The hooks start together, so this run's record may predate this hook by a
# moment. The session id keeps another session's record out.
is_current_run() {
  jq -e --argjson started "$started" --arg session_id "$session_id" \
    '(.applied_at | fromdateiso8601) >= $started - 5
     and ($session_id == "" or .session_id == $session_id)' "$applied_file" >/dev/null 2>&1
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
directory=$(field directory)

# Creating the version's folder claims the boot, so a second session start
# never runs the same version again, even after a later version.
run_directory="$state_directory/boots/$package/$version"
mkdir -p "${run_directory%/*}" && mkdir "$run_directory" 2>/dev/null || exit 0
boot_file="$run_directory/boot.json"
log_file="$run_directory/boot.log"
started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)

record_boot() {
  state=$(mktemp "$run_directory/boot.XXXXXX") || return 0
  jq --null-input \
    --arg package "$package" --arg version "$version" --arg script "$script" \
    --arg status "$1" --argjson exit_code "${2:-null}" \
    --arg started_at "$started_at" --arg finished_at "${3:-}" --arg log "$log_file" \
    '{package: $package, version: $version, script: $script, status: $status,
      exit_code: $exit_code, started_at: $started_at,
      finished_at: (if $finished_at == "" then null else $finished_at end), log: $log}' \
    >"$state" && mv "$state" "$boot_file"
}

notify() {
  printf 'cloud-layers: the boot script of %s %s %s. The rest of the layer applied. Its output is in %s.\n' \
    "$package" "$version" "$1" "$log_file" >&2
  exit 2
}

if ! command -v timeout >/dev/null 2>&1; then
  : >"$log_file"
  record_boot skipped
  notify "did not run, since timeout is not on PATH"
fi

# The script's limit ends early enough for this hook to record and report it.
budget=$((hook_seconds - 30 - ($(date +%s) - started)))
[ "$limit_seconds" -le "$budget" ] || limit_seconds=$budget
record_boot running

working_directory="$directory/repos"
[ -d "$working_directory" ] || working_directory=$directory
bin_directory="$HOME/.local/bin"
case ":$PATH:" in
  *":$bin_directory:"*) ;;
  *) PATH="$bin_directory:$PATH" ;;
esac

boot_started=$(date +%s)
(cd "$working_directory" && LAYER_DIR="$directory" LAYER_VERSION="$version" \
  exec timeout --kill-after=10 "$limit_seconds" bash "$script") </dev/null >"$log_file" 2>&1
exit_code=$?
seconds=$(($(date +%s) - boot_started))
finished_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)

if [ "$exit_code" -eq 0 ]; then
  record_boot ok 0 "$finished_at"
  exit 0
fi

# timeout exits 124, or 137 after it kills the script, but a script can exit
# 124 on its own, so the elapsed time decides.
if [ "$seconds" -ge "$limit_seconds" ] && { [ "$exit_code" -eq 124 ] || [ "$exit_code" -eq 137 ]; }; then
  record_boot timed-out "$exit_code" "$finished_at"
  notify "ran past its $limit_seconds-second limit and was stopped"
fi

record_boot failed "$exit_code" "$finished_at"
notify "failed with exit code $exit_code after $seconds seconds"
