# shellcheck shell=sh
# Finds the commands the hooks depend on. A hook sources this file.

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
