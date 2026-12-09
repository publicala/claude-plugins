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
