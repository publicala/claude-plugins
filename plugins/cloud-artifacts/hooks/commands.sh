# shellcheck shell=sh disable=SC2154 # The sourcing hook sets command_log and command_deadline.
# Finds and runs the commands the hooks depend on. A hook sources this file.
# Before it calls run_until_deadline, it sets command_log and
# command_deadline (epoch seconds).

# The epoch second $1 seconds from now, or CLOUD_ARTIFACTS_DEADLINE when that
# comes first. session-start.sh sets it, so the shared install and the layer
# both end inside the hook's timeout, which discards all output when it fires.
deadline_within() {
  deadline_candidate=$(($(date +%s) + $1))

  # Shell arithmetic reads a leading 0 as octal, and epoch seconds have none.
  case "${CLOUD_ARTIFACTS_DEADLINE:-}" in
    '' | 0* | *[!0-9]*) ;;
    *) [ "$CLOUD_ARTIFACTS_DEADLINE" -ge "$deadline_candidate" ] || deadline_candidate=$CLOUD_ARTIFACTS_DEADLINE ;;
  esac

  printf '%s\n' "$deadline_candidate"
}

# PATH without ~/.local/bin, where the layer's commands and the shared
# packages' executables live, so none of them can stand in for a command a
# hook runs.
trusted_path() (
  set -f
  IFS=:
  trusted=

  for entry in $PATH; do
    [ "${entry%/}" = "$HOME/.local/bin" ] || trusted="${trusted:+$trusted:}$entry"
  done

  printf '%s\n' "$trusted"
)

# Prints the absolute path of a command found on trusted_path.
resolve_command() {
  # shellcheck disable=SC2016 # The inner sh expands its own argument.
  resolved_command=$(/usr/bin/env PATH="$(trusted_path)" /bin/sh -c 'command -v "$1"' sh "$1") || return 1

  case "$resolved_command" in
    /*) printf '%s\n' "$resolved_command" ;;
    *) printf '%s/%s\n' "$PWD" "$resolved_command" ;;
  esac
}

# Runs a command with its input closed, appends its output to the file $1 and
# its errors to command_log, and stops it at command_deadline. Neither stream
# reaches the hook's stdout, which Claude Code reads as JSON. Returns the
# command's status, or 124 when the deadline stopped it or had passed.
run_until_deadline() {
  run_output=$1
  shift
  run_seconds=$((command_deadline - $(date +%s)))

  if [ "$run_seconds" -lt 1 ]; then
    printf 'Not started, the session start deadline passed: %s\n' "$*" >>"$command_log"
    return 124
  fi

  "$@" </dev/null >>"$run_output" 2>>"$command_log" &
  run_pid=$!

  # The watchdog holds none of the hook's streams, so it never keeps Claude
  # Code waiting, even when it outlives the hook. It exits 1 once it has
  # stopped the command.
  (
    stopped=0
    trap 'kill "$nap" 2>/dev/null; exit "$stopped"' TERM
    sleep "$run_seconds" &
    nap=$!
    wait "$nap"
    stopped=1
    kill -TERM "$run_pid" 2>/dev/null
    sleep 2 &
    nap=$!
    wait "$nap"
    kill -KILL "$run_pid" 2>/dev/null
    exit 1
  ) </dev/null >/dev/null 2>&1 &
  run_watchdog=$!

  # bash names a killed job on stderr when it reaps it.
  wait "$run_pid" 2>/dev/null
  run_status=$?
  kill -TERM "$run_watchdog" 2>/dev/null
  # A watchdog stopped before it set its trap exits 143.
  run_watchdog_status=0
  wait "$run_watchdog" || run_watchdog_status=$?

  if [ "$run_watchdog_status" -eq 1 ]; then
    printf 'Stopped at the session start deadline: %s\n' "$*" >>"$command_log"
    return 124
  fi

  return "$run_status"
}
