import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import type { Annotation } from "./workflow-command";
import {
  locatedCodeSpans,
  main,
  validateReservedNames,
  validateFrontmatter,
  validateLinks,
  validateBareSkillPaths,
  validatePlugins,
  validateSkillLinks,
  validateSkillPaths,
} from "./validate-plugins";
import { tempRepo } from "./temp-repo";

const SKILL = "/repo/plugins/demo/skills/audit/SKILL.md";

describe("validateLinks", () => {
  test("skips urls and anchors, and checks files without their anchor", () => {
    const text =
      "[a](https://example.com) [b](#top) [c](validate-plugins.ts#L1) [d](missing.md)";

    expect(validateLinks(join(import.meta.dir, "README.md"), text)).toEqual([
      {
        line: 1,
        message:
          "links to missing.md, which does not exist. Fix the path or remove the link.",
      },
    ]);
  });

  test("names the line of the link, past a copy of it in a code example", () => {
    const text = [
      "```md",
      "[a](gone.md)",
      "```",
      "",
      "See `[b](gone.md)` and [c](dir/gone.md), then [d](gone.md).",
      "",
      "[e][ref]",
      "",
      "[ref]: gone.md",
    ].join("\n");

    expect(
      validateLinks(join(import.meta.dir, "README.md"), text).map(
        ({ line, message }) => `${line} ${message.split(",")[0]}`,
      ),
    ).toEqual([
      "5 links to dir/gone.md",
      "5 links to gone.md",
      "9 links to gone.md",
    ]);
  });

  test("keeps a reference whose label is its destination", () => {
    expect(
      validateLinks(
        join(import.meta.dir, "README.md"),
        "See [missing.md].\n\n[missing.md]: missing.md\n",
      ),
    ).toEqual([
      {
        line: 3,
        message:
          "links to missing.md, which does not exist. Fix the path or remove the link.",
      },
    ]);
  });

  test("names the line of each occurrence of a repeated target", () => {
    const text = "[a](gone.md)\n\n[b](gone.md)\n";

    expect(
      validateLinks(join(import.meta.dir, "README.md"), text).map(
        ({ line }) => line,
      ),
    ).toEqual([1, 3]);
  });
});

describe("validateSkillPaths", () => {
  const ROOT = join(import.meta.dir, "..");
  const DIAGRAM = "plugins/blueprint/skills/diagram/SKILL.md";

  test("resolves the skill directory and the plugin root, in code spans and fenced blocks", () => {
    const text = [
      "Start from `${CLAUDE_SKILL_DIR}/examples/flow.diagram.html`.",
      "",
      "```bash",
      "bun ${CLAUDE_PLUGIN_ROOT}/renderer/render.ts figure.html",
      "bun install --cwd ${CLAUDE_PLUGIN_ROOT}",
      "```",
    ].join("\n");

    expect(validateSkillPaths(ROOT, DIAGRAM, text)).toEqual([]);
  });

  test("checks the part before a placeholder, and ignores the period that ends a sentence", () => {
    const text = [
      "Copy `${CLAUDE_SKILL_DIR}/examples/<name>.diagram.html` or `${CLAUDE_SKILL_DIR}/examples/*.png`.",
      "Run ${CLAUDE_PLUGIN_ROOT}/renderer/render.ts.",
    ].join("\n");

    expect(validateSkillPaths(ROOT, DIAGRAM, text)).toEqual([]);
  });

  test("checks a backticked reference path that replaces a link", () => {
    const AUDIT = "plugins/bonsai/skills/audit/SKILL.md";

    expect(
      validateSkillPaths(
        ROOT,
        AUDIT,
        "Read `${CLAUDE_PLUGIN_ROOT}/references/load-model.md`.",
      ),
    ).toEqual([]);
    expect(
      validateSkillPaths(
        ROOT,
        AUDIT,
        "Read `${CLAUDE_PLUGIN_ROOT}/references/gone.md`.",
      ),
    ).toEqual([
      {
        line: 1,
        message:
          "${CLAUDE_PLUGIN_ROOT}/references/gone.md resolves to plugins/bonsai/references/gone.md, which does not exist. Fix the path or restore the file.",
      },
    ]);
  });

  test("rejects a path that starts at two variables", () => {
    expect(
      validateSkillPaths(
        ROOT,
        "plugins/bonsai/skills/audit/SKILL.md",
        "Read `${CLAUDE_SKILL_DIR}/${CLAUDE_PLUGIN_ROOT}/references/rounds.md`.",
      ),
    ).toEqual([
      {
        line: 1,
        message:
          "${CLAUDE_SKILL_DIR}/${CLAUDE_PLUGIN_ROOT}/references/rounds.md starts at two variables, and Claude Code substitutes both. Keep one: write ${CLAUDE_PLUGIN_ROOT}/references/rounds.md.",
      },
    ]);
  });

  test("names the variable, the resolved path and the fix", () => {
    const text = [
      "Intro.",
      "",
      "```bash",
      "bun ${CLAUDE_PLUGIN_ROOT}/renderer/gone.ts",
      "```",
      "",
      "See `${CLAUDE_SKILL_DIR}/examples/gone-<name>.html`.",
    ].join("\n");

    expect(validateSkillPaths(ROOT, DIAGRAM, text)).toEqual([
      {
        line: 4,
        message:
          "${CLAUDE_PLUGIN_ROOT}/renderer/gone.ts resolves to plugins/blueprint/renderer/gone.ts, which does not exist. Fix the path or restore the file.",
      },
    ]);
    expect(
      validateSkillPaths(
        ROOT,
        DIAGRAM,
        "Run `bun \"${CLAUDE_PLUGIN_ROOT}\"/renderer/gone.ts` or `bun '${CLAUDE_PLUGIN_ROOT}'/renderer/render.ts`.",
      ),
    ).toEqual([
      {
        line: 1,
        message:
          "${CLAUDE_PLUGIN_ROOT}/renderer/gone.ts resolves to plugins/blueprint/renderer/gone.ts, which does not exist. Fix the path or restore the file.",
      },
    ]);
    expect(
      validateSkillPaths(ROOT, DIAGRAM, "`${CLAUDE_SKILL_DIR}/gone/<name>.md`"),
    ).toEqual([
      {
        line: 1,
        message:
          "${CLAUDE_SKILL_DIR}/gone resolves to plugins/blueprint/skills/diagram/gone, which does not exist. Fix the path or restore the file.",
      },
    ]);
  });
});

describe("validateSkillLinks", () => {
  const AUDIT = "plugins/bonsai/skills/audit/SKILL.md";

  test("names the backticked path that replaces a link to a bundled file", () => {
    const text = [
      "Read [../../references/load-model.md](../../references/load-model.md) (relative to this skill's directory).",
      "",
      "Start from [the example](examples/flow.md#top) and [the diagram skill](../diagram/SKILL.md).",
    ].join("\n");

    expect(validateSkillLinks(AUDIT, text)).toEqual([
      {
        line: 1,
        message:
          "links to ../../references/load-model.md. An agent reads the skill and never follows a link: write `${CLAUDE_PLUGIN_ROOT}/references/load-model.md` in backticks. Claude Code resolves the path when it loads the skill.",
      },
      {
        line: 3,
        message:
          "links to examples/flow.md#top. An agent reads the skill and never follows a link: write `${CLAUDE_SKILL_DIR}/examples/flow.md` in backticks. Claude Code resolves the path when it loads the skill.",
      },
      {
        line: 3,
        message:
          "links to ../diagram/SKILL.md. An agent reads the skill and never follows a link: write `${CLAUDE_PLUGIN_ROOT}/skills/diagram/SKILL.md` in backticks. Claude Code resolves the path when it loads the skill.",
      },
    ]);
  });

  test("names one repair on the definition of a reference link, however many uses it has", () => {
    const text = [
      "Read [the guide][docs] first, and [it][docs] again.",
      "",
      "Then [rounds][].",
      "",
      "[docs]: ../../references/guide.md",
      "[rounds]: <../../references/rounds.md> 'Rounds'",
    ].join("\n");

    expect(validateSkillLinks(AUDIT, text)).toEqual([
      {
        line: 5,
        message:
          "defines [docs] as a link to ../../references/guide.md. An agent reads the skill and never follows a link: replace every use of [docs] with `${CLAUDE_PLUGIN_ROOT}/references/guide.md` in backticks, and delete this definition. Claude Code resolves the path when it loads the skill.",
      },
      {
        line: 6,
        message:
          "defines [rounds] as a link to ../../references/rounds.md. An agent reads the skill and never follows a link: replace every use of [rounds] with `${CLAUDE_PLUGIN_ROOT}/references/rounds.md` in backticks, and delete this definition. Claude Code resolves the path when it loads the skill.",
      },
    ]);
  });

  test("keeps the variable a link already starts with", () => {
    expect(
      validateSkillLinks(
        AUDIT,
        "Read [rounds](${CLAUDE_PLUGIN_ROOT}/references/rounds.md#apply).",
      ),
    ).toEqual([
      {
        line: 1,
        message:
          "links to ${CLAUDE_PLUGIN_ROOT}/references/rounds.md#apply. An agent reads the skill and never follows a link: write `${CLAUDE_PLUGIN_ROOT}/references/rounds.md` in backticks. Claude Code resolves the path when it loads the skill.",
      },
    ]);
  });

  test("names the move into the plugin for a link above its root, in a list's definition too", () => {
    const text = [
      "Read [x](../../../shared/x.md) and [y](${CLAUDE_PLUGIN_ROOT}/../shared/y.md).",
      "",
      "- Then [z][z].",
      "",
      "    [z]: ../../../shared/z.md",
    ].join("\n");
    const outside =
      "outside plugins/bonsai/. Install copies the plugin alone: move the file into the plugin, or commit a symlink inside it that points at the file.";

    expect(validateSkillLinks(AUDIT, text)).toEqual([
      {
        line: 1,
        message: `links to ../../../shared/x.md. It resolves to plugins/shared/x.md, ${outside} An agent reads the skill and never follows a link: write its path from \`\${CLAUDE_PLUGIN_ROOT}\` in backticks. Claude Code resolves the path when it loads the skill.`,
      },
      {
        line: 1,
        message: `links to \${CLAUDE_PLUGIN_ROOT}/../shared/y.md. It resolves to plugins/shared/y.md, ${outside} An agent reads the skill and never follows a link: write its path from \`\${CLAUDE_PLUGIN_ROOT}\` in backticks. Claude Code resolves the path when it loads the skill.`,
      },
      {
        line: 5,
        message: `defines [z] as a link to ../../../shared/z.md. It resolves to plugins/shared/z.md, ${outside} An agent reads the skill and never follows a link: replace every use of [z] with its path from \`\${CLAUDE_PLUGIN_ROOT}\` in backticks, and delete this definition. Claude Code resolves the path when it loads the skill.`,
      },
    ]);
  });

  test("leaves urls, anchors and links in code alone", () => {
    const text = [
      "See [the docs](https://code.claude.com/docs/en/skills) and [Step 2](#step-2).",
      "",
      "```markdown",
      "Utilities live under [`app/`](app/CLAUDE.md).",
      "```",
      "",
      "Write `![Overview](./img/overview.png)` in the doc.",
    ].join("\n");

    expect(validateSkillLinks(AUDIT, text)).toEqual([]);
  });
});

describe("validateBareSkillPaths", () => {
  const ROOT = join(import.meta.dir, "..");
  const SPLIT = "plugins/bonsai/skills/split/SKILL.md";
  const DIAGRAM = "plugins/blueprint/skills/diagram/SKILL.md";

  test("names the variable a bundled path in a code span leaves out", () => {
    const text = [
      "Apply as `references/rounds.md` prescribes.",
      "",
      "Start from `examples/flow.diagram.html`.",
    ].join("\n");

    expect(validateBareSkillPaths(ROOT, SPLIT, text)).toEqual([
      {
        line: 1,
        message:
          "names references/rounds.md, a file bundled with the plugin, without its variable. An agent resolves it against the project it works in: write `${CLAUDE_PLUGIN_ROOT}/references/rounds.md`.",
      },
    ]);
    expect(validateBareSkillPaths(ROOT, DIAGRAM, text)).toEqual([
      {
        line: 3,
        message:
          "names examples/flow.diagram.html, a file bundled with the plugin, without its variable. An agent resolves it against the project it works in: write `${CLAUDE_SKILL_DIR}/examples/flow.diagram.html`.",
      },
    ]);
  });

  test("reads code the way Markdown does, in quotes, list items and triple-backtick spans", () => {
    const text = [
      "> ```",
      "> `references/rounds.md`",
      "> ```",
      "",
      "- Item:",
      "",
      "  ```",
      "  `references/rounds.md`",
      "  ```",
      "",
      "```references/probe.md``` and `references/rounds.md`.",
    ].join("\n");

    expect(locatedCodeSpans(text).map(({ content }) => content)).toEqual([
      "references/probe.md",
      "references/rounds.md",
    ]);
    expect(
      validateBareSkillPaths(ROOT, SPLIT, text).map(({ line }) => line),
    ).toEqual([11, 11]);
  });

  test("resolves dot paths from the skill's directory", () => {
    expect(
      validateBareSkillPaths(
        ROOT,
        SPLIT,
        "Read `../../references/rounds.md`, not `../README.md` or `../../../README.md`.",
      ),
    ).toEqual([
      {
        line: 1,
        message:
          "names ../../references/rounds.md, a file bundled with the plugin, without its variable. An agent resolves it against the project it works in: write `${CLAUDE_PLUGIN_ROOT}/references/rounds.md`.",
      },
    ]);
    expect(
      validateBareSkillPaths(
        ROOT,
        DIAGRAM,
        "Start from `./examples/flow.diagram.html`.",
      ),
    ).toEqual([
      {
        line: 1,
        message:
          "names ./examples/flow.diagram.html, a file bundled with the plugin, without its variable. An agent resolves it against the project it works in: write `${CLAUDE_SKILL_DIR}/examples/flow.diagram.html`.",
      },
    ]);
  });

  test("names a bare file only next to the SKILL.md", () => {
    expect(
      validateBareSkillPaths(
        ROOT,
        DIAGRAM,
        "Edit `README.md` and `SKILL.md`, then open `examples`.",
      ),
    ).toEqual([
      {
        line: 1,
        message:
          "names examples, a file bundled with the plugin, without its variable. An agent resolves it against the project it works in: write `${CLAUDE_SKILL_DIR}/examples`.",
      },
    ]);
  });

  test("leaves variable paths, project paths and fenced blocks alone", () => {
    const text = [
      "Read `${CLAUDE_PLUGIN_ROOT}/references/rounds.md` and `.claude/rules/`.",
      "Edit `app/Console/Commands/Acme/` and `references/gone.md`.",
      "",
      "```bash",
      "cat references/rounds.md `references/rounds.md`",
      "```",
    ].join("\n");

    expect(validateBareSkillPaths(ROOT, SPLIT, text)).toEqual([]);
  });
});

describe("validateFrontmatter", () => {
  const complete = [
    "---",
    "name: audit",
    "description: Prunes.",
    "user-invocable: true",
    "disable-model-invocation: false",
    "---",
    "",
  ].join("\n");

  test("accepts complete frontmatter", () => {
    expect(validateFrontmatter(SKILL, complete)).toEqual([]);
  });

  test("accepts every key Claude Code reads, and a quoted one-line description", () => {
    const text = complete.replace(
      "description: Prunes.",
      [
        'description: "Prunes: one cut per line."',
        'argument-hint: "[path]"',
        "allowed-tools: Bash(git *)",
        "model: inherit",
        "effort: high",
        "context: fork",
        "agent: Explore",
        "paths: [src/**]",
        "license: MIT",
      ].join("\n"),
    );

    expect(validateFrontmatter(SKILL, text)).toEqual([]);
  });

  test("names missing keys and the line to add", () => {
    expect(
      validateFrontmatter(
        SKILL,
        complete.replace("user-invocable: true\n", ""),
      ),
    ).toEqual([
      {
        line: 1,
        message:
          'frontmatter lacks user-invocable. Add the line "user-invocable: true".',
      },
    ]);
  });

  test("names the line to add for every required key", () => {
    expect(
      validateFrontmatter(SKILL, "---\nlicense: MIT\n---\n").map(
        ({ message }) => message,
      ),
    ).toEqual([
      'frontmatter lacks name. Add the line "name: audit".',
      'frontmatter lacks description. Add the line "description: <what the skill does and when to use it>".',
      'frontmatter lacks user-invocable. Add the line "user-invocable: true".',
      'frontmatter lacks disable-model-invocation. Add the line "disable-model-invocation: false".',
    ]);
  });

  test("requires the name to match the directory", () => {
    expect(
      validateFrontmatter(
        SKILL,
        complete.replace("name: audit", "name: prune"),
      ),
    ).toEqual([
      {
        line: 2,
        message:
          'name "prune" differs from the directory "audit". Write "name: audit" or rename the directory.',
      },
    ]);
  });

  test.each<[string, string]>([
    [">", "folded"],
    ["|", "literal"],
  ])(
    "flags a description written as the %p block scalar",
    (indicator, kind) => {
      expect(
        validateFrontmatter(
          SKILL,
          complete.replace(
            "description: Prunes.",
            `description: ${indicator}\n  Prunes.`,
          ),
        ),
      ).toEqual([
        {
          line: 3,
          message: `description is a ${kind} block scalar (${indicator}). Write it on one line after "description:", in double quotes when it holds ": ".`,
        },
      ]);
    },
  );

  test("reads an indented comment after the description as a comment", () => {
    expect(
      validateFrontmatter(
        SKILL,
        complete.replace(
          "description: Prunes.",
          "description: Prunes.\n  # Keep it under 200 characters.",
        ),
      ),
    ).toEqual([]);
  });

  test("flags a plain description that continues on the next line", () => {
    expect(
      validateFrontmatter(
        SKILL,
        complete.replace(
          "description: Prunes.",
          "description: Prunes\n  more.",
        ),
      ),
    ).toEqual([
      {
        line: 3,
        message:
          'description continues on line 4. Write it on one line after "description:".',
      },
    ]);
  });

  test.each(["description:", 'description: ""', "description: [a, b]"])(
    "flags %p, which is no text",
    (line) => {
      const [finding] = validateFrontmatter(
        SKILL,
        complete.replace("description: Prunes.", line),
      );

      expect(finding?.line).toBe(3);
      expect(finding?.message).toEndWith(
        'Write what the skill does and when to use it, on one line after "description:".',
      );
    },
  );

  test("requires booleans to be YAML booleans", () => {
    expect(
      validateFrontmatter(
        SKILL,
        complete
          .replace("user-invocable: true", 'user-invocable: "true"')
          .replace(
            "disable-model-invocation: false",
            "disable-model-invocation: no",
          ),
      ),
    ).toEqual([
      {
        line: 4,
        message:
          'user-invocable is "true". Write "user-invocable: true" or "user-invocable: false".',
      },
      {
        line: 5,
        message:
          'disable-model-invocation is "no". Write "disable-model-invocation: true" or "disable-model-invocation: false".',
      },
    ]);
  });

  test("requires argument-hint to be a string", () => {
    expect(
      validateFrontmatter(
        SKILL,
        complete.replace("false\n", "false\nargument-hint: [path]\n"),
      ),
    ).toEqual([
      {
        line: 6,
        message:
          'argument-hint is ["path"]. Write it as a quoted string, like argument-hint: "[issue-number]".',
      },
    ]);
  });

  test("names an unknown key and the keys Claude Code reads", () => {
    const [finding] = validateFrontmatter(
      SKILL,
      complete.replace("false\n", "false\nversion: 2\n"),
    );

    expect(finding?.line).toBe(6);
    expect(finding?.message).toStartWith(
      'frontmatter has the unknown key "version". Remove it, or use a key Claude Code reads: name, description,',
    );
  });

  test("reads frontmatter with CRLF line endings", () => {
    expect(
      validateFrontmatter(SKILL, complete.replaceAll("\n", "\r\n")),
    ).toEqual([]);
  });

  test("reports frontmatter that is not valid YAML", () => {
    const [error] = validateFrontmatter(
      SKILL,
      complete.replace("description: Prunes.", "description: [Prunes."),
    );

    expect(error?.message).toStartWith("frontmatter is not valid YAML (");
    expect(error?.message).toEndWith("Fix the syntax between the --- lines.");
  });

  test("reports frontmatter that is not a mapping", () => {
    expect(validateFrontmatter(SKILL, "---\n- name\n---\n")).toEqual([
      {
        line: 2,
        message:
          "frontmatter is not a YAML mapping. Write one key: value pair per line.",
      },
    ]);
  });

  test("requires frontmatter", () => {
    expect(validateFrontmatter(SKILL, "# Audit\n")).toEqual([
      {
        line: 1,
        message:
          "has no frontmatter. Open the file with a --- block that sets name, description, user-invocable and disable-model-invocation.",
      },
    ]);
  });
});

// A repository that passes every check, for a test to plant one problem in.
// A file set to null is left out.
const COMPLIANT_SKILL = [
  "---",
  "name: audit",
  "description: Prunes.",
  "user-invocable: true",
  "disable-model-invocation: false",
  "---",
  "",
  "Read `${CLAUDE_PLUGIN_ROOT}/README.md`.",
  "",
].join("\n");

/** A marketplace that lists each plugin by its name and description. */
const marketplaceOf = (...plugins: [string, string][]): string =>
  JSON.stringify(
    {
      name: "acme-books",
      plugins: plugins.map(([name, description]) => ({
        name,
        description,
        source: `./plugins/${name}`,
        homepage: `https://github.com/publicala/claude-plugins/tree/main/plugins/${name}`,
      })),
    },
    null,
    2,
  );

const COMPLIANT_MARKETPLACE = marketplaceOf(["demo", "Prunes."]);

const COMPLIANT: Record<string, string> = {
  "README.md": "See [the demo plugin](plugins/demo).\n",
  "plugins/demo/skills/audit/SKILL.md": COMPLIANT_SKILL,
  "plugins/demo/README.md": "# Demo\n",
  "plugins/demo/.claude-plugin/plugin.json": JSON.stringify(
    { name: "demo", description: "Prunes." },
    null,
    2,
  ),
  ".claude-plugin/marketplace.json": COMPLIANT_MARKETPLACE,
};

async function problemsIn(
  files: Record<string, string | null>,
): Promise<Annotation[]> {
  const root = await tempRepo(
    Object.fromEntries(
      Object.entries({ ...COMPLIANT, ...files }).filter(
        (entry): entry is [string, string] => entry[1] !== null,
      ),
    ),
  );

  try {
    return (await validatePlugins(root)).problems;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// The parser's own words change with Bun, so a test checks only that some are there.
function withParserTextHidden(problems: Annotation[]): Annotation[] {
  return problems.map((problem) => ({
    ...problem,
    message: problem.message.replace(
      /^is not valid JSON \(.+\)\./,
      "is not valid JSON (<parser text>).",
    ),
  }));
}

/** A plugin.json whose author has a name too. */
const authoredManifest = (name: string): string =>
  JSON.stringify(
    { author: { name: "Acme Books" }, name, description: "Prunes." },
    null,
    2,
  );

const INSTALL_RECORD_FIX =
  "a name Claude Code keeps for its own records at a plugin's root, so install leaves the file out. Move the file to another folder.";
const BUNDLE_CACHE_FIX =
  "the folder Claude Code unpacks the plugin's MCP bundles into, so it may overwrite the file or write through a link. Move the file to another folder.";

describe("validatePlugins", () => {
  test("passes on this repository", async () => {
    const result = await validatePlugins(join(import.meta.dir, ".."));

    expect(result.problems).toEqual([]);
    expect(result.checked.markdown).toBeGreaterThan(0);
    expect(result.checked.plugins).toBeGreaterThan(0);
  });

  test("passes on the compliant fixture", async () => {
    expect(await problemsIn({})).toEqual([]);
  });

  test("names each file a plugin keeps as or in a name Claude Code reserves at its root, under any case", async () => {
    const root = await tempRepo({
      "plugins/demo/.in_use/state.json": "{}\n",
      "plugins/demo/.Orphaned_At ": "\n",
      "plugins/demo/sub/.in_use/kept.json": "{}\n",
      "plugins/demo/.mcpb-cache/hooks.json": "{}\n",
      "plugins/demo/.MCPB-Cache./x.json": "{}\n",
      "plugins/demo/hooks/.mcpb-cache/y.json": "{}\n",
      "plugins/demo/.mcpb-caches/z.json": "{}\n",
      "plugins/demo/README.md": "# Demo\n",
    });

    try {
      await symlink(
        "../README.md",
        join(root, "plugins/demo/.mcpb-cache/readme.md"),
      );
      await mkdir(join(root, "plugins/other"));
      await symlink("../demo/hooks", join(root, "plugins/other/.mcpb-cache"));
      await symlink("missing", join(root, "plugins/demo/.claude-plugin-link"));

      expect(validateReservedNames(root)).toEqual([
        {
          file: "plugins/demo/.MCPB-Cache./x.json",
          message: `is in .MCPB-Cache., ${BUNDLE_CACHE_FIX}`,
        },
        {
          file: "plugins/demo/.Orphaned_At ",
          message: `is .Orphaned_At , ${INSTALL_RECORD_FIX}`,
        },
        {
          file: "plugins/demo/.claude-plugin-link",
          message: `is .claude-plugin-link, ${INSTALL_RECORD_FIX}`,
        },
        {
          file: "plugins/demo/.in_use/state.json",
          message: `is in .in_use, ${INSTALL_RECORD_FIX}`,
        },
        {
          file: "plugins/demo/.mcpb-cache/hooks.json",
          message: `is in .mcpb-cache, ${BUNDLE_CACHE_FIX}`,
        },
        {
          file: "plugins/demo/.mcpb-cache/readme.md",
          message: `is in .mcpb-cache, ${BUNDLE_CACHE_FIX}`,
        },
        {
          file: "plugins/other/.mcpb-cache",
          message: `is .mcpb-cache, ${BUNDLE_CACHE_FIX}`,
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("checks the links in every Markdown file git would commit, never ignored ones", async () => {
    expect(
      await problemsIn({
        ".gitignore": "node_modules\n",
        "README.md": "See [the guide](docs/gone.md).\n",
        "docs/intro.md": "# Intro\n\nRead [the setup](setup.md).\n",
        "plugins/demo/node_modules/dep/README.md": "[a](gone.md)\n",
      }),
    ).toEqual([
      {
        file: "README.md",
        line: 1,
        message:
          "links to docs/gone.md, which does not exist. Fix the path or remove the link.",
      },
      {
        file: "docs/intro.md",
        line: 3,
        message:
          "links to setup.md, which does not exist. Fix the path or remove the link.",
      },
    ]);
  });

  test("resolves the bundled paths a SKILL.md names", async () => {
    expect(
      await problemsIn({
        "plugins/demo/skills/audit/SKILL.md": `${COMPLIANT_SKILL}\n\`\`\`bash\nbun \${CLAUDE_PLUGIN_ROOT}/scripts/prune.ts\n\`\`\`\n`,
      }),
    ).toEqual([
      {
        file: "plugins/demo/skills/audit/SKILL.md",
        line: 11,
        message:
          "${CLAUDE_PLUGIN_ROOT}/scripts/prune.ts resolves to plugins/demo/scripts/prune.ts, which does not exist. Fix the path or restore the file.",
      },
    ]);
  });

  test("flags a missing ${CLAUDE_PLUGIN_ROOT} or ${CLAUDE_SKILL_DIR} path in a SKILL.md", async () => {
    expect(
      await problemsIn({
        "plugins/demo/skills/audit/SKILL.md": `${COMPLIANT_SKILL}\nRead \`\${CLAUDE_PLUGIN_ROOT}/references/missing.md\` and \`\${CLAUDE_SKILL_DIR}/missing.md\`.\n`,
      }),
    ).toEqual([
      {
        file: "plugins/demo/skills/audit/SKILL.md",
        line: 10,
        message:
          "${CLAUDE_PLUGIN_ROOT}/references/missing.md resolves to plugins/demo/references/missing.md, which does not exist. Fix the path or restore the file.",
      },
      {
        file: "plugins/demo/skills/audit/SKILL.md",
        line: 10,
        message:
          "${CLAUDE_SKILL_DIR}/missing.md resolves to plugins/demo/skills/audit/missing.md, which does not exist. Fix the path or restore the file.",
      },
    ]);
  });

  test("flags a SKILL.md link to another skill, whether or not it exists", async () => {
    expect(
      await problemsIn({
        "plugins/demo/skills/audit/SKILL.md": `${COMPLIANT_SKILL}\nThen follow [zzz](../zzz/SKILL.md).\n`,
      }),
    ).toEqual([
      {
        file: "plugins/demo/skills/audit/SKILL.md",
        line: 10,
        message:
          "links to ../zzz/SKILL.md. An agent reads the skill and never follows a link: write `${CLAUDE_PLUGIN_ROOT}/skills/zzz/SKILL.md` in backticks. Claude Code resolves the path when it loads the skill.",
      },
    ]);
  });

  test("flags a SKILL.md link above the plugin root, with a repair that moves the file in", async () => {
    expect(
      await problemsIn({
        ".claude-plugin/marketplace.json": marketplaceOf(
          ["demo", "Prunes."],
          ["shared", "Shares."],
        ),
        "plugins/shared/.claude-plugin/plugin.json": JSON.stringify(
          { name: "shared", description: "Shares." },
          null,
          2,
        ),
        "plugins/shared/x.md": "# X\n",
        "plugins/demo/skills/audit/SKILL.md": `${COMPLIANT_SKILL}\nRead [x](../../../shared/x.md).\n`,
      }),
    ).toEqual([
      {
        file: "plugins/demo/skills/audit/SKILL.md",
        line: 10,
        message:
          "links to ../../../shared/x.md. It resolves to plugins/shared/x.md, outside plugins/demo/. Install copies the plugin alone: move the file into the plugin, or commit a symlink inside it that points at the file. An agent reads the skill and never follows a link: write its path from `${CLAUDE_PLUGIN_ROOT}` in backticks. Claude Code resolves the path when it loads the skill.",
      },
      {
        file: "plugins/demo/skills/audit/SKILL.md",
        line: 10,
        message:
          "reads ../../../shared/x.md, which resolves to plugins/shared/x.md, outside plugins/demo/. Install copies the plugin alone, so the path breaks for users. Move the file into the plugin, or commit a symlink inside the plugin that points at it.",
      },
    ]);
  });

  test("flags a link to a bundled file in a SKILL.md, and only there", async () => {
    expect(
      await problemsIn({
        "plugins/demo/references/rounds.md":
          "# Rounds\n\nSee [a](rounds.md).\n",
        "plugins/demo/skills/audit/SKILL.md": `${COMPLIANT_SKILL}\nRead [rounds.md](../../references/rounds.md).\n`,
      }),
    ).toEqual([
      {
        file: "plugins/demo/skills/audit/SKILL.md",
        line: 10,
        message:
          "links to ../../references/rounds.md. An agent reads the skill and never follows a link: write `${CLAUDE_PLUGIN_ROOT}/references/rounds.md` in backticks. Claude Code resolves the path when it loads the skill.",
      },
    ]);
  });

  test("flags a bare name of a file next to the SKILL.md", async () => {
    expect(
      await problemsIn({
        "plugins/demo/skills/audit/template.md": "# Template\n",
        "plugins/demo/skills/audit/SKILL.md": `${COMPLIANT_SKILL}\nCopy \`template.md\`.\n`,
      }),
    ).toEqual([
      {
        file: "plugins/demo/skills/audit/SKILL.md",
        line: 10,
        message:
          "names template.md, a file bundled with the plugin, without its variable. An agent resolves it against the project it works in: write `${CLAUDE_SKILL_DIR}/template.md`.",
      },
    ]);
  });

  test("flags a SKILL.md description written as a block scalar", async () => {
    expect(
      await problemsIn({
        "plugins/demo/skills/audit/SKILL.md": COMPLIANT_SKILL.replace(
          "description: Prunes.",
          "description: >\n  Prunes.",
        ),
      }),
    ).toEqual([
      {
        file: "plugins/demo/skills/audit/SKILL.md",
        line: 3,
        message:
          'description is a folded block scalar (>). Write it on one line after "description:", in double quotes when it holds ": ".',
      },
    ]);
  });

  test("names the line of the top-level name, past an author's name", async () => {
    expect(
      await problemsIn({
        "plugins/demo/.claude-plugin/plugin.json": authoredManifest("demo"),
      }),
    ).toEqual([]);
    expect(
      await problemsIn({
        "plugins/demo/.claude-plugin/plugin.json": authoredManifest("prune"),
      }),
    ).toEqual([
      {
        file: "plugins/demo/.claude-plugin/plugin.json",
        line: 5,
        message:
          '"name" is "prune", and the plugin\'s directory is "demo". Write "name": "demo".',
      },
      {
        file: ".claude-plugin/marketplace.json",
        line: 5,
        message:
          '"name" of plugins/demo is "demo", and plugins/demo/.claude-plugin/plugin.json says "prune". Copy the plugin.json value here.',
      },
    ]);
  });

  test("flags a plugin.json that carries a version", async () => {
    expect(
      await problemsIn({
        "plugins/demo/.claude-plugin/plugin.json": JSON.stringify(
          { name: "demo", version: "1.2.0", description: "Prunes." },
          null,
          2,
        ),
      }),
    ).toEqual([
      {
        file: "plugins/demo/.claude-plugin/plugin.json",
        line: 3,
        message:
          'carries "version", and CLAUDE.md says: "plugin.json carries no version, so every merge reaches users." Remove the "version" key.',
      },
    ]);
  });

  test("flags a plugin without a plugin.json, or with one that does not parse", async () => {
    expect(
      withParserTextHidden(
        await problemsIn({
          "plugins/demo/.claude-plugin/plugin.json": "{ name: demo }",
          "plugins/extra/README.md": "# Extra\n",
        }),
      ),
    ).toEqual([
      {
        file: "plugins/demo/.claude-plugin/plugin.json",
        line: 1,
        message: "is not valid JSON (<parser text>). Fix the syntax.",
      },
      {
        file: "plugins/extra/.claude-plugin/plugin.json",
        message:
          'is missing, so Claude Code cannot install plugins/extra. Add it with "name": "extra" and a "description".',
      },
      {
        file: ".claude-plugin/marketplace.json",
        line: 3,
        message:
          'does not list plugins/extra, so it cannot be installed. Add an entry with its name, description, "source": "./plugins/extra" and "homepage": "https://github.com/publicala/claude-plugins/tree/main/plugins/extra".',
      },
    ]);
  });

  test("flags a marketplace entry whose description drifted from plugin.json", async () => {
    expect(
      await problemsIn({
        ".claude-plugin/marketplace.json": COMPLIANT_MARKETPLACE.replace(
          '"Prunes."',
          '"Prunes old rules."',
        ),
      }),
    ).toEqual([
      {
        file: ".claude-plugin/marketplace.json",
        line: 6,
        message:
          '"description" of plugins/demo is "Prunes old rules.", and plugins/demo/.claude-plugin/plugin.json says "Prunes.". Copy the plugin.json value here.',
      },
    ]);
  });

  test("flags a plugin package the root postinstall does not install", async () => {
    expect(
      await problemsIn({
        "package.json": JSON.stringify(
          { name: "acme-books", scripts: { postinstall: "echo ready" } },
          null,
          2,
        ),
        "plugins/demo/package.json": JSON.stringify({ name: "demo" }),
      }),
    ).toEqual([
      {
        file: "package.json",
        line: 4,
        message:
          'postinstall does not install plugins/demo/package.json. Add "bun install --cwd plugins/demo --frozen-lockfile" to it, joined with &&.',
      },
    ]);
  });

  test("flags a plugin file that reads above the plugin's root", async () => {
    expect(
      await problemsIn({
        "plugins/demo/renderer/build.ts":
          'import { tempRepo } from "../../../scripts/temp-repo";\n',
      }),
    ).toEqual([
      {
        file: "plugins/demo/renderer/build.ts",
        line: 1,
        message:
          "reads ../../../scripts/temp-repo, which resolves to scripts/temp-repo, outside plugins/demo/. Install copies the plugin alone, so the path breaks for users. Move the file into the plugin, or commit a symlink inside the plugin that points at it.",
      },
    ]);
  });

  test("flags a plugin symlink whose target is missing", async () => {
    const root = await tempRepo(COMPLIANT);

    try {
      await symlink(
        "../../shared/gone.md",
        join(root, "plugins/demo/notes.md"),
      );

      expect((await validatePlugins(root)).problems).toEqual([
        {
          file: "plugins/demo/notes.md",
          message:
            "links to ../../shared/gone.md, which does not exist, so install has no file to copy in its place. Restore the target or remove the link.",
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("flags a plugin.json that is not an object", async () => {
    expect(
      await problemsIn({ "plugins/demo/.claude-plugin/plugin.json": "[]" }),
    ).toEqual([
      {
        file: "plugins/demo/.claude-plugin/plugin.json",
        line: 1,
        message: "is not a JSON object. Write its keys inside { }.",
      },
    ]);
  });

  test("names the file whose frontmatter is not valid YAML", async () => {
    const problems = await problemsIn({
      "plugins/demo/skills/audit/SKILL.md": "---\nname: [audit\n---\n",
    });

    expect(problems).toHaveLength(1);
    expect(problems[0]?.file).toBe("plugins/demo/skills/audit/SKILL.md");
    expect(problems[0]?.message).toStartWith("frontmatter is not valid YAML (");
  });
});

describe("main", () => {
  test("prints the count and exits 0 on this repository", async () => {
    const log = spyOn(console, "log").mockImplementation(() => undefined);

    try {
      expect(await main()).toBe(0);
      expect(log.mock.calls[0]?.[0]).toMatch(
        /^checked \d+ Markdown files and \d+ plugins$/,
      );
    } finally {
      log.mockRestore();
    }
  });

  test("prints each problem as a GitHub annotation and exits 1", async () => {
    const root = await tempRepo({ "README.md": "One.\n\n[a](gone.md)\n" });
    const error = spyOn(console, "error").mockImplementation(() => undefined);

    try {
      expect(await main(root)).toBe(1);
      expect(error.mock.calls).toEqual([
        [
          "::error file=README.md,line=3::links to gone.md, which does not exist. Fix the path or remove the link.",
        ],
      ]);
    } finally {
      error.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});
