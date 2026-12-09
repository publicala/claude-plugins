# shellcheck shell=sh disable=SC2034,SC2154
# Reads releases from the artifact store. A hook sources this file, sets
# store_url, store_token, store_platform and store_deadline, and reads
# the variables store_install sets.

store_seconds_left() {
  echo $((store_deadline - $(date +%s)))
}

# curl treats --max-time 0 as no limit, so an exhausted budget refuses the
# request instead.
store_fetch() {
  store_remaining=$(store_seconds_left)

  if [ "$store_remaining" -lt 1 ]; then
    echo "the install ran out of its time budget"
    return 1
  fi

  curl --fail --silent --show-error --location --max-time "$store_remaining" \
    --header "Authorization: Bearer $store_token" "$@"
}

# Keeps one line, so a report stays on one line: curl's diagnostic, which
# can follow part of a body, or else the first line. The C locale reads a
# body cut inside a multibyte character.
store_trim_error() {
  store_error_line=$(printf '%s\n' "$1" | LC_ALL=C sed -n 's/.*\(curl: ([0-9]*)\)/\1/p' | sed -n 1p)
  [ -n "$store_error_line" ] || store_error_line=${1%%"
"*}
  store_trailing_whitespace=${store_error_line##*[![:space:]]}
  printf '%s' "${store_error_line%"$store_trailing_whitespace"}"
}

store_file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

store_detect_platform() {
  case "$(uname -s)" in
    Linux) store_system=linux ;;
    Darwin) store_system=macos ;;
    *) return 1 ;;
  esac

  case "$(uname -m)" in
    x86_64 | amd64) store_machine=x86_64 ;;
    aarch64 | arm64) store_machine=arm64 ;;
    *) return 1 ;;
  esac

  printf '%s-%s\n' "$store_system" "$store_machine"
}

# Unpacks the latest release of a package for store_platform into
# <root>/<package>/<version>, unless that version is already there.
#
# The caller checks the package name first: lowercase letters, digits and
# hyphens, not starting with a hyphen, since it becomes a URL path segment
# and a folder name. On success it sets store_version, store_destination and
# store_downloaded. On failure it sets store_problem and returns 1, and
# store_latest_missing is true when the store has no release of the package.
# store_latest_found is true when the lookup found a release.
store_install() {
  store_package=$1
  store_root=$2
  store_downloaded=false
  store_latest_missing=false
  store_latest_found=false

  store_latest_result=0
  store_latest_response=$(store_fetch --write-out '\n%{http_code}' "$store_url/v1/$store_package/latest" 2>&1) || store_latest_result=$?
  store_newline='
'
  store_latest_status=${store_latest_response##*"$store_newline"}
  store_manifest=${store_latest_response%"$store_newline"*}

  if [ "$store_latest_result" -ne 0 ]; then
    [ "$store_latest_status" != 404 ] || store_latest_missing=true
    store_problem="$store_package: unable to read the latest release from the store: $(store_trim_error "$store_manifest")"
    return 1
  fi

  store_version=$(printf '%s' "$store_manifest" | jq -r '.version // empty')
  store_entry=$(printf '%s' "$store_manifest" | jq -c --arg platform "$store_platform" \
    'first(.files[]? | select(.platform == $platform)) // empty')

  if ! printf '%s' "$store_version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
    store_problem="$store_package: the store's manifest has no valid version"
    return 1
  fi
  store_latest_found=true

  if [ -z "$store_entry" ]; then
    store_problem="$store_package $store_version: no build for $store_platform"
    return 1
  fi

  store_name=$(printf '%s' "$store_entry" | jq -r '.name')
  store_sha256=$(printf '%s' "$store_entry" | jq -r '.sha256')
  store_destination="$store_root/$store_package/$store_version"

  case "$store_name" in
    '' | */* | .*)
      store_problem="$store_package $store_version: the manifest names an invalid file '$store_name'"
      return 1
      ;;
  esac

  [ -d "$store_destination" ] && return 0

  store_work=$(mktemp -d) || {
    store_problem="$store_package $store_version: unable to create a temporary directory"
    return 1
  }
  store_archive="$store_work/$store_name"

  if ! store_error=$(store_fetch --output "$store_archive" "$store_url/v1/$store_package/$store_version/$store_name" 2>&1); then
    store_problem="$store_package $store_version: download failed: $(store_trim_error "$store_error")"
    rm -rf "$store_work"
    return 1
  fi

  if [ "$(store_file_sha256 "$store_archive")" != "$store_sha256" ]; then
    store_problem="$store_package $store_version: $store_name does not match the manifest's sha256, so it was not installed"
    rm -rf "$store_work"
    return 1
  fi

  mkdir -p "$store_work/extract"

  if ! tar -xzf "$store_archive" -C "$store_work/extract" || [ ! -d "$store_work/extract/$store_package" ]; then
    store_problem="$store_package $store_version: $store_name has no top-level $store_package directory"
    rm -rf "$store_work"
    return 1
  fi

  if ! mkdir -p "$store_root/$store_package" || ! mv "$store_work/extract/$store_package" "$store_destination"; then
    store_problem="$store_package $store_version: unable to move the package into $store_destination"
    rm -rf "$store_work"
    return 1
  fi

  rm -rf "$store_work"
  store_downloaded=true
}
