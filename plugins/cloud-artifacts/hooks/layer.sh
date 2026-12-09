#!/bin/sh
# Applies the session owner's layer from the artifact store: the package
# env-layer-<id>, where <id> is the local part of the Claude account's email.
# Links its skills, commands and executables, and hands its CLAUDE.md to
# Claude. Records what it applied in applied.json, and always exits 0 so a
# store outage never blocks a session.

state_directory="${CLOUD_LAYERS_STATE:-$HOME/.local/state/cloud-layers}"
state_file="$state_directory/applied.json"
disabled_reason=''
if [ "${CLOUD_LAYERS:-}" != 1 ]; then
  disabled_reason="CLOUD_LAYERS is off"
elif [ -z "${CLOUD_ARTIFACTS_URL:-}" ]; then
  disabled_reason="CLOUD_ARTIFACTS_URL is missing"
fi
[ -z "$disabled_reason" ] || [ -f "$state_file" ] || exit 0

# The hook runs this file by its full path, so $0 names its directory.
# shellcheck source=store.sh
. "${0%/*}/store.sh"
# shellcheck source=layer-ownership.sh
. "${0%/*}/layer-ownership.sh"

# The environment's network secret replaces this placeholder on the way out,
# so the real token never enters the session.
store_token="${CLOUD_ARTIFACTS_TOKEN:-network-secret}"
store_url="${CLOUD_ARTIFACTS_URL%/}"
layers_root="${CLOUD_LAYERS_HOME:-$HOME/.local/share/cloud-layers}"
layers_root=${layers_root%/}
config_directory="${CLAUDE_CONFIG_DIR-$HOME/.claude}"
skills_directory="$config_directory/skills"
commands_directory="$config_directory/commands"
bin_directory="$HOME/.local/bin"

work=$(mktemp -d) || exit 0
trap 'rm -rf "$work"' EXIT
: >"$work/report"
: >"$work/skills"
: >"$work/commands"
: >"$work/skills-kept"
: >"$work/commands-kept"
: >"$work/bin"
: >"$work/skipped"
: >"$work/context"

email=''
id=''
package=''
version=''
destination=''
boot_script=''
fallback_problem=''
status=failed
newline='
'

report() {
  printf 'cloud-layers: %s\n' "$*" >>"$work/report"
}

skip() {
  printf '%s\n' "$*" >>"$work/skipped"
  report "$package: $*"
}

# Cleanup keeps the earlier link of an entry the release declares but could
# not link. On macOS a failed ln -sfn has already removed it.
keep_earlier() {
  if is_layer_link "$3"; then
    kept_link "$2" "$3" >>"$work/$1s-kept"
    skip "unable to link the $1 $2, so its earlier version stays"
  else
    skip "unable to link the $1 $2"
  fi
}

# Names a link by its name in lowercase, since a case-insensitive disk finds
# it under a name in another case, and by its target.
kept_link() {
  printf '%s\t%s\n' "$(printf '%s' "$1" | LC_ALL=C tr '[:upper:]' '[:lower:]')" "$(readlink "$2")"
}

# Reads the email of the Claude account the session runs as. A profile
# CLAUDE_CONFIG_DIR selects keeps its own account file, even a missing one.
account_email() {
  account_file="${CLAUDE_CONFIG_DIR-$HOME}/.claude.json"
  [ -f "$account_file" ] || return 0
  jq -r '.oauthAccount.emailAddress // empty' "$account_file" 2>/dev/null | tr '[:upper:]' '[:lower:]'
}

is_package_path() {
  case "$1" in
    '' | /* | .. | ../* | */.. | */../*) return 1 ;;
  esac

  is_inside_package "$destination/$1"
}

is_inside_package() {
  # Keep a trailing line break in a filename distinct from realpath's newline.
  resolved=$(realpath "$1" 2>/dev/null && printf '.') || return 1
  resolved=${resolved%"$newline".}

  case "$resolved" in
    "$package_root" | "$package_root/"*) return 0 ;;
  esac

  return 1
}

is_layer_link() {
  [ -L "$1" ] || return 1

  case "$(readlink "$1")" in
    "$layers_root/"*) return 0 ;;
  esac

  return 1
}

sed_escape() {
  printf '%s' "$1" | sed -e 's/[\\|&]/\\&/g'
}

# Keep the package's Markdown intact so aliases can expand the same source
# with different plugin and skill paths.
expand_paths() (
  source=$1
  copy=$2
  skill_directory=$3
  plugin_root=$4

  mkdir -p "${copy%/*}" || return 1
  rewritten=$(mktemp "$copy.XXXXXX") || return 1
  trap 'rm -f "$rewritten"' EXIT

  sed -e "s|[\$]{CLAUDE_SKILL_DIR}|$(sed_escape "$skill_directory")|g" \
    -e "s|[\$]{CLAUDE_PLUGIN_ROOT}|$(sed_escape "${plugin_root:-$skill_directory}")|g" \
    "$source" >"$rewritten" && mv "$rewritten" "$copy"
)

link_skill_resources() (
  mkdir -p "$2" || return 1

  for resource in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    [ -e "$resource" ] || [ -L "$resource" ] || continue
    name=${resource##*/}
    [ "$name" != SKILL.md ] || continue
    ln -sfn "$resource" "$2/$name" || return 1
  done
)

link_entry() (
  kind=$1
  source=$2
  target_directory=$3
  name=$4
  skill_directory=$5
  plugin_root=$6
  list="$work/${kind}s"
  target="$target_directory/$name"

  case "$name" in
    *"$newline"*)
      skip "the $kind '$name' has a line break in its name"
      return 1
      ;;
  esac

  if grep -Fqx -- "$name" "$list"; then
    skip "two ${kind}s of the layer are named $name, so the second was not linked"
    return 1
  fi

  if [ -L "$target" ] && ! is_layer_link "$target"; then
    skip "$target links to another package, so the $kind $name was not linked"
    return 1
  fi

  if [ -e "$target" ] && [ ! -L "$target" ]; then
    skip "$target exists and is not a link, so the $kind $name was not linked"
    return 1
  fi

  markdown="$source"
  [ "$kind" != skill ] || markdown="$source/SKILL.md"

  # shellcheck disable=SC2016
  if grep -Fq -e '${CLAUDE_SKILL_DIR}' -e '${CLAUDE_PLUGIN_ROOT}' "$markdown"; then
    copy="$layers_root/.expanded/$package/$version/${kind}s/$name"
    if [ "$kind" = skill ]; then
      link_skill_resources "$source" "$copy" &&
        expand_paths "$markdown" "$copy/SKILL.md" "$skill_directory" "$plugin_root"
    else
      expand_paths "$markdown" "$copy" "$skill_directory" "$plugin_root"
    fi || {
      keep_earlier "$kind" "$name" "$target"
      return 1
    }
    source=$copy
  fi

  if ! { mkdir -p "${target%/*}" && ln -sfn "$source" "$target"; }; then
    keep_earlier "$kind" "$name" "$target"
    return 1
  fi
  printf '%s\n' "$name" >>"$list"
  touch "$work/skills-changed"
)

link_skill() (
  directory=$1
  if ! is_inside_package "$directory/SKILL.md"; then
    skip "the skill '${directory#"$destination/"}' has a SKILL.md outside the package"
    return 1
  fi

  [ -f "$directory/SKILL.md" ] || return 1
  link_entry skill "$directory" "$skills_directory" "${directory##*/}" "$directory" "$2"
)

# A folder that holds SKILL.md is one skill. Any other folder holds one
# skill per subfolder.
link_skill_folder() (
  folder=$1
  plugin_root=$2

  if [ -f "$folder/SKILL.md" ] || [ -L "$folder/SKILL.md" ]; then
    link_skill "$folder" "$plugin_root"
    return 0
  fi

  for skill in "$folder"/*; do
    [ -d "$skill" ] || [ -L "$skill" ] || continue

    if ! is_inside_package "$skill"; then
      skip "the skill '${skill#"$destination/"}' resolves outside the package"
      continue
    fi

    if [ -f "$skill/SKILL.md" ] || [ -L "$skill/SKILL.md" ]; then
      link_skill "$skill" "$plugin_root"
    fi
  done
)

link_plugin_commands() (
  command_folder=$1
  plugin_root=$2
  ancestors=$3

  for command in "$command_folder"/* "$command_folder"/.[!.]* "$command_folder"/..?*; do
    [ -d "$command" ] || [ -L "$command" ] || [ -f "$command" ] || continue
    relative=${command#"$plugin_root/commands/"}

    if ! is_inside_package "$command"; then
      skip "the plugin command path '${command#"$destination/"}' resolves outside the package"
      continue
    fi

    if [ -d "$command" ]; then
      case "$ancestors" in
        *"$newline$resolved$newline"*)
          skip "the plugin command folder '${command#"$destination/"}' links to an ancestor"
          continue
          ;;
      esac

      if [ -L "$commands_directory/$relative" ]; then
        skip "$commands_directory/$relative is a link, so its commands were not linked"
        continue
      fi

      link_plugin_commands "$command" "$plugin_root" "$ancestors$resolved$newline"
    else
      case "$command" in
        *.md)
          [ -f "$command" ] || continue
          link_entry command "$command" "$commands_directory" "$relative" "$plugin_root" "$plugin_root"
          ;;
      esac
    fi
  done
)

link_plugin() (
  plugin_root=$1

  for section in skills commands; do
    folder="$plugin_root/$section"
    [ -d "$folder" ] || [ -L "$folder" ] || continue

    if ! is_inside_package "$folder"; then
      skip "the plugin $section folder '${folder#"$destination/"}' resolves outside the package"
      continue
    fi

    [ -d "$folder" ] || continue
    case "$section" in
      skills) link_skill_folder "$folder" "$plugin_root" ;;
      commands) link_plugin_commands "$folder" "$plugin_root" "$newline$resolved$newline" ;;
    esac
  done
)

# Writes a command that runs a file of the package. The second line marks
# it as this package's, so a later version can replace or remove it.
write_executable() (
  name=$1
  file=$2
  runner=$3
  target="$bin_directory/$name"

  if { [ -L "$target" ] || [ -e "$target" ]; } && ! is_layer_wrapper "$target"; then
    skip "$target exists and the layer did not write it, so the command $name was not written"
    return 1
  fi

  mkdir -p "$bin_directory" || return 1
  quoted_file=$(jq -nr --arg file "$file" '$file | @sh') || return 1
  wrapper=$(mktemp "$bin_directory/.cloud-layers.XXXXXX") || return 1
  trap 'rm -f "$wrapper"' EXIT

  # The runner expands when the command runs, so it reads the session's
  # CLOUD_LAYERS_PHP.
  # shellcheck disable=SC2016
  case "$runner" in
    php) printf '#!/bin/sh\n# cloud-layers: %s\nexec "${CLOUD_LAYERS_PHP:-php}" %s "$@"\n' "$package" "$quoted_file" ;;
    *) printf '#!/bin/sh\n# cloud-layers: %s\nexec %s "$@"\n' "$package" "$quoted_file" ;;
  esac >"$wrapper" && chmod 0755 "$wrapper" && mv "$wrapper" "$target" || return 1

  printf '%s\n' "$name" >>"$work/bin"
)

remove_dropped_links() (
  directory=$1
  kind=$2

  while IFS= read -r link; do
    is_layer_link "$link" || continue
    grep -Fqx -- "${link#"$directory/"}" "$work/${kind}s" && continue
    grep -Fqx -- "$(kept_link "${link#"$directory/"}" "$link")" "$work/${kind}s-kept" && continue
    rm -f "$link" && touch "$work/skills-changed"
  done
)

remove_dropped() {
  printf '%s\n' "$skills_directory"/* "$skills_directory"/.[!.]* "$skills_directory"/..?* |
    remove_dropped_links "$skills_directory" skill
  if [ -d "$commands_directory" ]; then
    find -H "$commands_directory" -type l | remove_dropped_links "$commands_directory" command
  fi

  for file in "$bin_directory"/*; do
    is_layer_wrapper "$file" || continue
    grep -Fqx -- "${file##*/}" "$work/bin" || rm -f "$file"
  done
}

add_bin_directory_to_path() {
  [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -s "$work/bin" ] || return 0

  case ":$PATH:" in
    *":$bin_directory:"*) return 0 ;;
  esac

  quoted_bin_directory=$(jq -nr --arg path "$bin_directory" '$path | @sh') || return 0
  # $PATH expands when the session sources the file.
  # shellcheck disable=SC2016
  printf 'export PATH=%s:"$PATH"\n' "$quoted_bin_directory" >>"$CLAUDE_ENV_FILE"
}

read_manifest() {
  if ! is_inside_package "$destination/manifest.json" || [ ! -f "$destination/manifest.json" ]; then
    skip "manifest.json is not a file of the package"
    return 1
  fi

  manifest="$work/manifest.json"
  jq -es '
    def line: type == "string" and (test("[\u0000\r\n]") | not);
    def list(item): type == "array" and all(.[]; item);
    def optional(key; value): if has(key) then .[key] | value else true end;
    def plugin: type == "object" and (.path | line) and optional("name"; line);
    def executable: type == "object" and (.name | line) and (.run | line)
      and optional("with"; . == "" or . == "php");

    if length != 1 or (.[0] | type) != "object" then error("expected one object") else .[0] end |
    if   (optional("skills"; list(line)) | not)      then error("invalid skills")
    elif (optional("plugins"; list(plugin)) | not)  then error("invalid plugins")
    elif (optional("bin"; list(executable)) | not)    then error("invalid bin")
    elif (optional("claude_md"; line) | not)          then error("invalid claude_md")
    elif (optional("boot"; line) | not)               then error("invalid boot")
    else . end
  ' "$destination/manifest.json" >"$manifest" 2>"$work/manifest-error" &&
    # A trailing / or /. would leave the folder without a name.
    jq -r '.skills[]? | sub("(/\\.?)+$"; "")' "$manifest" >"$work/manifest-skills" &&
    jq -r '.plugins[]?.path | sub("(/\\.?)+$"; "")' "$manifest" >"$work/manifest-plugins" &&
    jq -r '.bin[]? | .name, .run, (.with // "")' "$manifest" >"$work/manifest-bin" &&
    claude_md=$(jq -r '.claude_md // empty' "$manifest") &&
    boot=$(jq -r '.boot // empty' "$manifest")
}

prepare_layer() {
  storage_root=$(realpath "$layers_root" 2>/dev/null) || return 1
  package_root="${storage_root%/}/$package/$version"

  if ! is_inside_package "$destination" || [ "$resolved" != "$package_root" ]; then
    skip "the release directory '$destination' resolves outside the package"
    return 1
  fi

  read_manifest && return 0
  report "$package $version: invalid manifest.json, so the release was skipped"
  [ ! -s "$work/manifest-error" ] || report "$(cat "$work/manifest-error")"
  return 1
}

apply_layer() {
  while IFS= read -r path; do
    if ! is_package_path "$path" || [ ! -d "$destination/$path" ]; then
      skip "the skills folder '$path' is not a folder of the package"
      continue
    fi
    link_skill_folder "$destination/$path" ''
  done <"$work/manifest-skills"

  while IFS= read -r path; do
    if ! is_package_path "$path" || [ ! -d "$destination/$path" ]; then
      skip "the plugin folder '$path' is not a folder of the package"
      continue
    fi
    link_plugin "$destination/$path"
  done <"$work/manifest-plugins"

  while IFS= read -r name && IFS= read -r run && IFS= read -r runner; do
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

  if [ -n "$boot" ]; then
    if is_package_path "$boot" && [ -f "$destination/$boot" ]; then
      boot_script="$destination/$boot"
    else
      skip "the boot script '$boot' is not a file of the package"
    fi
  fi

  if [ -n "$claude_md" ]; then
    if is_package_path "$claude_md" && [ -f "$destination/$claude_md" ]; then
      {
        printf '\nInstructions from %s, the personal layer of %s (version %s). They add to the instructions of this session:\n\n' "$package" "$email" "$version"
        cat "$destination/$claude_md"
      } >"$work/context"
    else
      skip "the instructions '$claude_md' are not a file of the package"
    fi
  fi

  if [ -n "$fallback_problem" ]; then
    report "$fallback_problem, so the hook applied the installed version $version"
  else
    report "$package $version applied. Skills: $(count "$work/skills"). Commands: $(count "$work/commands"). Executables: $(count "$work/bin")"
  fi

  status=applied
}

count() {
  wc -l <"$1" | tr -d ' '
}

installed_versions() {
  for directory in "$layers_root/$package"/*/; do
    [ -f "$directory/manifest.json" ] && basename "$directory"
  done | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -t. -k1,1nr -k2,2nr -k3,3nr
}

prepare_cached_layer() {
  installed_versions >"$work/installed-versions"
  while IFS= read -r version; do
    destination="$layers_root/$package/$version"
    prepare_layer && return 0
  done <"$work/installed-versions"

  version=''
  destination=''
  return 1
}

fetch_layer() {
  unpublished="$layers_root/.$package.unpublished"
  fetched=false
  store_install "$package" "$layers_root" && fetched=true

  if [ "$store_latest_missing" = true ]; then
    mkdir -p "$unpublished" || report "$package: unable to mark the cached layer as unpublished"
    no_layer "$package has no published release, so no layer was applied"
    return 1
  fi

  if [ "$store_latest_found" = true ] && [ -d "$unpublished" ]; then
    rmdir "$unpublished" || report "$package: unable to make the cached layer available again"
  fi

  if [ "$fetched" = true ]; then
    version=$store_version
    destination=$store_destination
    prepare_layer
    return
  fi

  if [ ! -e "$unpublished" ] && prepare_cached_layer; then
    fallback_problem=$store_problem
    return 0
  fi

  report "$store_problem"
  return 1
}

no_layer() {
  status=none
  remove_dropped
  report "$*"
}

main() {
  if ! command -v jq >/dev/null 2>&1; then
    report "jq is required, so no layer was applied"
    return 0
  fi

  if [ -z "$config_directory" ]; then
    report "CLAUDE_CONFIG_DIR is empty, so no layer was applied"
    return 0
  fi

  email=$(account_email)

  if [ -n "$disabled_reason" ]; then
    remove_dropped
    report "$disabled_reason, so no layer was applied"
    status=disabled
    return 0
  fi

  domain=$(printf '%s' "${CLOUD_LAYERS_DOMAIN:-}" | tr '[:upper:]' '[:lower:]')

  if [ -z "$domain" ]; then
    no_layer "CLOUD_LAYERS_DOMAIN is required, so no layer was applied"
    return 0
  fi

  if [ -z "$email" ]; then
    no_layer "the Claude account's email is not in .claude.json, so no layer was applied"
    return 0
  fi

  if [ "${email#*@}" = "$email" ] || [ "${email#*@}" != "$domain" ]; then
    no_layer "the Claude account is outside CLOUD_LAYERS_DOMAIN, so no layer was applied"
    return 0
  fi

  id=${email%%@*}

  case "$id" in
    '' | -* | *[!a-z0-9-]*)
      no_layer "the account's local part '$id' is not a layer name (lowercase letters, digits and hyphens), so no layer was applied"
      return 0
      ;;
  esac

  if [ -f "$state_file" ]; then
    previous_email=$(jq -r '.email | strings' "$state_file" 2>/dev/null)
    if [ "$previous_email" != "$email" ]; then
      remove_dropped
    fi
  fi

  if ! command -v curl >/dev/null 2>&1 || ! command -v realpath >/dev/null 2>&1; then
    report "curl and realpath are required, so no layer was applied"
    return 0
  fi

  if ! store_platform=$(store_detect_platform); then
    report "unsupported platform $(uname -s) $(uname -m), so no layer was applied"
    return 0
  fi

  package="env-layer-$id"
  # Shares the SessionStart timeout with the installer, which runs first.
  store_deadline=$(($(date +%s) + ${CLOUD_LAYERS_BUDGET_SECONDS:-45}))
  fetch_layer && apply_layer
}

record_state() {
  mkdir -p "$state_directory" || return 0
  state=$(mktemp "$state_directory/applied.XXXXXX") || return 0

  jq --null-input \
    --arg status "$status" --arg email "$email" --arg id "$id" \
    --arg package "$package" --arg version "$version" --arg directory "$destination" \
    --arg boot "$boot_script" --arg session_id "${CLOUD_LAYERS_SESSION_ID:-}" \
    --arg started_at "${CLOUD_LAYERS_SESSION_STARTED_AT:-}" \
    --arg applied_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --rawfile claude_md "$work/context" \
    --rawfile skills "$work/skills" --rawfile commands "$work/commands" \
    --rawfile bin "$work/bin" --rawfile skipped "$work/skipped" --rawfile report "$work/report" \
    'def lines: split("\n") | map(select(. != ""));
     {status: $status, email: $email, id: $id, package: $package, version: $version,
      directory: $directory, boot: $boot, session_id: $session_id,
      started_at: (if $started_at == "" then null else $started_at end), applied_at: $applied_at,
      skills: ($skills | lines), commands: ($commands | lines), executables: ($bin | lines),
      claude_md_characters: ($claude_md | length), skipped: ($skipped | lines), report: ($report | lines)}' \
    >"$state" && mv "$state" "$state_file"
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
