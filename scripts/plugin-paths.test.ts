import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import {
  findEscapingPaths,
  leavesDirectory,
  validateLinkTargets,
  validatePluginPaths,
} from "./plugin-paths";
import { tempRepo } from "./temp-repo";

const SKILL = "plugins/demo/skills/audit/SKILL.md";
const BUILD = "plugins/demo/renderer/build.ts";
const HOOK = "plugins/demo/hooks/run.sh";
const FIX =
  "Install copies the plugin alone, so the path breaks for users. Move the file into the plugin, or commit a symlink inside the plugin that points at it.";

// The line and the path each finding names, for a compact assertion.
function escapes(path: string, lines: string[]): string[] {
  return findEscapingPaths(path, lines.join("\n")).map(
    ({ line, message }) => `${line} ${message.split(", which")[0]}`,
  );
}

describe("findEscapingPaths", () => {
  test("names the path, where it resolves and the fix", () => {
    expect(
      findEscapingPaths(
        SKILL,
        "Read [the root README](../../../../README.md).",
      ),
    ).toEqual([
      {
        line: 1,
        message: `reads ../../../../README.md, which resolves to README.md, outside plugins/demo/. ${FIX}`,
      },
    ]);
  });

  test("reads Markdown links and the variables Claude Code expands, never a command's argument", () => {
    expect(
      escapes(SKILL, [
        "Read [the reference](../../references/rules.md) and [the root](../../../../README.md#top).",
        "",
        "[ref]: ../../../other/SKILL.md",
        "Run `bun ${CLAUDE_PLUGIN_ROOT}/../other/build.ts`, or `bun '${CLAUDE_PLUGIN_ROOT}'/../other/a.ts`.",
        "Install with `bun install --cwd ${CLAUDE_PLUGIN_ROOT}/..`.",
        "Copy `${CLAUDE_SKILL_DIR}/../audit/examples/a.md` and `${CLAUDE_SKILL_DIR}/../../../x`.",
        "Render it: `bun renderer/render.ts ../../figure.diagram.html`.",
        "Write `[example](../../../../README.md)` in a span.",
        "```md",
        "[example](../../../../README.md)",
        "```",
        "See https://example.com/a/../b and [the site](https://example.com/../b).",
      ]),
    ).toEqual([
      "1 reads ../../../../README.md#top",
      "3 reads ../../../other/SKILL.md",
      "4 reads ${CLAUDE_PLUGIN_ROOT}/../other/build.ts",
      "4 reads ${CLAUDE_PLUGIN_ROOT}/../other/a.ts",
      "5 reads ${CLAUDE_PLUGIN_ROOT}/..",
      "6 reads ${CLAUDE_SKILL_DIR}/../../../x",
    ]);
  });

  test("reads a link definition that a list item or a quote indents, never one in an indented code block", () => {
    expect(
      escapes("plugins/demo/references/guide.md", [
        "- Read [the notes][notes].",
        "",
        "    [notes]: ../../shared/notes.md",
        "",
        "> See [the tasks][tasks].",
        ">",
        "> [tasks]: ../../shared/tasks.md",
        "",
        "Write a definition like this one:",
        "",
        "    [example]: ../../shared/example.md",
      ]),
    ).toEqual([
      "3 reads ../../shared/notes.md",
      "7 reads ../../shared/tasks.md",
    ]);
  });

  test("reads a destination the parser can't place, without a line", () => {
    expect(
      findEscapingPaths(
        "plugins/demo/references/guide.md",
        "> See [the README][readme].\n>\n> [readme]:\n> ../../blueprint/README.md\n",
      ),
    ).toEqual([
      {
        line: undefined,
        message: `reads ../../blueprint/README.md, which resolves to plugins/blueprint/README.md, outside plugins/demo/. ${FIX}`,
      },
    ]);
  });

  test("reads only a whole .. segment as the parent directory", () => {
    expect(
      findEscapingPaths(
        "plugins/demo/references/guide.md",
        "Read [the notes](../..notes.md).",
      ),
    ).toEqual([]);
  });

  test("reads module specifiers and paths built on the file's directory in code, never a string of data", () => {
    expect(
      escapes(BUILD, [
        'import { tempRepo } from "../../../scripts/temp-repo";',
        'import { page } from "../page";',
        "const template = `${import.meta.dir}/../../shared/template.html`;",
        "const own = `${import.meta.dirname}/../page.html`;",
        "const other = `${__dirname}/../../other/a.ts`;",
        "const unknown = `${base}/../../../x`;",
        "// It's in the comment's ../../../ path, which is no string.",
        'const tokens = join(import.meta.dir, "..", "..", "blueprint", "style");',
        "const wrapped = resolve(",
        "  import.meta.dir,",
        '  "../style",',
        ");",
        'const up = join(import.meta.dir, "..");',
        'const input = join(cwd, "../../x");',
        'const data = "../../../fixture.json";',
        'const lazy = await import("../../../lazy");',
        'const asset = new URL("../../../asset.png", import.meta.url);',
        'const api = new URL("../../api", "https://example.com/a/b/");',
        '// import { old } from "../../../old";',
        '/* import { older } from "../../../older"; */',
        'const spread = [...args, "1..2", "wait..."];',
      ]),
    ).toEqual([
      "1 reads ../../../scripts/temp-repo",
      "3 reads ${import.meta.dir}/../../shared/template.html",
      "5 reads ${__dirname}/../../other/a.ts",
      '8 reads join(import.meta.dir, "..", "..", "blueprint", "style")',
      "16 reads ../../../lazy",
      "17 reads ../../../asset.png",
    ]);
  });

  test("reads the imports the transpiler reads, never one inside a string or a comment", () => {
    expect(
      escapes(BUILD, [
        'const example = `import { x } from "../../../x";`;',
        'const url = "https://example.com/a"; // import "../../../trailing"',
        "const note = \"see // import '../../../in-string'\";",
        '/* import "../../../block" */',
        'export { y } from "../../../re-export";',
        'import { z } from "../../../z"; // import "../../../comment"',
        'const shared = join(import.meta.dir, "../../../shared");',
        "const text = 'join(import.meta.dir, \"../../../quoted\")';",
      ]),
    ).toEqual([
      "5 reads ../../../re-export",
      "6 reads ../../../z",
      '7 reads join(import.meta.dir, "../../../shared")',
    ]);
    expect(
      escapes(BUILD, ['import { z } from "../page"; // import "../../../x"']),
    ).toEqual([]);
    expect(
      escapes(BUILD, [
        "const = ;",
        'const up = join(import.meta.dir, "../../..");',
      ]),
    ).toEqual(['2 reads join(import.meta.dir, "../../..")']);
    expect(
      escapes(BUILD, [
        "#!/usr/bin/env bun",
        'import "../../../after-shebang";',
      ]),
    ).toEqual(["2 reads ../../../after-shebang"]);
    expect(
      escapes(BUILD, ["", 'import "..\\u002F..\\u002F..\\u002Fescaped";']),
    ).toEqual(["1 reads ../../../escaped"]);
  });

  test("reads @import and url() in a stylesheet, never a comment or a URL", () => {
    expect(
      escapes("plugins/demo/style/page.css", [
        '@import "../../../shared/tokens.css";',
        "@import url('../../../shared/reset.css');",
        "body { background: url(../../../shared/paper.png); }",
        "@font-face { src: url(\"../assets/inter.woff2\") format('woff2'); }",
        '@import "./local.css";',
        "/* url(../../../commented.png) */",
        "a { background: url(data:image/png;base64,AAAA) url(https://example.com/../x.png); }",
      ]),
    ).toEqual([
      "1 reads ../../../shared/tokens.css",
      "2 reads ../../../shared/reset.css",
      "3 reads ../../../shared/paper.png",
    ]);
  });

  test("reads the component paths of plugin.json, never its text", () => {
    const manifest = "plugins/demo/.claude-plugin/plugin.json";
    const text = JSON.stringify(
      {
        name: "demo",
        description: "Reads ../notes and ../../shared before it starts.",
        keywords: ["../tag"],
        skills: ["./skills/", "../other/skills"],
        commands: {
          status: { source: "../../shared/status.md", description: "../x" },
        },
        agents: "../agents/reviewer.md",
        experimental: { themes: ["../themes"], evals: "../evals" },
        metadata: { extra: "./../outside.json" },
      },
      null,
      2,
    );

    expect(
      findEscapingPaths(manifest, text).map(
        ({ line, message }) => `${line} ${message.split(", which")[0]}`,
      ),
    ).toEqual([
      "9 reads ../other/skills",
      "13 reads ../../shared/status.md",
      "17 reads ../agents/reviewer.md",
      "20 reads ../themes",
      "22 reads ../evals",
      "25 reads ./../outside.json",
    ]);
  });

  test("reads the paths in plugin.json from the plugin's root", () => {
    const manifest = "plugins/demo/.claude-plugin/plugin.json";

    expect(
      escapes(manifest, [
        '{ "skills": ["./skills/../skills",',
        '  "./../other/skills"] }',
      ]),
    ).toEqual(["2 reads ./../other/skills"]);
  });

  test("reads the plugin variables and paths built on the script's directory in a shell script, never a comment", () => {
    expect(
      escapes(HOOK, [
        "#!/bin/sh",
        '. "${CLAUDE_PLUGIN_ROOT}/../x"',
        '. "${CLAUDE_PLUGIN_ROOT}/hooks/store.sh"',
        'cat "$CLAUDE_PLUGIN_ROOT/../shared/notes.md"',
        'cat "$CLAUDE_PLUGIN_ROOT"/../../x',
        '. "${0%/*}/../../other/store.sh"',
        '. "${0%/*}/store.sh"',
        'bun "$(dirname "$0")/../../other/a.ts"',
        'exec bash "$(dirname "${BASH_SOURCE[0]}")/../fixture/setup.sh"',
        'top="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"',
        'cd "$(dirname -- "$BASH_SOURCE")"/../../.. || exit 1',
        '  # Reads ${CLAUDE_PLUGIN_ROOT}/../x and $(dirname "$0")/../../x.',
        "cat ../../outside.txt",
        'echo "$CLAUDE_PLUGIN_ROOT_DIR/../x"',
      ]),
    ).toEqual([
      "2 reads ${CLAUDE_PLUGIN_ROOT}/../x",
      "4 reads $CLAUDE_PLUGIN_ROOT/../shared/notes.md",
      "5 reads $CLAUDE_PLUGIN_ROOT/../../x",
      "6 reads ${0%/*}/../../other/store.sh",
      '8 reads $(dirname "$0")/../../other/a.ts',
      '10 reads $(dirname "${BASH_SOURCE[0]}")/../..',
      '11 reads $(dirname -- "$BASH_SOURCE")/../../..',
    ]);
  });

  test("reads a shell script with no extension by its shebang", () => {
    expect(
      escapes("plugins/demo/bin/tool", [
        "#!/usr/bin/env bash",
        'exec "${0%/*}/../../other/tool"',
      ]),
    ).toEqual(["2 reads ${0%/*}/../../other/tool"]);
    expect(
      escapes("plugins/demo/bin/notes", ['Run "${0%/*}/../../other/tool".']),
    ).toEqual([]);
  });

  test("skips files outside a plugin directory and a skill variable outside a skill", () => {
    expect(findEscapingPaths("scripts/a.ts", 'import "../../x";')).toEqual([]);
    expect(
      findEscapingPaths("plugins/README.md", "[Home](../README.md)"),
    ).toEqual([]);
    expect(
      findEscapingPaths(
        "plugins/demo/README.md",
        "`${CLAUDE_SKILL_DIR}/../../../x`",
      ),
    ).toEqual([]);
  });
});

describe("validatePluginPaths", () => {
  test("reads code, docs, manifests, pages, stylesheets and shell scripts in plugins, and skips symlinks, whose target install copies", async () => {
    const root = await tempRepo({
      "shared/tokens.css": ":root {}\n",
      "shared/notes.md": "See [the README](../README.md).\n",
      "plugins/demo/page.html": '<link href="../../shared/tokens.css">\n',
      "plugins/demo/data.json": '{ "path": "../../outside.json" }\n',
      "plugins/demo/.claude-plugin/plugin.json": '{ "skills": "../outside" }\n',
      "plugins/demo/style.css": "@import '../../shared/tokens.css';\n",
      "plugins/demo/hooks/run.sh": '. "${CLAUDE_PLUGIN_ROOT}/../x"\n',
      "plugins/demo/hooks/store.sh": '. "${CLAUDE_PLUGIN_ROOT}/hooks/x.sh"\n',
      "plugins/demo/bin/tool": '#!/bin/sh\n. "$(dirname "$0")/../../x"\n',
      "plugins/demo/bin/notes": "${CLAUDE_PLUGIN_ROOT}/../x\n",
    });

    try {
      await symlink(
        "../../shared/notes.md",
        join(root, "plugins/demo/notes.md"),
      );

      expect(
        await validatePluginPaths(root, [
          "plugins/demo/.claude-plugin/plugin.json",
          "plugins/demo/bin/notes",
          "plugins/demo/bin/tool",
          "plugins/demo/data.json",
          "plugins/demo/hooks/run.sh",
          "plugins/demo/hooks/store.sh",
          "plugins/demo/notes.md",
          "plugins/demo/page.html",
          "plugins/demo/style.css",
          "shared/notes.md",
        ]),
      ).toEqual([
        {
          file: "plugins/demo/.claude-plugin/plugin.json",
          line: 1,
          message: `reads ../outside, which resolves to plugins/outside, outside plugins/demo/. ${FIX}`,
        },
        {
          file: "plugins/demo/bin/tool",
          line: 2,
          message: `reads $(dirname "$0")/../../x, which resolves to plugins/x, outside plugins/demo/. ${FIX}`,
        },
        {
          file: "plugins/demo/hooks/run.sh",
          line: 1,
          message: `reads \${CLAUDE_PLUGIN_ROOT}/../x, which resolves to plugins/x, outside plugins/demo/. ${FIX}`,
        },
        {
          file: "plugins/demo/page.html",
          line: 1,
          message: `reads ../../shared/tokens.css, which resolves to shared/tokens.css, outside plugins/demo/. ${FIX}`,
        },

        {
          file: "plugins/demo/style.css",
          line: 1,
          message: `reads ../../shared/tokens.css, which resolves to shared/tokens.css, outside plugins/demo/. ${FIX}`,
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("leavesDirectory", () => {
  test("is true only for a path that starts at the parent", () => {
    expect(
      ["..", "../x", "..x", "x/..", "."].map((path) => leavesDirectory(path)),
    ).toEqual([true, true, false, false, false]);
  });
});

describe("validateLinkTargets", () => {
  test("names each plugin symlink whose target the repository does not commit", async () => {
    const root = await tempRepo({
      ".gitignore": "ignored\n",
      "shared/notes.md": "# Notes\n",
      "shared/tokens/base.css": ":root {}\n",
      "ignored/secret.md": "# Secret\n",
      "plugins/demo/README.md": "# Demo\n",
    });
    const outside = realpathSync(await mkdtemp(join(tmpdir(), "outside-")));
    const link = (target: string, path: string) =>
      symlink(target, join(root, "plugins/demo", path));

    try {
      await writeFile(join(outside, "x.md"), "# X\n");
      await mkdir(join(root, "plugins/demo/references"));
      await link("../../../shared/notes.md", "references/notes.md");
      await link("../../shared/tokens", "tokens");
      await link("../../shared/gone.md", "gone.md");
      await link("../../ignored/secret.md", "secret.md");
      await link(join(outside, "x.md"), "outside.md");

      expect(validateLinkTargets(root)).toEqual([
        {
          file: "plugins/demo/gone.md",
          message:
            "links to ../../shared/gone.md, which does not exist, so install has no file to copy in its place. Restore the target or remove the link.",
        },
        {
          file: "plugins/demo/outside.md",
          message: `links to ${join(outside, "x.md")}, which resolves to ${relative(realpathSync(root), join(outside, "x.md"))}, a file the repository does not commit, so a marketplace clone has none to copy in its place. Commit the target, or point the link at a committed file.`,
        },
        {
          file: "plugins/demo/secret.md",
          message:
            "links to ../../ignored/secret.md, which resolves to ignored/secret.md, a file the repository does not commit, so a marketplace clone has none to copy in its place. Commit the target, or point the link at a committed file.",
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});
