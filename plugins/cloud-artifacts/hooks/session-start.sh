#!/bin/sh

# Runs the shared install before the layer, so a layer command that
# collides with a shared executable always finds it and reports it.
hooks_directory=${0%/*}
# Equal to this entry's timeout in hooks.json, which a test checks. Both
# installs end 10 seconds before it, which leaves time to merge their output.
hook_seconds=180
CLOUD_ARTIFACTS_DEADLINE=$(($(date +%s) + hook_seconds - 10))
# layer-boot.sh starts with this hook and gets the same session id. It waits
# for the record that holds both, so it never takes an earlier start's record.
CLOUD_LAYERS_SESSION_STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
CLOUD_LAYERS_SESSION_ID=$(jq -r '.session_id // empty' 2>/dev/null)
export CLOUD_ARTIFACTS_DEADLINE CLOUD_LAYERS_SESSION_ID CLOUD_LAYERS_SESSION_STARTED_AT
# In the background with every stream closed, so it adds no time and no output.
sh "$hooks_directory/report-revision.sh" </dev/null >/dev/null 2>&1 &
shared_output=$(sh "$hooks_directory/install.sh" --prefer-shared-executables </dev/null)
layer_output=$(sh "$hooks_directory/layer.sh" </dev/null)

if ! command -v jq >/dev/null 2>&1; then
  [ -z "$shared_output" ] || printf '%s\n' "$shared_output"
  [ -z "$layer_output" ] || printf '%s\n' "$layer_output"
  exit 0
fi

printf '%s\n' "$shared_output" "$layer_output" | jq --slurp '
  select(length > 0) | map(.hookSpecificOutput) |
  {hookSpecificOutput: {
    hookEventName: "SessionStart",
    additionalContext: (
      map(.additionalContext // empty | sub("[\r\n]+\\z"; "") | select(length > 0)) | join("\n")
    ),
    reloadSkills: any(.reloadSkills)
  }}
'
