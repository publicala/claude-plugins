import { describe, expect, spyOn, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  isAcceptedWarning,
  main,
  parseReport,
  reportProblems,
  type ValidationReport,
  validateWithClaude,
} from "./claude-plugin-validate";
import { tempRepo } from "./temp-repo";

const MISSING_VERSION = {
  path: "version",
  message:
    'No version specified. Consider adding a version following semver (e.g., "1.0.0")',
};

const MARKETPLACE_JSON = JSON.stringify(
  {
    name: "acme-books",
    description: "Plugins by Acme Books.",
    owner: { name: "Acme Books" },
    plugins: [
      {
        name: "demo",
        description: "Prunes.",
        source: "./plugins/demo",
      },
    ],
  },
  null,
  2,
);

const PLUGIN_JSON = JSON.stringify(
  {
    name: "demo",
    description: "Prunes.",
    author: { name: "Acme Books" },
    bogus: true,
  },
  null,
  2,
);

type FileReport = ValidationReport["contents"][number];

function fileReport(fields: Partial<FileReport>): FileReport {
  return { file: "", errors: [], warnings: [], ...fields };
}

/** A report with these file reports, the manifest first. */
function report(
  manifest: Partial<FileReport> | null,
  ...contents: Partial<FileReport>[]
): ValidationReport {
  return {
    manifest: manifest === null ? null : fileReport(manifest),
    contents: contents.map(fileReport),
  };
}

/** What the promise rejects with. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  throw new Error("The promise resolved, and the test expects a rejection.");
}

describe("parseReport", () => {
  test("reads the manifest and the contents of a report", () => {
    const manifest = {
      file: "/repo/.claude-plugin/plugin.json",
      type: "plugin",
      errors: [],
      warnings: [{ ...MISSING_VERSION, code: null }],
    };

    expect(
      parseReport(
        JSON.stringify({ success: true, manifest, contents: [], advice: [] }),
      ),
    ).toEqual({ manifest, contents: [] });
    expect(parseReport('{"manifest":null,"contents":[]}')).toEqual({
      manifest: null,
      contents: [],
    });
  });

  test("returns undefined for output of another shape", () => {
    expect(parseReport("Validating plugin manifest")).toBeUndefined();
    expect(parseReport("[]")).toBeUndefined();
    expect(parseReport('{"manifest":{"file":"x"},"contents":[]}')).toBe(
      undefined,
    );
    expect(
      parseReport(
        '{"manifest":null,"contents":[{"file":"x","errors":[{"path":1}],"warnings":[]}]}',
      ),
    ).toBeUndefined();
  });
});

describe("isAcceptedWarning", () => {
  test("accepts the missing version and no other finding about it", () => {
    expect(isAcceptedWarning(MISSING_VERSION)).toBe(true);
    expect(
      isAcceptedWarning({
        path: "version",
        message: 'Version "one" is not valid semver.',
      }),
    ).toBe(false);
    expect(
      isAcceptedWarning({
        path: "author",
        message: "No version specified, and no author.",
      }),
    ).toBe(false);
  });
});

describe("reportProblems", () => {
  test("names each error and warning of the manifest and the contents, and the line of a JSON key", async () => {
    const root = await tempRepo({
      "plugins/demo/.claude-plugin/plugin.json": PLUGIN_JSON,
    });

    try {
      expect(
        reportProblems(
          root,
          report(
            {
              file: join(root, "plugins/demo/.claude-plugin/plugin.json"),
              warnings: [
                {
                  path: "bogus",
                  message:
                    "Unknown field 'bogus'. Claude Code ignores it at load time.",
                },
                MISSING_VERSION,
              ],
            },
            {
              file: join(root, "plugins/demo/commands/prune.md"),
              errors: [
                {
                  path: "allowed-tools",
                  message:
                    "allowed-tools must be a string or array of strings, got number.",
                },
              ],
            },
          ),
        ),
      ).toEqual([
        {
          file: "plugins/demo/.claude-plugin/plugin.json",
          line: 7,
          message:
            "claude plugin validate reports a warning at bogus: Unknown field 'bogus'. Claude Code ignores it at load time.",
        },
        {
          file: "plugins/demo/commands/prune.md",
          line: undefined,
          message:
            "claude plugin validate reports an error at allowed-tools: allowed-tools must be a string or array of strings, got number.",
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("puts a missing key on the line of the nearest key above it", async () => {
    const root = await tempRepo({
      ".claude-plugin/marketplace.json": MARKETPLACE_JSON,
    });

    try {
      expect(
        reportProblems(
          root,
          report({
            file: join(root, ".claude-plugin/marketplace.json"),
            errors: [
              { path: "plugins.0.version", message: "Invalid input" },
              { path: "plugins[0] → source", message: "Invalid input" },
            ],
          }),
        ),
      ).toEqual([
        {
          file: ".claude-plugin/marketplace.json",
          line: 8,
          message:
            "claude plugin validate reports an error at plugins.0.version: Invalid input",
        },
        {
          file: ".claude-plugin/marketplace.json",
          line: undefined,
          message:
            "claude plugin validate reports an error at plugins[0] → source: Invalid input",
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("leaves the plugin.json findings the marketplace repeats to the plugin's own run", () => {
    expect(
      reportProblems(
        "/repo",
        report({
          file: "/repo/.claude-plugin/marketplace.json",
          errors: [
            { path: "plugins[0] plugin.json → name", message: "Required" },
          ],
          warnings: [
            { ...MISSING_VERSION, path: "plugins[0] plugin.json → version" },
            { path: "plugins[1] plugin.json → bogus", message: "Unknown" },
          ],
        }),
      ),
    ).toEqual([]);
  });

  test("names the root as . when a finding is about the root itself", () => {
    expect(
      reportProblems(
        "/repo",
        report(
          null,
          {
            file: "/repo",
            errors: [{ path: "directory", message: "No manifest found." }],
          },
          { file: "/repo/hooks/hooks.json", warnings: [] },
        ),
      ),
    ).toEqual([
      {
        file: ".",
        line: undefined,
        message:
          "claude plugin validate reports an error at directory: No manifest found.",
      },
    ]);
  });
});

/**
 * A stand-in for claude that prints a report for each target it expects,
 * and fails a call it does not.
 */
async function fakeClaude(
  directory: string,
  runs: Record<string, { stdout: string; exitCode?: number; stderr?: string }>,
): Promise<string> {
  const cases = await Promise.all(
    Object.entries(runs).map(async ([target, run], index) => {
      const stdout = join(directory, `${index}.out`);

      await writeFile(stdout, run.stdout);

      return `  '${target}')\n    cat '${stdout}'\n    printf '%s' '${run.stderr ?? ""}' >&2\n    exit ${run.exitCode ?? 0}\n    ;;`;
    }),
  );
  const claude = join(directory, "claude");

  await writeFile(
    claude,
    [
      "#!/bin/sh",
      'if [ "$1" = --version ]; then',
      "  echo '2.1.332 (Claude Code)'",
      "  exit 0",
      "fi",
      'case "$4" in',
      ...cases,
      "esac",
      'echo "unexpected call: $*" >&2',
      "exit 2",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  return claude;
}

/** A repository with one plugin, and a stand-in claude that reports on it. */
async function withFakeClaude(
  runs: (
    root: string,
  ) => Record<string, { stdout: string; exitCode?: number; stderr?: string }>,
  use: (root: string, claude: string) => Promise<void>,
): Promise<void> {
  const root = realpathSync(
    await tempRepo({
      ".claude-plugin/marketplace.json": MARKETPLACE_JSON,
      "plugins/demo/.claude-plugin/plugin.json": PLUGIN_JSON,
    }),
  );
  const tools = await mkdtemp(join(tmpdir(), "claude-"));

  try {
    await use(root, await fakeClaude(tools, runs(root)));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(tools, { recursive: true, force: true });
  }
}

const passing = (file: string) =>
  JSON.stringify({
    manifest: { file, errors: [], warnings: [MISSING_VERSION] },
    contents: [],
  });

const hooksReport = (root: string): FileReport =>
  fileReport({
    file: join(root, "plugins/demo/hooks/hooks.json"),
    warnings: [{ path: "hooks", message: "Unknown hook event." }],
  });

describe("validateWithClaude", () => {
  test("validates the marketplace and every plugin, and passes the missing version", async () => {
    await withFakeClaude(
      (root) => ({
        [root]: {
          stdout: passing(join(root, ".claude-plugin/marketplace.json")),
        },
        [join(root, "plugins/demo")]: {
          stdout: passing(
            join(root, "plugins/demo/.claude-plugin/plugin.json"),
          ),
        },
      }),
      async (root, claude) => {
        expect(await validateWithClaude(root, claude)).toEqual({
          plugins: 1,
          problems: [],
        });
      },
    );
  });

  test("reports a finding two runs share once, in order of file and line", async () => {
    await withFakeClaude(
      (root) => ({
        [root]: {
          stdout: JSON.stringify({
            manifest: {
              file: join(root, ".claude-plugin/marketplace.json"),
              errors: [],
              warnings: [],
            },
            contents: [hooksReport(root)],
          }),
        },
        [join(root, "plugins/demo")]: {
          stdout: JSON.stringify({
            manifest: {
              file: join(root, "plugins/demo/.claude-plugin/plugin.json"),
              errors: [],
              warnings: [
                { path: "bogus", message: "Unknown field 'bogus'." },
                { path: "author.name", message: "Too short." },
              ],
            },
            contents: [hooksReport(root)],
          }),
        },
      }),
      async (root, claude) => {
        expect(
          (await validateWithClaude(root, claude)).problems.map(
            ({ file, line }) => [file, line],
          ),
        ).toEqual([
          ["plugins/demo/.claude-plugin/plugin.json", 5],
          ["plugins/demo/.claude-plugin/plugin.json", 7],
          ["plugins/demo/hooks/hooks.json", undefined],
        ]);
      },
    );
  });

  test("names the command and its error output when claude prints no report it can read", async () => {
    await withFakeClaude(
      (root) => ({
        [root]: { stdout: "", exitCode: 1, stderr: "unknown option --json" },
        [join(root, "plugins/demo")]: {
          stdout: passing(
            join(root, "plugins/demo/.claude-plugin/plugin.json"),
          ),
        },
      }),
      async (root, claude) => {
        expect(await rejectionOf(validateWithClaude(root, claude))).toEqual(
          new Error(
            `claude plugin validate --json . exited 1 without a report this check can read. Run it in ${root} to see why. Its error output: unknown option --json`,
          ),
        );
      },
    );
  });

  test("refuses an exit code that its report does not explain", async () => {
    await withFakeClaude(
      (root) => ({
        [root]: {
          stdout: passing(join(root, ".claude-plugin/marketplace.json")),
        },
        [join(root, "plugins/demo")]: {
          stdout: passing(
            join(root, "plugins/demo/.claude-plugin/plugin.json"),
          ),
          exitCode: 1,
        },
      }),
      async (root, claude) => {
        expect(await rejectionOf(validateWithClaude(root, claude))).toEqual(
          new Error(
            `claude plugin validate --json plugins/demo exited 1, and its report names no error. Run it in ${root} to see why. Its error output: (none)`,
          ),
        );
      },
    );
  });
});

describe("main", () => {
  test("prints the Claude Code version and exits 0 when only the version is missing", async () => {
    await withFakeClaude(
      (root) => ({
        [root]: {
          stdout: passing(join(root, ".claude-plugin/marketplace.json")),
        },
        [join(root, "plugins/demo")]: {
          stdout: passing(
            join(root, "plugins/demo/.claude-plugin/plugin.json"),
          ),
        },
      }),
      async (root, claude) => {
        const log = spyOn(console, "log").mockImplementation(() => undefined);

        try {
          expect(await main(root, claude)).toBe(0);
          expect(log.mock.calls).toEqual([
            [
              "checked the marketplace and 1 plugin with claude plugin validate, 2.1.332 (Claude Code)",
            ],
          ]);
        } finally {
          log.mockRestore();
        }
      },
    );
  });

  test("prints each problem as a GitHub annotation and exits 1", async () => {
    await withFakeClaude(
      (root) => ({
        [root]: {
          stdout: passing(join(root, ".claude-plugin/marketplace.json")),
        },
        [join(root, "plugins/demo")]: {
          stdout: JSON.stringify({
            manifest: {
              file: join(root, "plugins/demo/.claude-plugin/plugin.json"),
              errors: [],
              warnings: [
                MISSING_VERSION,
                {
                  path: "bogus",
                  message:
                    "Unknown field 'bogus'. Claude Code ignores it at load time.",
                },
              ],
            },
            contents: [],
          }),
        },
      }),
      async (root, claude) => {
        const error = spyOn(console, "error").mockImplementation(
          () => undefined,
        );

        try {
          expect(await main(root, claude)).toBe(1);
          expect(error.mock.calls).toEqual([
            [
              "::error file=plugins/demo/.claude-plugin/plugin.json,line=7::claude plugin validate reports a warning at bogus: Unknown field 'bogus'. Claude Code ignores it at load time.",
            ],
          ]);
        } finally {
          error.mockRestore();
        }
      },
    );
  });

  test("names the install when claude is not on PATH", async () => {
    const error = spyOn(console, "error").mockImplementation(() => undefined);

    try {
      expect(await main(join(import.meta.dir, ".."), null)).toBe(1);
      expect(error.mock.calls).toEqual([
        [
          "claude is not on PATH, and this check runs claude plugin validate. Install Claude Code (https://code.claude.com/docs/en/setup), then run it again.",
        ],
      ]);
    } finally {
      error.mockRestore();
    }
  });
});

// The real CLI pins the report's shape. CI installs a pinned release
// (.github/scripts/install-claude-code.sh), so these tests fail there
// without one, and run wherever else claude is on PATH.
const realClaude = Bun.which("claude");
const requiresRealClaude = process.env["CI"] === "true";

function realClaudePath(): string {
  if (realClaude === null) {
    throw new Error(
      "CI runs this test with the claude CLI that ci.yml installs, and PATH holds none.",
    );
  }

  return realClaude;
}

describe.skipIf(realClaude === null && !requiresRealClaude)(
  "with the claude CLI",
  () => {
    test("passes this repository", async () => {
      const log = spyOn(console, "log").mockImplementation(() => undefined);

      try {
        expect(await main(join(import.meta.dir, ".."), realClaudePath())).toBe(
          0,
        );
      } finally {
        log.mockRestore();
      }
    });

    test("fails on what a plugin's install would ignore, and passes the missing version", async () => {
      const root = await tempRepo({
        ".claude-plugin/marketplace.json": MARKETPLACE_JSON,
        "plugins/demo/.claude-plugin/plugin.json": PLUGIN_JSON,
        "plugins/demo/agents/reviewer.md":
          "---\nname: reviewer\n---\n\nReview.\n",
        "plugins/demo/commands/prune.md":
          "---\ndescription: Prunes.\nallowed-tools: 3\n---\n\nPrune.\n",
        "plugins/demo/hooks/hooks.json": JSON.stringify(
          { hooks: { NotAnEvent: [] } },
          null,
          2,
        ),
      });

      try {
        const { plugins, problems } = await validateWithClaude(
          root,
          realClaudePath(),
        );

        expect(plugins).toBe(1);
        expect(problems.map(({ file, line }) => [file, line])).toEqual([
          ["plugins/demo/.claude-plugin/plugin.json", 7],
          ["plugins/demo/agents/reviewer.md", undefined],
          ["plugins/demo/commands/prune.md", undefined],
          ["plugins/demo/hooks/hooks.json", 2],
        ]);

        // The CLI words its own messages, so only their start is pinned.
        for (const [index, start] of [
          /^claude plugin validate reports a warning at bogus: /,
          /^claude plugin validate reports a warning at description: /,
          /^claude plugin validate reports an error at allowed-tools: /,
          /^claude plugin validate reports a warning at hooks: .*NotAnEvent/,
        ].entries()) {
          expect(problems[index]?.message).toMatch(start);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  },
);
