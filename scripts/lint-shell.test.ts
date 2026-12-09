import { describe, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";

import { main, shellCheckFindings } from "./lint-shell";
import * as shellcheck from "./shellcheck";
import { tempRepo } from "./temp-repo";

async function run(
  files: Record<string, string>,
): Promise<{ code: number; errors: string[]; logs: string[] }> {
  const root = await tempRepo(files);
  const error = spyOn(console, "error").mockImplementation(() => undefined);
  const log = spyOn(console, "log").mockImplementation(() => undefined);

  try {
    const code = await main(root);

    return {
      code,
      errors: error.mock.calls.map(([line]) => String(line)),
      logs: log.mock.calls.map(([line]) => String(line)),
    };
  } finally {
    error.mockRestore();
    log.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}

// A hook that sources a helper next to it, the way the plugins' hooks do.
const HOOK_WITH_HELPER = {
  "hooks/helper.sh": [
    "# shellcheck shell=sh",
    "# shellcheck disable=SC2034 # run.sh reads it.",
    "helper_greeting=hello",
    "",
  ].join("\n"),
  "hooks/run.sh": [
    "#!/bin/sh",
    "# shellcheck source=helper.sh",
    '. "${0%/*}/helper.sh"',
    'echo "$helper_greeting"',
    "",
  ].join("\n"),
};

describe("shellCheckFindings", () => {
  test("turns each comment into an annotation that names the rule and its page", () => {
    expect(
      shellCheckFindings(
        JSON.stringify({
          comments: [
            {
              file: "hooks/run.sh",
              line: 2,
              endLine: 2,
              column: 6,
              endColumn: 8,
              level: "info",
              code: 2086,
              message: "Double quote to prevent globbing and word splitting.",
              fix: null,
            },
          ],
        }),
      ),
    ).toEqual([
      {
        file: "hooks/run.sh",
        line: 2,
        col: 6,
        message:
          "hooks/run.sh line 2, column 6: Double quote to prevent globbing and word splitting. (SC2086, info). See https://www.shellcheck.net/wiki/SC2086",
      },
    ]);
  });

  test.each([
    ["no comments list", "{}"],
    ["a comment without its code", '{"comments":[{"file":"a.sh"}]}'],
    ["a list", "[]"],
  ])("refuses a report with %s", (_, report) => {
    expect(() => shellCheckFindings(report)).toThrow(
      `ShellCheck printed a report this check can't read: ${report}`,
    );
  });
});

describe("main", () => {
  // ShellCheck in WebAssembly takes seconds over every script here.
  test("passes on this repository", async () => {
    const log = spyOn(console, "log").mockImplementation(() => undefined);

    try {
      expect(await main()).toBe(0);
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(
          /^checked \d+ shell scripts with ShellCheck v0\.11\.0$/,
        ),
      );
    } finally {
      log.mockRestore();
    }
  }, 60_000);

  test("fails on a finding in any shell script, by extension or shebang", async () => {
    const { code, errors } = await run({
      "hooks/run.sh": "#!/bin/sh\necho $1\n",
      "bin/tool": "#!/usr/bin/env bash\nrm -rf $2\n",
      "scripts/build.ts": "#!/usr/bin/env bun\nconsole.log($1);\n",
    });

    expect(code).toBe(1);
    expect(errors).toEqual([
      "::error file=bin/tool,line=2,col=8::bin/tool line 2, column 8: Double quote to prevent globbing and word splitting. (SC2086, info). See https://www.shellcheck.net/wiki/SC2086",
      "::error file=hooks/run.sh,line=2,col=6::hooks/run.sh line 2, column 6: Double quote to prevent globbing and word splitting. (SC2086, info). See https://www.shellcheck.net/wiki/SC2086",
    ]);
  });

  test("follows a sourced helper from the hook's directory with the repository's .shellcheckrc", async () => {
    const { code, logs } = await run({
      ".shellcheckrc": await Bun.file(
        new URL("../.shellcheckrc", import.meta.url),
      ).text(),
      ...HOOK_WITH_HELPER,
    });

    expect(code).toBe(0);
    expect(logs).toEqual(["checked 2 shell scripts with ShellCheck v0.11.0"]);
  });

  test("can't follow the helper without .shellcheckrc", async () => {
    const { code, errors } = await run(HOOK_WITH_HELPER);

    expect(code).toBe(1);
    expect(errors.join("\n")).toContain(
      "hooks/run.sh line 3, column 3: Not following",
    );
  });

  test("fails with ShellCheck's error when it can't check the scripts", async () => {
    const shellCheck = spyOn(shellcheck, "runShellCheck").mockResolvedValue({
      stdout: "",
      stderr: "hooks/run.sh: Permission denied\n",
      exitCode: 2,
    });

    try {
      const { code, errors } = await run({ "hooks/run.sh": "echo hi\n" });

      expect(code).toBe(2);
      expect(errors).toEqual([
        "ShellCheck couldn't check the shell scripts (exit code 2): hooks/run.sh: Permission denied",
      ]);
    } finally {
      shellCheck.mockRestore();
    }
  });

  test("passes a repository with no shell scripts", async () => {
    const { code, logs } = await run({ "README.md": "# Acme Books\n" });

    expect(code).toBe(0);
    expect(logs).toEqual(["found no shell scripts to check"]);
  });
});
