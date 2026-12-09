import { afterEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const COMMANDS = join(import.meta.dir, "commands.sh");
const SYSTEM_PATH = "/usr/bin:/bin";
const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporary
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "cloud-commands-"));
  temporary.push(path);

  return path;
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

// Runs a script after sourcing commands.sh, the way a hook does. stdin stays
// open, so a command that reads it would wait.
async function runWithCommands(
  script: string,
  environment: Record<string, string> = {},
  cwd = import.meta.dir,
) {
  const started = Date.now();
  const shell = Bun.spawn(["/bin/sh", "-c", `. "$0"\n${script}`, COMMANDS], {
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: SYSTEM_PATH, ...environment },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(shell.stdout).text(),
    new Response(shell.stderr).text(),
    shell.exited,
  ]);

  return { stdout, stderr, exitCode, milliseconds: Date.now() - started };
}

async function writeCommand(folder: string, name: string): Promise<string> {
  const path = join(folder, name);
  await mkdir(folder, { recursive: true });
  await writeFile(path, "#!/bin/sh\n", { mode: 0o755 });

  return path;
}

// A home whose ~/.local/bin holds a claude that stands in for the real one.
async function homeWithLocalClaude() {
  const home = await temporaryDirectory();
  const localBin = join(home, ".local/bin");
  await writeCommand(localBin, "claude");

  return { home, localBin };
}

describe("deadline_within", () => {
  test.each([
    ["CLOUD_ARTIFACTS_DEADLINE when it comes first", 5, 5],
    ["the budget when it comes first", 500, 100],
  ])("takes %s", async (_case, deadlineIn, expectedIn) => {
    const start = now();
    const run = await runWithCommands("deadline_within 100", {
      CLOUD_ARTIFACTS_DEADLINE: String(start + deadlineIn),
    });

    expect(Number(run.stdout) - start).toBeGreaterThanOrEqual(expectedIn);
    expect(Number(run.stdout) - start).toBeLessThanOrEqual(expectedIn + 1);
  });

  test.each(["", "soon", "-5"])(
    "takes the budget when CLOUD_ARTIFACTS_DEADLINE is %j",
    async (deadline) => {
      const start = now();
      const run = await runWithCommands("deadline_within 100", {
        CLOUD_ARTIFACTS_DEADLINE: deadline,
      });

      expect(Number(run.stdout) - start).toBeGreaterThanOrEqual(100);
      expect(Number(run.stdout) - start).toBeLessThanOrEqual(101);
    },
  );
});

describe("resolve_command", () => {
  test.each(["", "/"])(
    "skips ~/.local/bin%s, wherever PATH puts it",
    async (slash) => {
      const { home, localBin } = await homeWithLocalClaude();
      const claude = await writeCommand(join(home, "tools"), "claude");

      const run = await runWithCommands("resolve_command claude", {
        HOME: home,
        PATH: `${localBin}${slash}:${join(home, "tools")}:${SYSTEM_PATH}`,
      });

      expect(run.stdout).toBe(`${claude}\n`);
    },
  );

  test("fails for a command found only in ~/.local/bin", async () => {
    const { home, localBin } = await homeWithLocalClaude();

    const run = await runWithCommands(
      'resolve_command claude || echo "not found"',
      { HOME: home, PATH: `${localBin}:${SYSTEM_PATH}` },
    );

    expect(run.stdout).toBe("not found\n");
  });

  test("prints a command a relative PATH entry finds as an absolute path", async () => {
    const directory = await temporaryDirectory();
    await writeCommand(join(directory, "tools"), "claude");

    const run = await runWithCommands(
      "resolve_command claude",
      { HOME: directory, PATH: `tools:${SYSTEM_PATH}` },
      directory,
    );

    // The shell's working directory is the physical path, /private/... on macOS.
    expect(run.stdout).toBe(
      `${join(realpathSync(directory), "tools/claude")}\n`,
    );
  });
});
