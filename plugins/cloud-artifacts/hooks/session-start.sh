#!/bin/sh

# Runs the shared install before the layer, so a layer command that
# collides with a shared executable always finds it and reports it.
hooks_directory=${0%/*}
# layer-boot.sh gets the same session id, and waits for the record that holds it.
CLOUD_LAYERS_SESSION_ID=$(jq -r '.session_id // empty' 2>/dev/null)
export CLOUD_LAYERS_SESSION_ID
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
