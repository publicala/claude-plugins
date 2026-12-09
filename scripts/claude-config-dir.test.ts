import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { repoFiles } from "./repo-files";
import { readTypeScript } from "./typescript-source";
import { lineAt } from "./workflow-command";

// Claude Code keeps its config directory and its account file (.claude.json)
// in CLAUDE_CONFIG_DIR when it's set, and under the home directory when it's
// unset or empty. A path to either one built on $HOME, or one that keeps an
// empty CLAUDE_CONFIG_DIR as an empty path, reads or writes another
// profile's files.

const ROOT = join(import.meta.dir, "..");

// Plugin files that keep their own data under ~/.claude, each with its reason.
const EXCEPTIONS = new Map([
  [
    "plugins/bonsai/hooks/log-load.ts",
    "bonsai keeps its load log under ~/.claude/bonsai, the path bonsai's skills read, and Claude Code never reads it",
  ],
]);

const PROBLEM =
  "finds Claude's files under $HOME, so a session whose CLAUDE_CONFIG_DIR names another directory reads or writes the wrong profile.";
const SHELL_FIX =
  'Write "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" for the config directory and "${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json" for the account file, with no fallback to $HOME.';
const TYPESCRIPT_FIX =
  'Write process.env["CLAUDE_CONFIG_DIR"] || join(homedir(), ".claude") for the config directory and join(process.env["CLAUDE_CONFIG_DIR"] || homedir(), ".claude.json") for the account file, with no fallback to homedir().';

const SHELL_SHEBANG =
  /^#!\s*(?:\S*\/)?(?:env\s+(?:-\S+\s+)*)?(?:sh|bash|zsh)(?:\s|$)/;

// $HOME/.claude, ${HOME}/.claude, "$HOME"/.claude or ~/.claude, which the
// account file and every path under the config directory start with.
const SHELL_HOME_PATH =
  /(?:\$HOME|\$\{HOME\}|"\$HOME"|(?<![\w/])~)\/\.claude(?![\w-])/g;

const SHELL_CONFIG_DIRECTORY_DEFAULT = /\$\{CLAUDE_CONFIG_DIR:-$/;

// A default that applies only when CLAUDE_CONFIG_DIR is unset.
const SHELL_UNSET_ONLY_DEFAULT = "${CLAUDE_CONFIG_DIR-";

// The home directory, as a module names it.
const HOME = String.raw`(?:(?:os\.)?homedir\(\)|home|process\.env\.HOME|process\.env\[["']HOME["']\]|Bun\.env\.HOME)`;

// join(homedir(), ".claude"), the account file or a path under the config
// directory in the same call, and `${homedir()}/.claude` in a template.
const TYPESCRIPT_HOME_PATH = new RegExp(
  String.raw`\b(?:join|resolve)\(\s*${HOME}\s*,\s*["']\.claude(?:\.json)?["'/]|\$\{\s*${HOME}\s*\}\/\.claude(?![\w-])`,
  "g",
);

// The config directory alone, the one path a fallback to the home
// directory may name.
const TYPESCRIPT_CONFIG_DIRECTORY = new RegExp(
  String.raw`^(?:(?:join|resolve)\(\s*${HOME}\s*,\s*(["'])\.claude\1\s*,?\s*\)|\$\{\s*${HOME}\s*\}\/\.claude\`)`,
);

// CLAUDE_CONFIG_DIR, then || right before the fallback.
const TYPESCRIPT_CONFIG_DIRECTORY_FALLBACK =
  /CLAUDE_CONFIG_DIR\b[^;]*\|\|\s*`?$/;

// A fallback that applies only when CLAUDE_CONFIG_DIR is unset.
const TYPESCRIPT_UNSET_ONLY_FALLBACK = /CLAUDE_CONFIG_DIR\b["'\]]*\s*\?\?/g;

/** Whether a file's first line runs it with sh, bash or zsh. */
function hasShellShebang(text: string): boolean {
  return SHELL_SHEBANG.test(text.split("\n", 1)[0] ?? "");
}

/**
 * The lines of a shell script that reach Claude's files outside the profile
 * Claude Code reads: a path built on the home directory, or a
 * ${CLAUDE_CONFIG_DIR-...} default. Comment lines are skipped, and so is
 * the config directory as the whole default of ${CLAUDE_CONFIG_DIR:-...}.
 */
function shellLinesOutsideProfile(script: string): number[] {
  return script.split("\n").flatMap((line, index) => {
    if (/^\s*#/.test(line)) {
      return [];
    }

    const isFlagged =
      line.includes(SHELL_UNSET_ONLY_DEFAULT) ||
      [...line.matchAll(SHELL_HOME_PATH)].some(
        ({ 0: path, index: start }) =>
          !SHELL_CONFIG_DIRECTORY_DEFAULT.test(line.slice(0, start)) ||
          line[start + path.length] !== "}",
      );

    return isFlagged ? [index + 1] : [];
  });
}

/**
 * The lines of a TypeScript module that reach Claude's files outside the
 * profile Claude Code reads, in code: a path built on the home directory,
 * or CLAUDE_CONFIG_DIR with ??. A comment or a string names no path, and
 * the config directory as the || fallback of CLAUDE_CONFIG_DIR passes.
 */
function typeScriptLinesOutsideProfile(source: string): number[] {
  const { masked, strings } = readTypeScript(source);
  const stringStarts = new Set(strings.map(({ start }) => start));

  const homePaths = [...source.matchAll(TYPESCRIPT_HOME_PATH)]
    .filter(({ 0: written, index }) => {
      const quote = written.search(/["']\.claude/);

      return (
        masked[index] === source[index] &&
        (quote === -1 || stringStarts.has(index + quote))
      );
    })
    .filter(
      ({ index }) =>
        !TYPESCRIPT_CONFIG_DIRECTORY.test(source.slice(index)) ||
        !TYPESCRIPT_CONFIG_DIRECTORY_FALLBACK.test(
          source.slice(Math.max(0, index - 80), index),
        ),
    )
    .map(({ index }) => index);

  const unsetOnlyFallbacks = [
    ...source.matchAll(TYPESCRIPT_UNSET_ONLY_FALLBACK),
  ]
    .map(({ 0: written, index }) => index + written.length - "??".length)
    .filter((operator) => masked[operator] === "?");

  return [
    ...new Set(
      [...homePaths, ...unsetOnlyFallbacks].map((index) =>
        lineAt(source, index),
      ),
    ),
  ].toSorted((a, b) => a - b);
}

const pluginFiles = repoFiles(ROOT, "plugins").filter((path) =>
  statSync(join(ROOT, path)).isFile(),
);
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

const shellScripts = pluginFiles.filter(
  (path) =>
    path.endsWith(".sh") ||
    (!basename(path).includes(".") && hasShellShebang(read(path))),
);
const modules = pluginFiles.filter(
  (path) => path.endsWith(".ts") && !path.endsWith(".test.ts"),
);

const sites = [
  ...shellScripts.flatMap((path) =>
    shellLinesOutsideProfile(read(path)).map((line) => ({
      path,
      line,
      fix: SHELL_FIX,
    })),
  ),
  ...modules.flatMap((path) =>
    typeScriptLinesOutsideProfile(read(path)).map((line) => ({
      path,
      line,
      fix: TYPESCRIPT_FIX,
    })),
  ),
];

describe("CLAUDE_CONFIG_DIR", () => {
  test("every plugin script finds Claude's files through CLAUDE_CONFIG_DIR", () => {
    expect(shellScripts.length).toBeGreaterThan(5);
    expect(modules.length).toBeGreaterThan(5);
    expect(
      sites
        .filter(({ path }) => !EXCEPTIONS.has(path))
        .map(({ path, line, fix }) => `${path}:${line} ${PROBLEM} ${fix}`),
    ).toEqual([]);
  });

  test("every exception still names a file with a path under $HOME", () => {
    const flagged = new Set(sites.map(({ path }) => path));

    expect([...EXCEPTIONS.keys()].filter((path) => !flagged.has(path))).toEqual(
      [],
    );
  });
});

describe("shellLinesOutsideProfile", () => {
  test("flags a path to Claude's files on the home directory, and an unset-only default", () => {
    expect(
      shellLinesOutsideProfile(
        [
          'skills="$HOME/.claude/skills"',
          'for config in "${CLAUDE_CONFIG_DIR:+$CLAUDE_CONFIG_DIR/.claude.json}" "$HOME/.claude.json"; do',
          'settings="${HOME}/.claude/settings.json"',
          'agents="$HOME"/.claude/agents',
          "cat ~/.claude.json",
          'account="${CLAUDE_CONFIG_DIR:-$HOME/.claude.json}"',
          'skills="${CLAUDE_CONFIG_DIR:-$HOME/.claude/skills}"',
          'echo "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "$HOME/.claude"',
          'config_directory="${CLAUDE_CONFIG_DIR-$HOME/.claude}"',
          'account_file="${CLAUDE_CONFIG_DIR-$HOME}/.claude.json"',
        ].join("\n"),
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test("passes the config directory as CLAUDE_CONFIG_DIR's :- default, and comments", () => {
    expect(
      shellLinesOutsideProfile(
        [
          'config_directory="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"',
          'skills="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"',
          'account_file="${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json"',
          'commands="${CLAUDE_CONFIG_DIR:-${HOME}/.claude}/commands"',
          "# ~/.claude",
          "  # Links into $HOME/.claude/skills.",
          "# ${CLAUDE_CONFIG_DIR-$HOME/.claude}",
          'plugin="$repo/.claude-plugin/plugin.json"',
          'rules="$repository/.claude/rules"',
          'claudette="$HOME/.claudette"',
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});

describe("typeScriptLinesOutsideProfile", () => {
  test("flags a path to Claude's files on the home directory, and CLAUDE_CONFIG_DIR with ??, in code", () => {
    expect(
      typeScriptLinesOutsideProfile(
        [
          'const settings = join(homedir(), ".claude", "settings.json");',
          'const account = join(os.homedir(), ".claude.json");',
          'const skills = resolve(process.env.HOME, ".claude/skills");',
          "const log = join(home, '.claude');",
          "const agents = `${homedir()}/.claude/agents`;",
          'const config = process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude.json");',
          "const projects =",
          '  process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude", "projects");',
          'const hooks = join(process.env["HOME"], ".claude", "hooks");',
          'const plugins = join(Bun.env.HOME, ".claude", "plugins");',
          'const config = process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude");',
          'const profile = join(process.env["CLAUDE_CONFIG_DIR"] ?? homedir(), ".claude.json");',
          "const directory = Bun.env.CLAUDE_CONFIG_DIR ?? `${homedir()}/.claude`;",
          "const settings =",
          "  process.env.CLAUDE_CONFIG_DIR ??",
          '  join(homedir(), ".claude");',
        ].join("\n"),
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 15, 16]);
  });

  test("passes the config directory as CLAUDE_CONFIG_DIR's || fallback, comments and strings", () => {
    expect(
      typeScriptLinesOutsideProfile(
        [
          'const config = process.env["CLAUDE_CONFIG_DIR"] || join(homedir(), ".claude");',
          "const claudeHome =",
          '  process.env["CLAUDE_CONFIG_DIR"] || join(homedir(), ".claude");',
          'const account = join(process.env["CLAUDE_CONFIG_DIR"] || homedir(), ".claude.json");',
          "const profile = Bun.env.CLAUDE_CONFIG_DIR || `${homedir()}/.claude`;",
          '// Reads join(homedir(), ".claude", "settings.json").',
          "// CLAUDE_CONFIG_DIR ?? homedir()",
          'const hint = "Set CLAUDE_CONFIG_DIR ?? nothing";',
          "/* `${homedir()}/.claude` */",
          'const text = "${homedir()}/.claude";',
          'const help = "Run join(homedir(), \\".claude\\")";',
          'const example = `join(homedir(), ".claude")`;',
          'const rules = join(root, ".claude", "rules");',
          'const plugin = join(homedir(), ".claude-plugin");',
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});

describe("hasShellShebang", () => {
  test("reads sh, bash and zsh, directly or through env", () => {
    expect(
      [
        "#!/bin/sh\necho",
        "#!/usr/bin/env bash",
        "#!/bin/zsh -e",
        "#!/usr/bin/env -S bash -e",
        "#!/usr/bin/env bun",
        "#!/usr/bin/env node",
        "echo #!/bin/sh",
      ].map(hasShellShebang),
    ).toEqual([true, true, true, true, false, false, false]);
  });
});
