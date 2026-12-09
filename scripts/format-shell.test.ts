import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { chmod, rm } from "node:fs/promises";
import { join } from "node:path";

import { firstChangedLine, formatShell, main } from "./format-shell";
import { tempRepo } from "./temp-repo";

const UNFORMATTED = [
  "#!/bin/sh",
  'case "$1" in',
  "start) echo   started;  exit 0 ;;",
  "esac",
  'if [ -n "$2" ]',
  "then",
  "    echo two",
  "fi",
  "",
].join("\n");

const FORMATTED = [
  "#!/bin/sh",
  'case "$1" in',
  "  start)",
  "    echo started",
  "    exit 0",
  "    ;;",
  "esac",
  'if [ -n "$2" ]; then',
  "  echo two",
  "fi",
  "",
].join("\n");

async function run(
  files: Record<string, string>,
  args: string[],
): Promise<{
  code: number;
  errors: string[];
  logs: string[];
  read: (path: string) => string;
  cleanUp: () => Promise<void>;
}> {
  const root = await tempRepo(files);
  const error = spyOn(console, "error").mockImplementation(() => undefined);
  const log = spyOn(console, "log").mockImplementation(() => undefined);

  try {
    const code = main(root, args);

    return {
      code,
      errors: error.mock.calls.map(([line]) => String(line)),
      logs: log.mock.calls.map(([line]) => String(line)),
      read: (path) => readFileSync(join(root, path), "utf8"),
      cleanUp: () => rm(root, { recursive: true, force: true }),
    };
  } finally {
    error.mockRestore();
    log.mockRestore();
  }
}

describe("formatShell", () => {
  test("indents by two spaces, with case patterns under their case", () => {
    expect(formatShell("run.sh", UNFORMATTED)).toEqual({
      formatted: FORMATTED,
    });
  });

  test("leaves a formatted script as it is", () => {
    expect(formatShell("run.sh", FORMATTED)).toEqual({ formatted: FORMATTED });
  });

  test("names the line and column where the script stops parsing", () => {
    expect(formatShell("hooks/run.sh", "echo one\nif then\n")).toEqual({
      problem: {
        line: 2,
        col: 1,
        message:
          "hooks/run.sh line 2, column 1: `if` must be followed by a statement list",
      },
    });
  });
});

describe("firstChangedLine", () => {
  test.each<[string, string, string, number]>([
    ["a changed line", "a\nb\nc\n", "a\nB\nc\n", 2],
    ["a line split in two", "a\nb; c\n", "a\nb\nc\n", 2],
    ["a missing final newline", "a\nb", "a\nb\n", 2],
    ["a dropped last line", "a\nb\n\n", "a\nb\n", 3],
  ])("finds %s", (_, before, after, line) => {
    expect(firstChangedLine(before, after)).toBe(line);
  });
});

describe("main", () => {
  test("passes on this repository", async () => {
    const log = spyOn(console, "log").mockImplementation(() => undefined);

    try {
      expect(main(undefined, ["--check"])).toBe(0);
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(/^checked \d+ shell scripts with shfmt$/),
      );
    } finally {
      log.mockRestore();
    }
  });

  test("checks every shell script, by extension or shebang, and names the first line shfmt changes", async () => {
    const result = await run(
      {
        "hooks/run.sh": UNFORMATTED,
        "bin/tool": `#!/usr/bin/env bash\n${UNFORMATTED.replace("#!/bin/sh\n", "")}`,
        "bin/formatted": FORMATTED,
        "scripts/build.ts": "#!/usr/bin/env bun\nconsole.log(  1 )\n",
      },
      ["--check"],
    );

    try {
      expect(result.code).toBe(1);
      expect(result.errors).toEqual([
        "::error file=bin/tool,line=3::bin/tool line 3: shfmt formats it differently. Run `bun run format` to rewrite the file.",
        "::error file=hooks/run.sh,line=3::hooks/run.sh line 3: shfmt formats it differently. Run `bun run format` to rewrite the file.",
      ]);
      expect(result.read("hooks/run.sh")).toBe(UNFORMATTED);
    } finally {
      await result.cleanUp();
    }
  });

  test("rewrites the scripts shfmt changes and keeps their mode", async () => {
    const root = await tempRepo({
      "hooks/run.sh": UNFORMATTED,
      "hooks/done.sh": FORMATTED,
    });
    const log = spyOn(console, "log").mockImplementation(() => undefined);

    try {
      await chmod(join(root, "hooks/run.sh"), 0o755);

      expect(main(root, [])).toBe(0);
      expect(readFileSync(join(root, "hooks/run.sh"), "utf8")).toBe(FORMATTED);
      expect(statSync(join(root, "hooks/run.sh")).mode & 0o777).toBe(0o755);
      expect(log).toHaveBeenCalledWith(
        "formatted 1 of 2 shell scripts with shfmt",
      );
    } finally {
      log.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("formats only the shell scripts among the paths it gets", async () => {
    const result = await run(
      {
        "hooks/run.sh": UNFORMATTED,
        "hooks/other.sh": UNFORMATTED,
        "README.md": "#  Title\n",
      },
      ["hooks/run.sh", "README.md"],
    );

    try {
      expect(result.code).toBe(0);
      expect(result.read("hooks/run.sh")).toBe(FORMATTED);
      expect(result.read("hooks/other.sh")).toBe(UNFORMATTED);
      expect(result.read("README.md")).toBe("#  Title\n");
      expect(result.logs).toEqual([
        "formatted 1 of 1 shell scripts with shfmt",
      ]);
    } finally {
      await result.cleanUp();
    }
  });

  test("takes each path after -- literally, as a file name", async () => {
    const result = await run(
      {
        "hooks/[x].sh": UNFORMATTED,
        "hooks/x.sh": UNFORMATTED,
        "--notes": "Notes.\n",
      },
      ["--", "hooks/[x].sh", "--notes"],
    );

    try {
      expect(result.code).toBe(0);
      expect(result.read("hooks/[x].sh")).toBe(FORMATTED);
      expect(result.read("hooks/x.sh")).toBe(UNFORMATTED);
    } finally {
      await result.cleanUp();
    }
  });

  test.each([[[]], [["--check"]]])(
    "fails on a script shfmt can't parse, with arguments %p",
    async (args) => {
      const result = await run({ "hooks/run.sh": "if then\n" }, args);

      try {
        expect(result.code).toBe(1);
        expect(result.errors).toEqual([
          "::error file=hooks/run.sh,line=1,col=1::hooks/run.sh line 1, column 1: `if` must be followed by a statement list",
        ]);
        expect(result.read("hooks/run.sh")).toBe("if then\n");
      } finally {
        await result.cleanUp();
      }
    },
  );
});
