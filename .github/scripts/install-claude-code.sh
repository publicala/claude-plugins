#!/usr/bin/env bash
# Puts the pinned Claude Code release on PATH for the rest of the job. The
# release is published at least 14 days before it is pinned, the install-age
# floor bunfig.toml sets, and each platform's registry tarball is checked
# against its sha512. The npm package's install script only links this same
# platform binary.
set -euo pipefail

pinned_claude_code=2.1.332

case "$RUNNER_OS-$RUNNER_ARCH" in
  Linux-X64)
    platform=linux-x64
    sha512=7f8256873c18bad2481d2702eff75838f5fab36f2db7b6400e1b0e8bccf0387ab97c53c4b94782861d8d31f8a74a0d06ad472463169e79b0b88740ea88accb73
    ;;
  macOS-ARM64)
    platform=darwin-arm64
    sha512=2ff1799b2a7207b48ae7d71eb2202a1afd5b54d77ef314e7d0b179915e8418be94321a1f5493059689210d1a3137300d342e62ff925dcdf2720ce2946d939b88
    ;;
  *)
    echo "::error::No pinned Claude Code build for $RUNNER_OS-$RUNNER_ARCH. Add the sha512 of its registry tarball."
    exit 1
    ;;
esac

install_directory="$RUNNER_TEMP/claude-code"
tarball="$install_directory/claude-code.tgz"

mkdir -p "$install_directory"
curl --fail --silent --show-error --location --output "$tarball" \
  "https://registry.npmjs.org/@anthropic-ai/claude-code-$platform/-/claude-code-$platform-$pinned_claude_code.tgz"
echo "$sha512  $tarball" | shasum --algorithm 512 --check --strict
tar -xzf "$tarball" -C "$install_directory" --strip-components=1 package/claude
rm "$tarball"
echo "$install_directory" >>"$GITHUB_PATH"
"$install_directory/claude" --version
