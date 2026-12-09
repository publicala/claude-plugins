import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// layer-boot.sh runs a boot script only under timeout, which some systems
// lack. A missing tool skips its tests on a developer's machine. Under CI it
// fails the run instead, because a suite that skips there tests nothing.
export function hasTimeout(
  which: (command: string) => string | null = Bun.which,
  environment: Record<string, string | undefined> = process.env,
): boolean {
  const found = which("timeout") !== null;

  if (!found && environment["CI"]) {
    throw new Error(
      "timeout is missing, so the boot tests cannot run. The test job in .github/workflows/ci.yml installs GNU coreutils on macOS.",
    );
  }

  return found;
}

// Prints what the real CLI prints on stdout only for the calls a hook reads,
// and a stray line on stdout for any other call and on stderr for every call,
// so a hook that lets the CLI's output through breaks its own JSON.
const FAKE_CLAUDE = `#!/bin/sh
call="$*"
printf '%s\\n' "$call" >>"\${FAKE_CLAUDE_CALLS:-/dev/null}"
printf '%s\\n' "\${CLAUDE_CONFIG_DIR:-}" >>"\${FAKE_CLAUDE_PROFILES:-/dev/null}"
echo "fake claude: $call" >&2

# Whether a line of $1 starts the call.
listed() {
  printf '%s\\n' "$1" | while IFS= read -r prefix; do
    case "$call" in
      "$prefix"*) [ -z "$prefix" ] || echo listed ;;
    esac
  done | grep -q listed
}

if listed "\${FAKE_CLAUDE_HANG:-}"; then
  exec sleep 30
fi

case "$call" in
  --version)
    printf '%s (Claude Code)\\n' "\${FAKE_CLAUDE_VERSION:-2.1.341}"
    exit 0
    ;;
  'plugin list --json')
    printf '%s\\n' "\${FAKE_CLAUDE_PLUGINS:-[]}"
    exit 0
    ;;
esac

echo "fake claude: a stray line on stdout"

if listed "\${FAKE_CLAUDE_FAIL:-}"; then
  echo "fake claude: failed" >&2
  exit 1
fi
`;

/**
 * Writes a stand-in for the claude CLI into a folder and returns its path.
 * Its environment drives it: FAKE_CLAUDE_CALLS names a file that gets one
 * line of arguments per call, FAKE_CLAUDE_PROFILES one CLAUDE_CONFIG_DIR
 * per call, FAKE_CLAUDE_VERSION and FAKE_CLAUDE_PLUGINS
 * set what `--version` and `plugin list --json` print, and FAKE_CLAUDE_FAIL
 * and FAKE_CLAUDE_HANG list the calls, one start per line, that exit 1 or
 * never end.
 */
export async function writeFakeClaude(folder: string): Promise<string> {
  const path = join(folder, "claude");
  await mkdir(folder, { recursive: true });
  await writeFile(path, FAKE_CLAUDE, { mode: 0o755 });

  return path;
}
