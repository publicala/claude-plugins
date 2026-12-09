#!/bin/sh
# Installs each package in CLOUD_ARTIFACTS_PACKAGES from the artifact store
# at CLOUD_ARTIFACTS_URL. Reports one line per package as session context, and
# always exits 0 so a store outage never blocks a session.

[ -n "${CLOUD_ARTIFACTS_URL:-}" ] || exit 0
[ -n "${CLOUD_ARTIFACTS_PACKAGES:-}" ] || exit 0

# The hook runs this file by its full path, so $0 names its directory.
# shellcheck source=store.sh
. "${0%/*}/store.sh"
# shellcheck source=layer-ownership.sh
. "${0%/*}/layer-ownership.sh"

prefer_shared_executables=${1:-}

# The environment's network secret replaces this placeholder on the way out,
# so the real token never enters the session.
store_token="${CLOUD_ARTIFACTS_TOKEN:-network-secret}"
store_url="${CLOUD_ARTIFACTS_URL%/}"
install_root="${CLOUD_ARTIFACTS_HOME:-$HOME/.local/share/cloud-artifacts}"
skills_directory="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"
# Stays under the hook's 120 s timeout, which discards all output when it fires.
store_deadline=$(($(date +%s) + ${CLOUD_ARTIFACTS_BUDGET_SECONDS:-100}))
bin_directory="$HOME/.local/bin"

report_file=$(mktemp) || exit 0
trap 'rm -f "$report_file"' EXIT
skills_changed=false

report() {
  printf 'cloud-artifacts: %s\n' "$*" >>"$report_file"
}

# Skill discovery runs before SessionStart hooks finish, so a hook that links
# a skill asks Claude Code to scan again.
print_hook_output() {
  if ! command -v jq >/dev/null 2>&1; then
    cat "$report_file"
    return
  fi

  [ -s "$report_file" ] || [ "$skills_changed" = true ] || return 0

  jq --null-input --rawfile context "$report_file" --argjson reload "$skills_changed" \
    '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $context, reloadSkills: $reload}}'
}

add_bin_directory_to_path() {
  [ -n "${CLAUDE_ENV_FILE:-}" ] || return 0

  case ":$PATH:" in
    *":$bin_directory:"*) return 0 ;;
  esac

  quoted_bin_directory=$(jq -nr --arg path "$bin_directory" '$path | @sh') || return 0
  # $PATH expands when the session sources the file.
  # shellcheck disable=SC2016
  printf 'export PATH=%s:"$PATH"\n' "$quoted_bin_directory" >>"$CLAUDE_ENV_FILE"
}

# Links the package's skill and executables. A real directory or file
# someone put there stays untouched.
link_package() {
  package=$1
  destination=$2

  if [ ! -f "$destination/SKILL.md" ]; then
    unlink_previous_skill "$package"
  elif [ -e "$skills_directory/$package" ] && [ ! -L "$skills_directory/$package" ]; then
    report "$package: $skills_directory/$package exists and is not a link, so the skill was not linked"
  else
    mkdir -p "$skills_directory"
    ln -sfn "$destination" "$skills_directory/$package"
    skills_changed=true
  fi

  unlink_previous_executables "$package"

  [ -d "$destination/bin" ] || return 0
  mkdir -p "$bin_directory"

  for executable in "$destination"/bin/*; do
    [ -f "$executable" ] && [ -x "$executable" ] || continue
    target="$bin_directory/$(basename "$executable")"

    if [ -e "$target" ] && [ ! -L "$target" ] &&
      ! { [ "$prefer_shared_executables" = --prefer-shared-executables ] && is_layer_wrapper "$target"; }; then
      report "$package: $target exists and is not a link, so it was not replaced"
    else
      ln -sfn "$executable" "$target"
    fi
  done
}

# Removes the skill link an earlier version created, when the installed
# version ships no skill.
unlink_previous_skill() {
  link="$skills_directory/$1"
  [ -L "$link" ] || return 0

  case "$(readlink "$link")" in
    "$install_root/$1/"*)
      rm -f "$link"
      skills_changed=true
      ;;
  esac
}

# Removes the links an earlier version of the package created, so an
# executable a release drops stops resolving.
unlink_previous_executables() {
  for link in "$bin_directory"/*; do
    [ -L "$link" ] || continue

    case "$(readlink "$link")" in
      "$install_root/$1/"*) rm -f "$link" ;;
    esac
  done
}

install_package() {
  package=$1

  case "$package" in
    '' | *[!a-z0-9-]* | -*)
      report "skipped '$package': a package name uses lowercase letters, digits and hyphens"
      return 0
      ;;
  esac

  if ! store_install "$package" "$install_root"; then
    report "$store_problem"
    return 0
  fi

  link_package "$package" "$store_destination"

  if [ "$store_downloaded" = true ]; then
    report "$package $store_version installed at $store_destination"
  else
    report "$package $store_version ready at $store_destination"
  fi
}

install_packages() {
  if ! command -v jq >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
    report "curl and jq are required, so nothing was installed"
    return 0
  fi

  if ! store_platform=$(store_detect_platform); then
    report "unsupported platform $(uname -s) $(uname -m), so nothing was installed"
    return 0
  fi

  for package in $(printf '%s' "$CLOUD_ARTIFACTS_PACKAGES" | tr ',' ' '); do
    if [ "$(store_seconds_left)" -lt 5 ]; then
      report "$package: skipped, the install ran out of its time budget"
      continue
    fi

    install_package "$package"
  done

  add_bin_directory_to_path
}

install_packages
print_hook_output
exit 0
