import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFakeClaude } from "./test-tools";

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

  test.each(["", "soon", "-5", "0008"])(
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

// A fake claude on PATH, and the files run_until_deadline writes.
async function fakeCli() {
  const directory = await temporaryDirectory();
  await writeFakeClaude(join(directory, "bin"));

  return {
    output: join(directory, "output"),
    log: join(directory, "commands.log"),
    calls: join(directory, "calls"),
    environment: (deadlineIn: number, extra: Record<string, string> = {}) => ({
      PATH: `${join(directory, "bin")}:${SYSTEM_PATH}`,
      FAKE_CLAUDE_CALLS: join(directory, "calls"),
      DEADLINE: String(now() + deadlineIn),
      ...extra,
    }),
  };
}

const install = (cli: { output: string; log: string }) =>
  `command_log="${cli.log}"\ncommand_deadline=$DEADLINE\nrun_until_deadline "${cli.output}" claude plugin install notes@cloud-layer\necho "status $?"`;

describe("run_until_deadline", () => {
  test("keeps the command's output and errors off stdout", async () => {
    const cli = await fakeCli();

    const run = await runWithCommands(install(cli), cli.environment(20));

    expect(run.stdout).toBe("status 0\n");
    expect(run.stderr).toBe("");
    expect(readFileSync(cli.output, "utf8")).toBe(
      "fake claude: a stray line on stdout\n",
    );
    expect(readFileSync(cli.log, "utf8")).toBe(
      "fake claude: plugin install notes@cloud-layer\n",
    );
  });

  test("returns the command's status", async () => {
    const cli = await fakeCli();

    const run = await runWithCommands(
      install(cli),
      cli.environment(20, { FAKE_CLAUDE_FAIL: "plugin install" }),
    );

    expect(run.stdout).toBe("status 1\n");
  });

  test("closes the command's input", async () => {
    const cli = await fakeCli();

    const run = await runWithCommands(
      `command_log="${cli.log}"\ncommand_deadline=$DEADLINE\nrun_until_deadline "${cli.output}" sh -c 'cat; echo read'\necho "status $?"`,
      cli.environment(20),
    );

    expect(run.stdout).toBe("status 0\n");
    expect(readFileSync(cli.output, "utf8")).toBe("read\n");
    expect(run.milliseconds).toBeLessThan(5_000);
  });

  test("stops a command at the deadline, and the hook's stdout closes with it", async () => {
    const cli = await fakeCli();

    const run = await runWithCommands(
      install(cli),
      // A one-second deadline can pass before the command starts.
      cli.environment(2, { FAKE_CLAUDE_HANG: "plugin install" }),
    );

    expect(run.stdout).toBe("status 124\n");
    expect(run.stderr).toBe("");
    expect(run.milliseconds).toBeLessThan(10_000);
    expect(readFileSync(cli.log, "utf8")).toEndWith(
      "Stopped at the session start deadline: claude plugin install notes@cloud-layer\n",
    );
  });

  test("starts no command once the deadline has passed", async () => {
    const cli = await fakeCli();

    const run = await runWithCommands(install(cli), cli.environment(0));

    expect(run.stdout).toBe("status 124\n");
    expect(existsSync(cli.calls)).toBe(false);
    expect(readFileSync(cli.log, "utf8")).toBe(
      "Not started, the session start deadline passed: claude plugin install notes@cloud-layer\n",
    );
  });
});
