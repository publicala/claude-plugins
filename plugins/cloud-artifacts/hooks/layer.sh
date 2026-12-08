#!/bin/sh
# Applies the session owner's layer from the artifact store: the package
# env-layer-<id>, where <id> is the local part of the Claude account's email.
# Links its skills, commands and executables, and hands its CLAUDE.md to
# Claude. Records what it applied in applied.json, and always exits 0 so a
# store outage never blocks a session.

[ "${CLOUD_LAYERS:-}" = 1 ] || exit 0
[ -n "${CLOUD_ARTIFACTS_URL:-}" ] || exit 0

# shellcheck source=store.sh
. "$(dirname "$0")/store.sh"

# The environment's network secret replaces this placeholder on the way out,
# so the real token never enters the session.
store_token="${CLOUD_ARTIFACTS_TOKEN:-network-secret}"
store_url="${CLOUD_ARTIFACTS_URL%/}"
# Stays under the hook's 60 s timeout, which discards all output when it fires.
store_deadline=$(($(date +%s) + ${CLOUD_LAYERS_BUDGET_SECONDS:-45}))
layers_root="${CLOUD_LAYERS_HOME:-$HOME/.local/share/cloud-layers}"
state_directory="${CLOUD_LAYERS_STATE:-$HOME/.local/state/cloud-layers}"
skills_directory="$HOME/.claude/skills"
commands_directory="$HOME/.claude/commands"
bin_directory="$HOME/.local/bin"

work=$(mktemp -d) || exit 0
trap 'rm -rf "$work"' EXIT
: >"$work/report"
: >"$work/skills"
: >"$work/commands"
: >"$work/bin"
: >"$work/skipped"

email=''
id=''
package=''
version=''
destination=''
status=failed

report() {
  printf 'cloud-layers: %s\n' "$*" >>"$work/report"
}

skip() {
  printf '%s\n' "$*" >>"$work/skipped"
  report "$package: $*"
}

# Reads the email of the Claude account the session runs as.
account_email() {
  for config in "${CLAUDE_CONFIG_DIR:+$CLAUDE_CONFIG_DIR/.claude.json}" "$HOME/.claude.json"; do
    [ -n "$config" ] && [ -f "$config" ] || continue
    jq -r '.oauthAccount.emailAddress // empty' "$config" 2>/dev/null | tr '[:upper:]' '[:lower:]'
    return 0
  done
}

# A path from the manifest stays inside the package.
is_package_path() {
  case "$1" in
    '' | /* | .. | ../* | */.. | */../* | *"'"*) return 1 ;;
  esac
}

is_package_link() {
  case "$(readlink "$1")" in
    "$layers_root/$package/"*) return 0 ;;
  esac

  return 1
}

sed_escape() {
  printf '%s' "$1" | sed -e 's/[\\|&]/\\&/g'
}

# Claude Code resolves ${CLAUDE_SKILL_DIR} to the link's path and leaves
# ${CLAUDE_PLUGIN_ROOT} as it is outside a plugin, so the hook writes the
# real paths into the file before linking it.
resolve_paths() {
  file=$1
  skill_directory=$2
  plugin_root=$3

  sed -e "s|[\$]{CLAUDE_SKILL_DIR}|$(sed_escape "$skill_directory")|g" \
    -e "s|[\$]{CLAUDE_PLUGIN_ROOT}|$(sed_escape "${plugin_root:-$skill_directory}")|g" \
    "$file" >"$file.resolved" && mv "$file.resolved" "$file"
}

# Links one entry into a directory Claude Code reads. A real file or a link
# into another package stays untouched.
link_entry() {
  kind=$1
  source=$2
  target_directory=$3
  name=$4
  list="$work/${kind}s"
  target="$target_directory/$name"

  if grep -Fqx "$name" "$list"; then
    skip "two ${kind}s of the layer are named $name, so the second was not linked"
    return 1
  fi

  if [ -L "$target" ] && ! is_package_link "$target"; then
    skip "$target links to another package, so the $kind $name was not linked"
    return 1
  fi

  if [ -e "$target" ] && [ ! -L "$target" ]; then
    skip "$target exists and is not a link, so the $kind $name was not linked"
    return 1
  fi

  mkdir -p "$target_directory" && ln -sfn "$source" "$target" || return 1
  printf '%s\n' "$name" >>"$list"
  touch "$work/skills-changed"
}

link_skill() {
  directory=$1
  plugin_root=$2
  resolve_paths "$directory/SKILL.md" "$directory" "$plugin_root"
  link_entry skill "$directory" "$skills_directory" "$(basename "$directory")"
}

# A folder that holds SKILL.md is one skill. Any other folder holds one
# skill per subfolder.
link_skill_folder() {
  folder=$1
  plugin_root=$2

  if [ -f "$folder/SKILL.md" ]; then
    link_skill "$folder" "$plugin_root"
    return 0
  fi

  for skill in "$folder"/*/; do
    skill=${skill%/}
    [ -f "$skill/SKILL.md" ] && link_skill "$skill" "$plugin_root"
  done
}

link_plugin() {
  plugin_root=$1

  [ -d "$plugin_root/skills" ] && link_skill_folder "$plugin_root/skills" "$plugin_root"

  for command in "$plugin_root"/commands/*.md; do
    [ -f "$command" ] || continue
    resolve_paths "$command" "$plugin_root" "$plugin_root"
    link_entry command "$command" "$commands_directory" "$(basename "$command")"
  done
}

# Writes a command that runs a file of the package. The second line marks
# it as this package's, so a later version can replace or remove it.
write_executable() {
  name=$1
  file=$2
  runner=$3
  target="$bin_directory/$name"

  if [ -L "$target" ] || { [ -e "$target" ] && [ "$(sed -n 2p "$target")" != "# cloud-layers: $package" ]; }; then
    skip "$target exists and the layer did not write it, so the command $name was not written"
    return 1
  fi

  mkdir -p "$bin_directory" || return 1

  # The runner expands when the command runs, so it reads the session's
  # CLOUD_LAYERS_PHP.
  # shellcheck disable=SC2016
  case "$runner" in
    php) printf '#!/bin/sh\n# cloud-layers: %s\nexec "${CLOUD_LAYERS_PHP:-php}" '"'%s'"' "$@"\n' "$package" "$file" ;;
    *) printf '#!/bin/sh\n# cloud-layers: %s\nexec '"'%s'"' "$@"\n' "$package" "$file" ;;
  esac >"$target.new" && chmod 0755 "$target.new" && mv "$target.new" "$target" || return 1

  printf '%s\n' "$name" >>"$work/bin"
}

# Removes what an earlier version of the layer linked or wrote and this one
# no longer has.
remove_dropped() {
  for link in "$skills_directory"/* "$commands_directory"/*; do
    if [ ! -L "$link" ] || ! is_package_link "$link"; then
      continue
    fi
    grep -Fqx "$(basename "$link")" "$work/skills" "$work/commands" && continue
    rm -f "$link"
    touch "$work/skills-changed"
  done

  for file in "$bin_directory"/*; do
    [ -f "$file" ] && [ ! -L "$file" ] || continue
    [ "$(sed -n 2p "$file")" = "# cloud-layers: $package" ] || continue
    grep -Fqx "$(basename "$file")" "$work/bin" || rm -f "$file"
  done
}

add_bin_directory_to_path() {
  [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -s "$work/bin" ] || return 0

  case ":$PATH:" in
    *":$bin_directory:"*) return 0 ;;
  esac

  # $PATH expands when the session sources the file.
  # shellcheck disable=SC2016
  printf 'export PATH="%s:$PATH"\n' "$bin_directory" >>"$CLAUDE_ENV_FILE"
}

apply_layer() {
  manifest="$destination/manifest.json"

  if ! jq -e 'type == "object"' "$manifest" >/dev/null 2>&1; then
    report "$package $version: the package has no valid manifest.json, so nothing was applied"
    return 1
  fi

  jq -r '.skills[]? | strings' "$manifest" >"$work/manifest-skills"
  while IFS= read -r path; do
    if ! is_package_path "$path" || [ ! -d "$destination/$path" ]; then
      skip "the skills folder '$path' is not a folder of the package"
      continue
    fi
    link_skill_folder "$destination/$path" ''
  done <"$work/manifest-skills"

  jq -r '.plugins[]?.path | strings' "$manifest" >"$work/manifest-plugins"
  while IFS= read -r path; do
    if ! is_package_path "$path" || [ ! -d "$destination/$path" ]; then
      skip "the plugin folder '$path' is not a folder of the package"
      continue
    fi
    link_plugin "$destination/$path"
  done <"$work/manifest-plugins"

  jq -r '.bin[]? | [.name, .run, (.with // "")] | @tsv' "$manifest" >"$work/manifest-bin"
  while IFS="$(printf '\t')" read -r name run runner; do
    case "$name" in
      '' | [!a-z0-9]* | *[!a-z0-9._-]*)
        skip "the command name '$name' is not valid, so it was not written"
        continue
        ;;
    esac

    if ! is_package_path "$run" || [ ! -f "$destination/$run" ]; then
      skip "the command $name runs '$run', which is not a file of the package"
      continue
    fi

    if [ -z "$runner" ] && [ ! -x "$destination/$run" ]; then
      skip "the command $name runs '$run', which is not executable"
      continue
    fi

    write_executable "$name" "$destination/$run" "$runner"
  done <"$work/manifest-bin"

  remove_dropped
  add_bin_directory_to_path

  claude_md=$(jq -r '.claude_md // empty' "$manifest")

  if [ -n "$claude_md" ] && is_package_path "$claude_md" && [ -f "$destination/$claude_md" ]; then
    {
      printf '\nInstructions from %s, the personal layer of %s (version %s). They add to the instructions of this session:\n\n' "$package" "$email" "$version"
      cat "$destination/$claude_md"
    } >"$work/context"
  fi

  report "$package $version applied. Skills: $(count "$work/skills"). Commands: $(count "$work/commands"). Executables: $(count "$work/bin")"
  status=applied
}

count() {
  wc -l <"$1" | tr -d ' '
}

# The highest version already unpacked, for a session the store cannot reach.
installed_version() {
  for directory in "$layers_root/$package"/*/; do
    [ -f "$directory/manifest.json" ] && basename "$directory"
  done | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1
}

fetch_layer() {
  if store_install "$package" "$layers_root"; then
    version=$store_version
    destination=$store_destination
    return 0
  fi

  case "$store_problem" in
    *"returned error: 404"*)
      status=none
      return 1
      ;;
  esac

  version=$(installed_version)

  if [ -z "$version" ]; then
    report "$store_problem"
    return 1
  fi

  destination="$layers_root/$package/$version"
  report "$store_problem. Applied the installed version $version"
}

main() {
  if ! command -v jq >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
    report "curl and jq are required, so no layer was applied"
    return 0
  fi

  if ! store_platform=$(store_detect_platform); then
    report "unsupported platform $(uname -s) $(uname -m), so no layer was applied"
    return 0
  fi

  email=$(account_email)

  if [ -z "$email" ]; then
    report "the Claude account's email is not in .claude.json, so no layer was applied"
    return 0
  fi

  if [ -n "${CLOUD_LAYERS_DOMAIN:-}" ] && [ "${email#*@}" != "$CLOUD_LAYERS_DOMAIN" ]; then
    status=none
    return 0
  fi

  id=${email%%@*}

  case "$id" in
    '' | -* | *[!a-z0-9-]*)
      report "the account's local part '$id' is not a layer name (lowercase letters, digits and hyphens), so no layer was applied"
      return 0
      ;;
  esac

  package="env-layer-$id"
  fetch_layer && apply_layer
}

record_state() {
  mkdir -p "$state_directory" || return 0
  state=$(mktemp "$state_directory/applied.XXXXXX") || return 0

  jq --null-input \
    --arg status "$status" --arg email "$email" --arg id "$id" \
    --arg package "$package" --arg version "$version" --arg directory "$destination" \
    --arg applied_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --arg claude_md "$(cat "$work/context" 2>/dev/null)" \
    --rawfile skills "$work/skills" --rawfile commands "$work/commands" \
    --rawfile bin "$work/bin" --rawfile skipped "$work/skipped" --rawfile report "$work/report" \
    'def lines: split("\n") | map(select(. != ""));
     {status: $status, email: $email, id: $id, package: $package, version: $version,
      directory: $directory, applied_at: $applied_at,
      skills: ($skills | lines), commands: ($commands | lines), executables: ($bin | lines),
      claude_md_characters: ($claude_md | length), skipped: ($skipped | lines), report: ($report | lines)}' \
    >"$state" && mv "$state" "$state_directory/applied.json"
}

print_hook_output() {
  cat "$work/context" >>"$work/report" 2>/dev/null
  reload=false
  [ -f "$work/skills-changed" ] && reload=true
  [ -s "$work/report" ] || [ "$reload" = true ] || return 0

  jq --null-input --rawfile context "$work/report" --argjson reload "$reload" \
    '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $context, reloadSkills: $reload}}'
}

main
record_state
if command -v jq >/dev/null 2>&1; then
  print_hook_output
else
  cat "$work/report"
fi
exit 0
