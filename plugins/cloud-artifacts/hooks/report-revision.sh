#!/bin/sh
# Reports the revision of the setup script the cloud environment ran, so the
# environment's owner can see which revision sessions start from. Prints
# nothing and always exits 0, so the session never sees it.

[ -n "${CLOUD_ARTIFACTS_URL:-}" ] || exit 0

revision_file=${CLOUD_ARTIFACTS_SETUP_REVISION_FILE:-/etc/cloud-artifacts/setup-revision}
[ -r "$revision_file" ] || exit 0

revision=$(sed -n 1p "$revision_file")
printf '%s\n' "$revision" | grep -Eq '^[0-9a-f]{64}$' || exit 0

# The environment's network secret replaces this placeholder on the way out.
curl --silent --output /dev/null --max-time 10 --request PUT \
  --header "Authorization: Bearer ${CLOUD_ARTIFACTS_TOKEN:-network-secret}" \
  "${CLOUD_ARTIFACTS_URL%/}/v1/setup-revisions/$revision" || true
