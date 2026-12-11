import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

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
          (file) => relative(root, file),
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

  test("puts a missing key on the line of the nearest key above it, and reads an index in brackets", async () => {
    const root = await tempRepo({
      ".claude-plugin/marketplace.json": MARKETPLACE_JSON,
    });

    try {
      expect(
        reportProblems(
          report({
            file: join(root, ".claude-plugin/marketplace.json"),
            errors: [
              { path: "plugins.0.version", message: "Invalid input" },
              { path: "plugins[0].source", message: "Not a folder" },
              { path: "plugins[0] → source", message: "Invalid input" },
            ],
          }),
          (file) => relative(root, file),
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
          line: 11,
          message:
            "claude plugin validate reports an error at plugins[0].source: Not a folder",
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

  test("keeps the message without a line when the file is no file it can read", async () => {
    const root = await tempRepo({ "plugins/demo/hooks/hooks.json/x": "" });

    try {
      expect(
        reportProblems(
          report(
            null,
            fileReport({
              file: join(root, "plugins/demo/hooks/hooks.json"),
              warnings: [{ path: "hooks", message: "Not a regular file." }],
            }),
          ),
          (file) => relative(root, file),
        ),
      ).toEqual([
        {
          file: "plugins/demo/hooks/hooks.json",
          line: undefined,
          message:
            "claude plugin validate reports a warning at hooks: Not a regular file.",
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("leaves the plugin.json findings the marketplace repeats to the plugin's own run", () => {
    expect(
      reportProblems(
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
        (file) => relative("/repo", file),
      ),
    ).toEqual([]);
  });
});

interface FakeRun {
  stdout: string;
  exitCode?: number;
  stderr?: string;
  // Seconds the run takes, after which it writes <index>.done.
  seconds?: number;
}

// The stand-in reads the directory that holds the manifest it validates
// into this placeholder, the root for the marketplace and the staged copy
// for a plugin.
const DIRECTORY = "@DIRECTORY@";

/**
 * A stand-in for claude that prints a report for the marketplace and for
 * the demo plugin, and fails any other call.
 */
async function fakeClaude(
  directory: string,
  runs: { marketplace: FakeRun; demo: FakeRun },
): Promise<string> {
  const cases = await Promise.all(
    [
      { pattern: "*'/.claude-plugin/marketplace.json'", run: runs.marketplace },
      { pattern: "*'/demo/.claude-plugin/plugin.json'", run: runs.demo },
    ].map(async ({ pattern, run }, index) => {
      const stdout = join(directory, `${index}.out`);

      await writeFile(stdout, run.stdout);

      return `  ${pattern})\n    sleep ${run.seconds ?? 0}\n    sed "s|${DIRECTORY}|$directory|g" '${stdout}'\n    printf '%s' '${run.stderr ?? ""}' >&2\n    touch '${join(directory, `${index}.done`)}'\n    exit ${run.exitCode ?? 0}\n    ;;`;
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
      'directory="${4%/.claude-plugin/*}"',
      `printf '%s %s\\n' "$CLAUDE_CONFIG_DIR" "$PWD" >> '${join(directory, "calls")}'`,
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
  runs: { marketplace: FakeRun; demo: FakeRun },
  use: (root: string, claude: string) => Promise<void>,
): Promise<void> {
  const root = await tempRepo({
    ".claude-plugin/marketplace.json": MARKETPLACE_JSON,
    "plugins/demo/.claude-plugin/plugin.json": PLUGIN_JSON,
  });
  const tools = await mkdtemp(join(tmpdir(), "claude-"));

  try {
    await use(realpathSync(root), await fakeClaude(tools, runs));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(tools, { recursive: true, force: true });
  }
}

/** A report of the manifest, with only the missing version. */
const passing = (manifest: string): FakeRun => ({
  stdout: JSON.stringify({
    manifest: {
      file: `${DIRECTORY}/.claude-plugin/${manifest}`,
      errors: [],
      warnings: [MISSING_VERSION],
    },
    contents: [],
  }),
});

describe("validateWithClaude", () => {
  test("validates the marketplace and every plugin, and passes the missing version", async () => {
    await withFakeClaude(
      {
        marketplace: passing("marketplace.json"),
        demo: passing("plugin.json"),
      },
      async (root, claude) => {
        expect(await validateWithClaude(root, claude)).toEqual({
          plugins: 1,
          problems: [],
        });

        // Each run gets a profile of its own in the work directory.
        const calls = readFileSync(join(dirname(claude), "calls"), "utf8")
          .trim()
          .split("\n")
          .map((call) => call.split(" "));

        expect(calls).toHaveLength(2);

        for (const [profile, cwd] of calls) {
          expect(cwd).toStartWith(
            join(realpathSync(tmpdir()), "claude-plugin-validate-"),
          );
          expect(profile).toBe(join(cwd ?? "", "profile"));
        }
      },
    );
  });

  test("names the repository file of each finding in a plugin's copy, in order of file and line", async () => {
    await withFakeClaude(
      {
        marketplace: {
          stdout: JSON.stringify({
            manifest: fileReport({
              file: `${DIRECTORY}/.claude-plugin/marketplace.json`,
              warnings: [{ path: "description", message: "Too short." }],
            }),
            contents: [],
          }),
        },
        demo: {
          stdout: JSON.stringify({
            manifest: fileReport({
              file: `${DIRECTORY}/.claude-plugin/plugin.json`,
              warnings: [
                { path: "bogus", message: "Unknown field 'bogus'." },
                { path: "author.name", message: "Too short." },
              ],
            }),
            contents: [
              fileReport({
                file: `${DIRECTORY}/hooks/hooks.json`,
                warnings: [{ path: "hooks", message: "Unknown hook event." }],
              }),
            ],
          }),
        },
      },
      async (root, claude) => {
        expect(
          (await validateWithClaude(root, claude)).problems.map(
            ({ file, line }) => [file, line],
          ),
        ).toEqual([
          [".claude-plugin/marketplace.json", 3],
          ["plugins/demo/.claude-plugin/plugin.json", 5],
          ["plugins/demo/.claude-plugin/plugin.json", 7],
          ["plugins/demo/hooks/hooks.json", undefined],
        ]);
      },
    );
  });

  test("names the marketplace file a linked .claude-plugin directory holds", async () => {
    await withFakeClaude(
      {
        marketplace: {
          stdout: JSON.stringify({
            manifest: fileReport({
              file: `${DIRECTORY}/.claude-plugin/marketplace.json`,
              warnings: [{ path: "description", message: "Too short." }],
            }),
            contents: [],
          }),
        },
        demo: passing("plugin.json"),
      },
      async (root, claude) => {
        await rename(join(root, ".claude-plugin"), join(root, "meta"));
        await symlink("meta", join(root, ".claude-plugin"));

        expect(
          (await validateWithClaude(root, claude)).problems.map(
            ({ file, line }) => [file, line],
          ),
        ).toEqual([["meta/marketplace.json", 3]]);
      },
    );
  });

  test("names the command and its error output when claude prints no report it can read", async () => {
    await withFakeClaude(
      {
        marketplace: {
          stdout: "",
          exitCode: 1,
          stderr: "unknown option --json",
        },
        demo: passing("plugin.json"),
      },
      async (root, claude) => {
        expect(await rejectionOf(validateWithClaude(root, claude))).toEqual(
          new Error(
            "claude plugin validate --json .claude-plugin/marketplace.json exited 1 without a report this check can read. Its error output: unknown option --json",
          ),
        );
      },
    );
  });

  test("waits for every run to end before it reports the error of one", async () => {
    await withFakeClaude(
      {
        marketplace: { stdout: "", exitCode: 1 },
        demo: { ...passing("plugin.json"), seconds: 1 },
      },
      async (root, claude) => {
        expect(await rejectionOf(validateWithClaude(root, claude))).toEqual(
          new Error(
            "claude plugin validate --json .claude-plugin/marketplace.json exited 1 without a report this check can read. Its error output: (none)",
          ),
        );
        expect(existsSync(join(dirname(claude), "1.done"))).toBe(true);
      },
    );
  });

  test("refuses an exit code that its report does not explain", async () => {
    await withFakeClaude(
      {
        marketplace: passing("marketplace.json"),
        demo: { ...passing("plugin.json"), exitCode: 1 },
      },
      async (root, claude) => {
        expect(await rejectionOf(validateWithClaude(root, claude))).toEqual(
          new Error(
            "claude plugin validate --json plugins/demo/.claude-plugin/plugin.json exited 1, and its report names no error. Its error output: (none)",
          ),
        );
      },
    );
  });
});

describe("main", () => {
  test("prints the Claude Code version and exits 0 when only the version is missing", async () => {
    await withFakeClaude(
      {
        marketplace: passing("marketplace.json"),
        demo: passing("plugin.json"),
      },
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
      {
        marketplace: passing("marketplace.json"),
        demo: {
          stdout: JSON.stringify({
            manifest: fileReport({
              file: `${DIRECTORY}/.claude-plugin/plugin.json`,
              warnings: [
                MISSING_VERSION,
                {
                  path: "bogus",
                  message:
                    "Unknown field 'bogus'. Claude Code ignores it at load time.",
                },
              ],
            }),
            contents: [],
          }),
        },
      },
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

/** A hooks.json that runs one command on this event. */
const hooksOn = (event: string): string =>
  JSON.stringify(
    {
      hooks: {
        [event]: [{ hooks: [{ type: "command", command: "echo ready" }] }],
      },
    },
    null,
    2,
  );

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

    test("validates a plugin.json, a hook file and a skill that symlinks share as install copies them, and names the target", async () => {
      const root = await tempRepo({
        ".claude-plugin/marketplace.json": MARKETPLACE_JSON,
        "shared/demo-plugin.json": JSON.stringify({
          name: "demo",
          description: "Prunes.",
          author: { name: "Acme Books" },
        }),
        "shared/hooks.json": hooksOn("SessionStart"),
        "shared/broken-hooks.json": hooksOn("NotAnEvent"),
        "plugins/demo/skills/prune/SKILL.md":
          "---\nname: prune\ndescription: Prunes the catalog.\n---\n\nPrune it.\n",
      });
      const link = join(root, "plugins/demo/hooks/hooks.json");

      try {
        // Install keeps a link inside the plugin, and Claude Code follows it.
        await mkdir(join(root, "plugins/demo/skills/trim"));
        await symlink(
          "../prune/SKILL.md",
          join(root, "plugins/demo/skills/trim/SKILL.md"),
        );
        await mkdir(join(root, "plugins/demo/.claude-plugin"), {
          recursive: true,
        });
        await symlink(
          "../../../shared/demo-plugin.json",
          join(root, "plugins/demo/.claude-plugin/plugin.json"),
        );
        await mkdir(dirname(link));
        await symlink("../../../shared/hooks.json", link);

        expect(
          (await validateWithClaude(root, realClaudePath())).problems,
        ).toEqual([]);

        await rm(link);
        await symlink("../../../shared/broken-hooks.json", link);

        expect(
          (await validateWithClaude(root, realClaudePath())).problems.map(
            ({ file, line }) => [file, line],
          ),
        ).toEqual([["shared/broken-hooks.json", 2]]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test("fails on a link in a plugin's bundle cache, which install keeps", async () => {
      const root = await tempRepo({
        ".claude-plugin/marketplace.json": MARKETPLACE_JSON,
        "plugins/demo/.claude-plugin/plugin.json": JSON.stringify({
          name: "demo",
          description: "Prunes.",
          author: { name: "Acme Books" },
        }),
        "plugins/demo/README.md": "# Demo\n",
      });

      try {
        await mkdir(join(root, "plugins/demo/.mcpb-cache"));
        await symlink(
          "../README.md",
          join(root, "plugins/demo/.mcpb-cache/readme.md"),
        );

        const { problems } = await validateWithClaude(root, realClaudePath());

        // The marketplace run reports it on the plugin's source too.
        expect(problems.map(({ file }) => file)).toEqual([
          ".claude-plugin/marketplace.json",
          "plugins/demo/.mcpb-cache",
        ]);

        for (const { message } of problems) {
          expect(message).toMatch(
            /^claude plugin validate reports an error at [^:]+: (plugins\/demo\/)?\.mcpb-cache\/readme\.md is a link\./,
          );
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  },
);
