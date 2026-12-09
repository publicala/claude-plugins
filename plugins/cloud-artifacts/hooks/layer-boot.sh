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

# A limit of 0 turns timeout off, so anything but a positive number takes the default.
positive_seconds() {
  case "$1" in
    '' | *[!0-9]*) printf '%s' "$2" ;;
    *) if [ "$1" -gt 0 ]; then printf '%s' "$1"; else printf '%s' "$2"; fi ;;
  esac
}

wait_seconds=$(positive_seconds "${CLOUD_LAYERS_BOOT_WAIT_SECONDS:-}" 200)
limit_seconds=$(positive_seconds "${CLOUD_LAYERS_BOOT_SECONDS:-}" 300)
started=$(date +%s)
session_id=$(jq -r '.session_id // empty' 2>/dev/null)

# The hooks start together, so this run's record may predate this hook by a
# moment. The session id keeps another session's record out.
current_record() {
  jq -ce --argjson started "$started" --arg session_id "$session_id" '
    select((.applied_at | fromdateiso8601) >= $started - 5
      and ($session_id == "" or .session_id == $session_id))
    | {status, package, version, directory, boot}' "$applied_file" 2>/dev/null
}

until record=$(current_record); do
  [ $(($(date +%s) - started)) -lt "$wait_seconds" ] || exit 0
  sleep 1
done

field() {
  printf '%s' "$record" | jq -r --arg key "$1" '.[$key] // empty'
}

[ "$(field status)" = applied ] || exit 0
script=$(field boot)
[ -n "$script" ] || exit 0
package=$(field package)
version=$(field version)
directory=$(field directory)

absolute_command() {
  found=$(command -v "$1") || return 1
  case "$found" in
    /*) printf '%s' "$found" ;;
    *) printf '%s/%s' "$PWD" "$found" ;;
  esac
}

# Resolved before the layer's commands join PATH and the script's directory
# changes. timeout needs --verbose, which marks a stopped script.
if ! timeout_command=$(absolute_command timeout) || ! bash_command=$(absolute_command bash) ||
  ! "$timeout_command" --verbose --kill-after=1 5 true >/dev/null 2>&1; then
  printf 'cloud-layers: the boot script of %s %s did not run, since it needs bash and a timeout with --verbose on PATH. The rest of the layer applied.\n' \
    "$package" "$version" >&2
  exit 2
fi

# Creating the claim file claims the boot, so a second session start never
# runs the same version again, even after a later version. The shell creates
# it with O_EXCL: some mkdir builds exit 0 for a folder made at the same time.
run_directory="$state_directory/boots/$package/$version"
mkdir -p "$run_directory" && (set -C && : >"$run_directory/claim") 2>/dev/null || exit 0
boot_file="$run_directory/boot.json"
log_file="$run_directory/boot.log"
runner_file="$run_directory/timeout.log"
started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)

record_boot() {
  state=$(mktemp "$run_directory/boot.XXXXXX") || return 0
  jq --null-input \
    --arg package "$package" --arg version "$version" --arg script "$script" \
    --arg status "$1" --argjson exit_code "${2:-null}" --argjson limit "$limit_seconds" \
    --arg started_at "$started_at" --arg finished_at "${3:-}" --arg log "$log_file" \
    '{package: $package, version: $version, script: $script, status: $status,
      exit_code: $exit_code, limit_seconds: $limit, started_at: $started_at,
      finished_at: (if $finished_at == "" then null else $finished_at end), log: $log}' \
    >"$state" && mv "$state" "$boot_file"
}

notify() {
  printf 'cloud-layers: the boot script of %s %s %s. The rest of the layer applied. Its output is in %s.\n' \
    "$package" "$version" "$1" "$log_file" >&2
  exit 2
}

# The script's limit ends early enough for this hook to record and report it.
budget=$((hook_seconds - 30 - ($(date +%s) - started)))
[ "$limit_seconds" -le "$budget" ] || limit_seconds=$budget
[ "$limit_seconds" -gt 0 ] || limit_seconds=1
record_boot running

working_directory="$directory/repos"
[ -d "$working_directory" ] || working_directory=$directory
bin_directory="$HOME/.local/bin"
boot_path=$PATH
case ":$PATH:" in
  *":$bin_directory:"*) ;;
  *) boot_path="$bin_directory:$PATH" ;;
esac

# The script writes to its own log, so timeout's line in runner_file is the
# only thing there.
boot_started=$(date +%s)
# shellcheck disable=SC2016 # The inner bash expands its own arguments.
(cd "$working_directory" && PATH="$boot_path" LAYER_DIR="$directory" LAYER_VERSION="$version" \
  exec "$timeout_command" --verbose --kill-after=10 "$limit_seconds" \
  "$bash_command" -c 'exec "$0" "$1" >"$2" 2>&1' "$bash_command" "$script" "$log_file") \
  </dev/null >"$runner_file" 2>&1
exit_code=$?
seconds=$(($(date +%s) - boot_started))
finished_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)

if [ "$exit_code" -eq 0 ]; then
  record_boot ok 0 "$finished_at"
  exit 0
fi

# A script can exit 124 on its own, so the line --verbose writes when the
# limit runs out tells the two apart.
if [ -s "$runner_file" ]; then
  record_boot timed-out "$exit_code" "$finished_at"
  notify "ran past its $limit_seconds-second limit and was stopped"
fi

record_boot failed "$exit_code" "$finished_at"
notify "failed with exit code $exit_code after $seconds seconds"
