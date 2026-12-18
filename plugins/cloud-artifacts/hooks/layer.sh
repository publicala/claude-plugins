#!/bin/sh
# Applies the session owner's layer from the artifact store: the package
# env-layer-<id>, where <id> is the local part of the Claude account's email.
# Installs its plugins in a cloud session, links its skills, commands and
# executables, and hands its CLAUDE.md to Claude. Records what it applied in
# applied.json, and always exits 0 so a store outage never blocks a session.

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
# shellcheck source=commands.sh
. "${0%/*}/commands.sh"

# The environment's network secret replaces this placeholder on the way out,
# so the real token never enters the session.
store_token="${CLOUD_ARTIFACTS_TOKEN:-network-secret}"
store_url="${CLOUD_ARTIFACTS_URL%/}"
layers_root="${CLOUD_LAYERS_HOME:-$HOME/.local/share/cloud-layers}"
layers_root=${layers_root%/}
config_directory="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
managed_settings_file="${CLOUD_LAYERS_MANAGED_SETTINGS:-/etc/claude-code/managed-settings.json}"
skills_directory="$config_directory/skills"
commands_directory="$config_directory/commands"
bin_directory="$HOME/.local/bin"
# The package's marketplace, which the build names. The hook removes it by
# this name, so a manifest never chooses which marketplace goes.
marketplace_name=cloud-layer
# Claude Code loads a plugin installed during a session from this version on.
plugin_install_minimum=2.1.339
claude_missing="the claude CLI is neither on PATH outside ~/.local/bin nor the native installer's ~/.local/bin/claude"
command_log="$state_directory/claude-plugin.log"
# session-start.sh sets an earlier deadline.
command_deadline=$(deadline_within 170)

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
: >"$work/plugins"
: >"$work/previous-plugins"

email=''
id=''
package=''
version=''
destination=''
boot_script=''
fallback_problem=''
claude_command=''
claude_profile=$config_directory
marketplace_added=false
marketplace_record=null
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
  account_file="${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json"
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

# Reads what earlier runs installed, so this run can reuse, upgrade or
# remove it. A run that never reaches the plugins keeps the record as is.
read_previous_plugins() {
  [ -f "$state_file" ] || return 0

  jq -c '.plugins[]? | objects' "$state_file" >"$work/previous-plugins" 2>/dev/null ||
    : >"$work/previous-plugins"
  cp "$work/previous-plugins" "$work/plugins"
  marketplace_record=$(jq -c --arg name "$marketplace_name" \
    '.marketplace | objects | select(.name == $name)' "$state_file" 2>/dev/null)

  if [ -n "$marketplace_record" ]; then
    marketplace_added=true
  else
    marketplace_record=null
  fi
}

# One log per run that calls the CLI. The report names it and never quotes it.
start_command_log() {
  [ -z "${command_log_started:-}" ] || return 0
  command_log_started=true
  { mkdir -p "$state_directory" && : >"$command_log"; } 2>/dev/null || command_log=/dev/null
}

# The native installer links ~/.local/bin/claude to a file under
# ~/.local/share/claude/versions. A layer's executables are files, so this
# link is the one entry of ~/.local/bin the hook runs.
native_claude() {
  [ -L "$HOME/.local/bin/claude" ] || return 1
  native_target=$(realpath "$HOME/.local/bin/claude" 2>/dev/null) || return 1
  native_versions=$(realpath "$HOME/.local/share/claude/versions" 2>/dev/null) || return 1

  case "$native_target" in
    "$native_versions"/*) [ -f "$native_target" ] && [ -x "$native_target" ] && printf '%s\n' "$native_target" ;;
    *) return 1 ;;
  esac
}

find_claude() {
  [ -z "$claude_command" ] || return 0
  claude_command=$(resolve_command claude) || claude_command=$(native_claude)
}

claude_version() {
  : >"$work/claude-version"
  run_claude "$work/claude-version" --version || return 1
  sed -n '1s/^\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' "$work/claude-version" | grep .
}

# Whether the version $1 is at least $2, both major.minor.patch.
is_version_at_least() {
  [ "$(printf '%s\n%s\n' "$1" "$2" | sort -t. -k1,1n -k2,2n -k3,3n | sed -n 1p)" = "$2" ]
}

# Runs the CLI with its output in $1, in the profile claude_profile names.
run_claude() {
  claude_output=$1
  shift

  if [ "$claude_profile" = "$config_directory" ]; then
    run_until_deadline "$claude_output" "$claude_command" "$@"
  else
    run_until_deadline "$claude_output" /usr/bin/env CLAUDE_CONFIG_DIR="$claude_profile" "$claude_command" "$@"
  fi
}

# The failureCode of the result line a --json call printed last.
cli_failure_code() {
  tail -n 1 "$work/cli-result" | jq -r '.failureCode? // empty' 2>/dev/null
}

# Runs a --json call of the CLI and keeps its result line for cli_failure_code.
run_claude_json() {
  : >"$work/cli-result"
  run_claude "$work/cli-result" "$@" --json
  cli_status=$?
  cat "$work/cli-result" >>"$command_log" 2>/dev/null
  return "$cli_status"
}

# Lists the IDs of plugins enabled from another marketplace. Claude Code
# keeps the hooks of one plugin per name, so the layer leaves such a name be.
# Claude Code installs the plugins that managed settings enable after this
# hook runs, so their enabledPlugins count before the install lists them.
list_plugins_enabled_elsewhere() {
  : >"$work/installed-plugins.json"
  run_claude "$work/installed-plugins.json" plugin list --json &&
    jq -r --arg marketplace "$marketplace_name" '
      if type == "array" then .[] else error("expected a list of plugins") end
      | objects | select(.enabled == true or .projectEnabled == true)
      | .id | strings | select(endswith("@" + $marketplace) | not)
    ' "$work/installed-plugins.json" >"$work/enabled-elsewhere" 2>>"$command_log" || return 1

  for managed_settings in "$config_directory/remote-settings.json" "$managed_settings_file"; do
    [ -r "$managed_settings" ] || continue
    jq -r --arg marketplace "$marketplace_name" '
      .enabledPlugins | objects | to_entries[] | select(.value == true)
      | .key | select(endswith("@" + $marketplace) | not)
    ' "$managed_settings" >>"$work/enabled-elsewhere" 2>>"$command_log" || true
  done
}

# Records one plugin's outcome for applied.json. A reason is the line the run
# reported, which a later start on this machine reports again. A pending
# plugin is one the profile may still hold after a CLI call that failed, so
# a later start installs or uninstalls it again.
record_plugin() {
  jq -nc --arg name "$1" --arg result "$2" --arg reason "${3:-}" --argjson pending "${4:-false}" \
    --arg id "$1@$marketplace_name" --arg version "$version" \
    '{name: $name, id: $id, version: $version, result: $result}
     + if $reason == "" then {} else {reason: $reason} end
     + if $pending then {pending: true} else {} end' >>"$work/plugins"
}

# The earlier records a later start must settle, one per plugin, an install
# first.
earlier_installs() {
  jq -cs 'map(select(.result == "installed" or .pending == true)) | group_by(.name)
    | map((map(select(.result == "installed")) + .)[0]) | .[]' "$work/previous-plugins"
}

installed_plugin_count() {
  jq -s 'map(select(.result == "installed" and .pending != true)) | length' "$work/plugins"
}

link_plugin_folder() {
  link_plugin "$destination/$2"
  record_plugin "$1" linked "$3" "${4:-false}"
}

# Links every plugin's skills and commands, which is all a session gets of
# a plugin it cannot install.
link_plugin_folders() {
  while IFS= read -r name && IFS= read -r path; do
    link_plugin_folder "$name" "$path" "$1"
  done <"$work/plugin-folders"
}

# Links the plugins and removes what earlier runs installed.
link_plugins() {
  link_plugin_folders "$1"
  remove_marketplace
}

fall_back_to_links() {
  linked="$1, so the layer linked the skills and commands of its plugins, which bring no hooks or agents"
  link_plugins "$linked"
  report "$linked"
}

# Keeps what a failed removal leaves on record, marked pending, so the next
# start settles it before it reuses anything. Each record appears once.
keep_unremoved() {
  marketplace_record=$(printf '%s' "$marketplace_record" | jq -c '.pending = true')
  {
    jq -c 'select(.result != "installed")' "$work/plugins" &&
      earlier_installs | jq -c '.pending = true'
  } | jq -cs 'reduce .[] as $record ([]; if any(.[]; . == $record) then . else . + [$record] end) | .[]' \
    >"$work/plugins-kept" && mv "$work/plugins-kept" "$work/plugins"
}

# Removes the layer's marketplace and the plugins installed from it, in the
# profile that installed them. A session that loaded them keeps them until
# Claude Code starts again.
remove_marketplace() {
  [ "$marketplace_added" = true ] || return 0

  if ! find_claude; then
    report "unable to remove the $marketplace_name marketplace, since $claude_missing"
    keep_unremoved
    return 0
  fi

  start_command_log
  claude_profile=$(printf '%s' "$marketplace_record" | jq -r '.config_directory | strings')
  [ -n "$claude_profile" ] || claude_profile=$config_directory
  run_claude_json plugin marketplace remove "$marketplace_name" --scope user
  removal_status=$?
  claude_profile=$config_directory

  if [ "$removal_status" -ne 0 ] && [ "$(cli_failure_code)" != not_configured ]; then
    report "unable to remove the $marketplace_name marketplace (see $command_log), so its plugins stay installed"
    keep_unremoved
    return 0
  fi

  marketplace_added=false
  marketplace_record=null
  for list in plugins previous-plugins; do
    jq -c 'select(.result != "installed") | del(.pending)' "$work/$list" >"$work/plugins-kept" &&
      mv "$work/plugins-kept" "$work/$list"
  done
  report "removed the $marketplace_name marketplace and its plugins. A session that loaded them keeps them until the next Claude Code start"
}

# Takes the layer's plugins away when no layer applies or another account's
# layer installed them.
remove_layer_plugins() {
  remove_marketplace
  jq -c 'select(.result == "installed" or .pending == true)' "$work/plugins" >"$work/plugins-kept" &&
    mv "$work/plugins-kept" "$work/plugins"
}

# Whether an earlier start on this machine installed this version's plugins,
# as a resumed, cleared or compacted session finds them. A plugin that an
# earlier version left installed, or a pending plugin or marketplace, sends
# the start through the full install, which settles it.
has_installed_this_version() {
  [ "$marketplace_added" = true ] &&
    printf '%s' "$marketplace_record" | jq -e --arg package "$package" --arg version "$version" \
      --arg directory "$destination" --arg config_directory "$config_directory" \
      '.package == $package and .version == $version and .directory == $directory
       and .config_directory == $config_directory and .pending != true' >/dev/null &&
    jq -es --arg version "$version" \
      'all(.[]; .pending != true and (.result != "installed" or .version == $version))' \
      "$work/previous-plugins" >/dev/null
}

# Keeps what the earlier start did, links again what it linked, and reports
# again what it reported.
reuse_installed_plugins() {
  cp "$work/previous-plugins" "$work/plugins"

  while IFS= read -r name && IFS= read -r path; do
    result=$(jq -r --arg name "$name" 'select(.name == $name) | .result' "$work/plugins" | sed -n 1p)
    case "$result" in
      installed | skipped) ;;
      linked) link_plugin "$destination/$path" ;;
      *) link_plugin_folder "$name" "$path" "no earlier start recorded the plugin $name" ;;
    esac
  done <"$work/plugin-folders"

  jq -r 'select(.result == "skipped") | .reason // empty' "$work/plugins" >"$work/reasons-skipped"
  while IFS= read -r reason; do skip "$reason"; done <"$work/reasons-skipped"
  jq -r 'select(.result == "linked") | .reason // empty' "$work/plugins" | awk '!seen[$0]++' >"$work/reasons-linked"
  while IFS= read -r reason; do report "$reason"; done <"$work/reasons-linked"
}

install_plugin() {
  case "$1" in
    '' | -* | *[!a-z0-9-]*)
      unnamed="the plugin folder '$2' has no valid plugin name, so the layer linked its skills and commands, which bring no hooks or agents"
      link_plugin_folder "$1" "$2" "$unnamed"
      report "$unnamed"
      return 0
      ;;
  esac

  enabled_elsewhere=$(grep "^$1@" "$work/enabled-elsewhere" | sed -n 1p)

  if [ -n "$enabled_elsewhere" ]; then
    clash="the plugin $1 is enabled from the marketplace ${enabled_elsewhere#*@}, so the layer's $1 was not installed"
    skip "$clash"
    record_plugin "$1" skipped "$clash"
    return 0
  fi

  # A retry of this version installs only what an earlier start did not.
  if jq -se --arg name "$1" --arg version "$version" \
    'any(.[]; .name == $name and .result == "installed" and .version == $version and .pending != true)' \
    "$work/previous-plugins" >/dev/null; then
    record_plugin "$1" installed
    return 0
  fi

  if run_claude "$command_log" plugin install "$1@$marketplace_name" --scope user; then
    record_plugin "$1" installed
    return 0
  fi

  failed="unable to install the plugin $1 (see $command_log), so the layer linked its skills and commands, which bring no hooks or agents"
  link_plugin_folder "$1" "$2" "$failed" true
  report "$failed"
}

# Uninstalls what earlier starts installed, or may have, and this one did
# not, and names the plugins this session keeps at their earlier version.
settle_earlier_plugins() {
  sed -n 'p;n' "$work/plugin-folders" >"$work/plugin-names"
  jq -r 'select(.result == "installed") | .name' "$work/plugins" >"$work/installed-now"
  earlier_installs | jq -r '.name, .version, .result' >"$work/earlier-plugins"
  : >"$work/updated-plugins"

  while IFS= read -r name && IFS= read -r earlier_version && IFS= read -r earlier_result; do
    if grep -Fqx -- "$name" "$work/installed-now"; then
      [ "$earlier_result" != installed ] || [ "$earlier_version" = "$version" ] ||
        printf '%s\n' "$name" >>"$work/updated-plugins"
      continue
    fi

    if ! run_claude_json plugin uninstall "$name@$marketplace_name" --scope user; then
      [ "$(cli_failure_code)" = not_installed ] && continue
      report "unable to uninstall the plugin $name, which this start did not install (see $command_log)"
      earlier_installs | jq -c --arg name "$name" 'select(.name == $name) | .pending = true' >>"$work/plugins"
    elif grep -Fqx -- "$name" "$work/plugin-names"; then
      report "uninstalled the earlier install of the plugin $name. A session that loaded it keeps it until the next Claude Code start"
    else
      report "the plugin $name left the layer and was uninstalled. A session that loaded it keeps it until the next Claude Code start"
    fi
  done <"$work/earlier-plugins"

  sort -u "$work/updated-plugins" >"$work/updated-plugins-once"
  [ -s "$work/updated-plugins-once" ] || return 0
  report "plugins that changed with $version: $(paste -sd, "$work/updated-plugins-once" | sed 's/,/, /g'). A session that loaded them keeps their earlier version until the next Claude Code start"
}

layer_marketplace_record() {
  jq -nc --arg name "$marketplace_name" --arg package "$package" --arg version "$version" \
    --arg directory "$destination" --arg config_directory "$config_directory" \
    '{name: $name, package: $package, version: $version, directory: $directory,
      config_directory: $config_directory}'
}

# Whether the release holds the marketplace the manifest names. The CLI
# names the marketplace after its descriptor, so the descriptor must agree.
has_layer_marketplace() {
  descriptor="$destination/.claude-plugin/marketplace.json"

  [ "$marketplace" = "$marketplace_name" ] &&
    is_inside_package "$descriptor" && [ -f "$descriptor" ] &&
    [ "$(jq -r '.name' "$descriptor" 2>/dev/null)" = "$marketplace_name" ]
}

# Installs the layer's plugins from the package's marketplace, so their
# hooks, agents and MCP servers load along with their skills and commands.
# Outside a cloud session, or when an install cannot happen, a plugin gets
# its skills and commands as links.
apply_plugins() {
  : >"$work/plugin-folders"
  while IFS= read -r name && IFS= read -r path; do
    if ! is_package_path "$path" || [ ! -d "$destination/$path" ]; then
      skip "the plugin folder '$path' is not a folder of the package"
      continue
    fi
    printf '%s\n%s\n' "$name" "$path" >>"$work/plugin-folders"
  done <"$work/manifest-plugins"
  : >"$work/plugins"

  # A user-scope install on a person's own machine would outlive the layer.
  if [ "${CLAUDE_CODE_REMOTE:-}" != true ]; then
    link_plugins "outside a cloud session"
    return 0
  fi

  if [ ! -s "$work/plugin-folders" ]; then
    remove_marketplace
    return 0
  fi

  if ! has_layer_marketplace; then
    fall_back_to_links "$package $version has no $marketplace_name marketplace"
    return 0
  fi

  if has_installed_this_version; then
    reuse_installed_plugins
    return 0
  fi

  # An install the hook cannot record would outlive the layer.
  if ! { mkdir -p "$state_directory" && [ -w "$state_directory" ] &&
    { [ ! -e "$state_file" ] || [ -f "$state_file" ]; }; } 2>/dev/null; then
    fall_back_to_links "unable to write $state_directory, where the hook records what it installs"
    return 0
  fi

  if ! find_claude; then
    fall_back_to_links "$claude_missing"
    return 0
  fi

  start_command_log

  # Plugins in another profile go first, since the record holds one profile.
  if ! printf '%s' "$marketplace_record" | jq -e --arg config_directory "$config_directory" \
    '. == null or .config_directory == $config_directory' >/dev/null; then
    remove_marketplace
  fi

  if [ "$marketplace_added" = true ] &&
    ! printf '%s' "$marketplace_record" | jq -e --arg config_directory "$config_directory" \
      '.config_directory == $config_directory' >/dev/null; then
    held="the $marketplace_name marketplace is still in another profile, so the layer linked the skills and commands of its plugins, which bring no hooks or agents"
    link_plugin_folders "$held"
    report "$held"
    return 0
  fi

  if ! found_version=$(claude_version); then
    fall_back_to_links "unable to read the claude CLI's version (see $command_log)"
    return 0
  fi

  if ! is_version_at_least "$found_version" "$plugin_install_minimum"; then
    fall_back_to_links "Claude Code $found_version loads plugins installed during a session from $plugin_install_minimum on"
    return 0
  fi

  if ! list_plugins_enabled_elsewhere; then
    fall_back_to_links "unable to list the installed plugins (see $command_log)"
    return 0
  fi

  run_claude "$command_log" plugin marketplace add "$destination" --scope user
  add_status=$?

  # The deadline may stop an add after it changed the profile.
  if [ "$add_status" -eq 124 ]; then
    marketplace_added=true
    marketplace_record=$(layer_marketplace_record | jq -c '.pending = true')
  fi

  if [ "$add_status" -ne 0 ]; then
    fall_back_to_links "unable to add the $marketplace_name marketplace (see $command_log)"
    return 0
  fi

  marketplace_added=true
  marketplace_record=$(layer_marketplace_record)

  while IFS= read -r name && IFS= read -r path; do
    install_plugin "$name" "$path"
  done <"$work/plugin-folders"

  settle_earlier_plugins
  [ "$(installed_plugin_count)" -gt 0 ] || remove_marketplace
}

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
    elif (optional("marketplace"; line) | not)        then error("invalid marketplace")
    else . end
  ' "$destination/manifest.json" >"$manifest" 2>"$work/manifest-error" &&
    # A trailing / or /. would leave the folder without a name.
    jq -r '.skills[]? | sub("(/\\.?)+$"; "")' "$manifest" >"$work/manifest-skills" &&
    jq -r '.plugins[]? | (.name // ""), (.path | sub("(/\\.?)+$"; ""))' "$manifest" >"$work/manifest-plugins" &&
    jq -r '.bin[]? | .name, .run, (.with // "")' "$manifest" >"$work/manifest-bin" &&
    claude_md=$(jq -r '.claude_md // empty' "$manifest") &&
    boot=$(jq -r '.boot // empty' "$manifest") &&
    marketplace=$(jq -r '.marketplace // empty' "$manifest")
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

  apply_plugins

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
    report "$package $version applied. Skills: $(count "$work/skills"). Commands: $(count "$work/commands"). Executables: $(count "$work/bin"). Plugins: $(installed_plugin_count)"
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
  remove_layer_plugins
  report "$*"
}

main() {
  if ! command -v jq >/dev/null 2>&1; then
    report "jq is required, so no layer was applied"
    return 0
  fi

  email=$(account_email)
  read_previous_plugins

  if [ -n "$disabled_reason" ]; then
    remove_dropped
    remove_layer_plugins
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

  # Plugins another account's layer installed stay on record until they go.
  if ! printf '%s' "$marketplace_record" | jq -e --arg package "env-layer-$id" \
    '. == null or .package == $package' >/dev/null; then
    remove_layer_plugins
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
  store_deadline=$(deadline_within "${CLOUD_LAYERS_BUDGET_SECONDS:-45}")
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
    --argjson marketplace "$marketplace_record" --slurpfile plugins "$work/plugins" \
    'def lines: split("\n") | map(select(. != ""));
     {status: $status, email: $email, id: $id, package: $package, version: $version,
      directory: $directory, boot: $boot, session_id: $session_id,
      started_at: (if $started_at == "" then null else $started_at end), applied_at: $applied_at,
      skills: ($skills | lines), commands: ($commands | lines), executables: ($bin | lines),
      marketplace: $marketplace, plugins: $plugins,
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
