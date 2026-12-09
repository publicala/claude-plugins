import { describe, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { hostFileSystem, main, runShellCheck } from "./shellcheck";
import { tempRepo } from "./temp-repo";

const SCRIPT = join(import.meta.dir, "shellcheck.ts");

describe("runShellCheck", () => {
  test("checks a script on standard input", async () => {
    const { stdout, exitCode } = await runShellCheck(
      ["--shell=sh", "--format=gcc", "-"],
      { stdin: "echo $1\n" },
    );

    expect(exitCode).toBe(1);
    expect(stdout).toBe(
      "-:1:6: note: Double quote to prevent globbing and word splitting. [SC2086]\n",
    );
  });

  test("reads the files and .shellcheckrc from the working directory", async () => {
    const root = await tempRepo({
      ".shellcheckrc": "disable=SC2086\n",
      "hooks/run.sh": "#!/bin/sh\necho $1\nexit $2\n",
    });

    try {
      expect(
        await runShellCheck(["--format=gcc", "hooks/run.sh"], { cwd: root }),
      ).toEqual({ stdout: "", stderr: "", exitCode: 0 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails with exit code 2 on a file it can't read", async () => {
    const root = await tempRepo({});

    try {
      const { stderr, exitCode } = await runShellCheck(["missing.sh"], {
        cwd: root,
      });

      expect(exitCode).toBe(2);
      expect(stderr).toContain("missing.sh: openBinaryFile: does not exist");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("hostFileSystem", () => {
  test("reads the host's files and directories", async () => {
    const root = await tempRepo({ "hooks/run.sh": "echo hi\n" });

    try {
      const directory = await hostFileSystem.stat(join(root, "hooks"));
      const file = await hostFileSystem.stat(join(root, "hooks/run.sh"));

      expect(directory.type).toBe("directory");
      expect([file.type, file.size]).toEqual(["file", 8]);
      expect(
        new TextDecoder().decode(
          await hostFileSystem.readFile(join(root, "hooks/run.sh")),
        ),
      ).toBe("echo hi\n");
      expect(await hostFileSystem.readDirectory(join(root, "hooks"))).toEqual([
        ["run.sh", "file"],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each<[string, (root: string) => Promise<unknown>, string]>([
    [
      "a missing path",
      (root) => hostFileSystem.stat(join(root, "missing.sh")),
      "FileNotFound",
    ],
    [
      "a path through a file",
      (root) => hostFileSystem.readFile(join(root, "run.sh/inner")),
      "FileNotADirectory",
    ],
    [
      "a directory read as a file",
      (root) => hostFileSystem.readFile(root),
      "FileIsADirectory",
    ],
  ])(
    "names the failure on %s with the code the runner reads",
    async (_, call, code) => {
      const root = await tempRepo({ "run.sh": "echo hi\n" });

      try {
        const failure = await call(root).then(
          () => undefined,
          (error: unknown) => error,
        );

        expect(failure).toMatchObject({ code });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("main", () => {
  test("prints what ShellCheck prints and returns its exit code", async () => {
    const write = spyOn(process.stdout, "write").mockImplementation(() => true);

    try {
      expect(await main(["--version"])).toBe(0);
      expect(String(write.mock.calls[0]?.[0])).toContain("version: 0.11.0");
    } finally {
      write.mockRestore();
    }
  });
});

describe("shellcheck.ts", () => {
  test("runs as ShellCheck's command, reading standard input for -", () => {
    const run = Bun.spawnSync(
      [process.execPath, SCRIPT, "--shell=bash", "--format=json", "-"],
      { stdin: new TextEncoder().encode("ls $1\n") },
    );

    expect(run.exitCode).toBe(1);
    expect(JSON.parse(run.stdout.toString())).toEqual([
      expect.objectContaining({ line: 1, column: 4, code: 2086 }),
    ]);
  });

  test("prints its version without waiting for standard input", () => {
    const run = Bun.spawnSync([process.execPath, SCRIPT, "--version"], {
      stdin: "pipe",
    });

    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toContain("version: 0.11.0");
  });
});
