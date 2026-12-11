#!/usr/bin/env bun

// Fails when a relative Markdown link points at a missing file, when a
// SKILL.md links to a bundled file, names one without its variable or
// one that does not exist, or breaks a frontmatter rule, when a plugin's
// manifests disagree with the tree, when a plugin file reads a path
// above the plugin's root, or when a plugin symlink stops working once
// install copies the plugin from a marketplace clone.
import { existsSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";

import {
  errorAnnotation,
  type Finding,
  lineAt,
  type Annotation,
} from "./workflow-command";
import {
  isBundleCache,
  isInstallRecord,
  pluginNames,
  validateMarketplace,
  validatePluginManifests,
  validatePostinstall,
} from "./plugin-manifests";
import { locatedLinkTargets } from "./markdown-links";
import { validateLinkTargets } from "./marketplace-clone";
import { leavesDirectory, validatePluginPaths } from "./plugin-paths";
import { repoFiles, repoPaths } from "./repo-files";
import { unquoteSkillVariables } from "./skill-variables";

const ROOT = join(import.meta.dir, "..");

// Every key a SKILL.md can set, per https://code.claude.com/docs/en/skills.
const FRONTMATTER_KEYS = [
  "name",
  "description",
  "when_to_use",
  "argument-hint",
  "arguments",
  "disable-model-invocation",
  "user-invocable",
  "allowed-tools",
  "disallowed-tools",
  "model",
  "effort",
  "context",
  "agent",
  "background",
  "hooks",
  "paths",
  "shell",
  "metadata",
  "license",
  "compatibility",
];

// The example line each required key's message offers.
const REQUIRED_FRONTMATTER = {
  name: (directory: string) => `name: ${directory}`,
  description: () => "description: <what the skill does and when to use it>",
  "user-invocable": () => "user-invocable: true",
  "disable-model-invocation": () => "disable-model-invocation: false",
};

const BOOLEAN_KEYS = ["user-invocable", "disable-model-invocation"];

export function validateLinks(file: string, text: string): Finding[] {
  return locatedLinkTargets(text).flatMap(({ target, index }) => {
    if (
      /^[a-z][a-z0-9+.-]*:/i.test(target) ||
      target.startsWith("#") ||
      existsSync(resolve(dirname(file), target.split("#")[0] ?? ""))
    ) {
      return [];
    }

    return [
      {
        line: index === undefined ? undefined : lineAt(text, index),
        message: `links to ${target}, which does not exist. Fix the path or remove the link.`,
      },
    ];
  });
}

// A path Claude Code expands when it loads a skill. A placeholder such as
// `<name>` or `*` ends the part that can be checked.
const SKILL_PATH =
  /\$\{(CLAUDE_SKILL_DIR|CLAUDE_PLUGIN_ROOT)\}((?:\/[\w.@~+-]*)*)([<*{[$]?)/g;

// A path that starts at one of those variables.
const SKILL_VARIABLE = /^\$\{(?:CLAUDE_SKILL_DIR|CLAUDE_PLUGIN_ROOT)\}/;

/**
 * Resolves each `${CLAUDE_SKILL_DIR}` and `${CLAUDE_PLUGIN_ROOT}` path in
 * a SKILL.md, code spans and fenced blocks included, as Claude Code does
 * when it loads the skill. The SKILL.md path is relative to the root.
 */
export function validateSkillPaths(
  root: string,
  path: string,
  text: string,
): Finding[] {
  const skillDirectory = dirname(path);
  const pluginRoot = dirname(dirname(skillDirectory));

  const unquoted = unquoteSkillVariables(text);

  return [...unquoted.matchAll(SKILL_PATH)].flatMap(
    ({ 0: match, 1: variable, 2: suffix = "", 3: placeholder, index }) => {
      const next = index + match.length - 1;
      const inner =
        placeholder === "$"
          ? /^\$\{(?:CLAUDE_SKILL_DIR|CLAUDE_PLUGIN_ROOT)\}[\w.@~+/-]*/.exec(
              unquoted.slice(next),
            )?.[0]
          : undefined;

      if (inner !== undefined) {
        return [
          {
            line: lineAt(unquoted, index),
            message: `${unquoted.slice(index, next)}${inner} starts at two variables, and Claude Code substitutes both. Keep one: write ${inner}.`,
          },
        ];
      }

      const checked = placeholder
        ? suffix.slice(0, suffix.lastIndexOf("/"))
        : suffix.replace(/\.+$/, "");
      const resolved = join(
        variable === "CLAUDE_SKILL_DIR" ? skillDirectory : pluginRoot,
        checked,
      );

      if (existsSync(join(root, resolved))) {
        return [];
      }

      return [
        {
          line: lineAt(unquoted, index),
          message: `\${${variable}}${checked} resolves to ${resolved}, which does not exist. Fix the path or restore the file.`,
        },
      ];
    },
  );
}

/**
 * Flags a relative link in a SKILL.md. An agent reads the skill and never
 * follows a link, and Claude Code substitutes `${CLAUDE_SKILL_DIR}` and
 * `${CLAUDE_PLUGIN_ROOT}` when it loads the skill, so a bundled file is
 * named by that path in backticks. The SKILL.md path is relative to the
 * root.
 */
export function validateSkillLinks(path: string, text: string): Finding[] {
  const skillDirectory = posix.dirname(path);
  const pluginRoot = posix.dirname(posix.dirname(skillDirectory));

  const reported = new Set<number | string>();

  return locatedLinkTargets(text).flatMap(({ target, index }) => {
    if (
      /^[a-z][a-z0-9+.-]*:/i.test(target) ||
      target.startsWith("#") ||
      target.startsWith("/") ||
      reported.has(index ?? target)
    ) {
      return [];
    }

    // Every use of a reference link reads its one definition, so the uses
    // share an index and the definition gets one finding.
    reported.add(index ?? target);

    const destination = target.split("#")[0] ?? "";
    const resolved = posix.join(
      destination.startsWith("${CLAUDE_PLUGIN_ROOT}")
        ? pluginRoot
        : skillDirectory,
      destination.replace(SKILL_VARIABLE, ""),
    );
    const fromPlugin = posix.relative(pluginRoot, resolved);
    const fromSkill = posix.relative(skillDirectory, resolved);
    const written = SKILL_VARIABLE.test(destination)
      ? destination
      : leavesDirectory(fromSkill)
        ? `\${CLAUDE_PLUGIN_ROOT}/${fromPlugin}`
        : `\${CLAUDE_SKILL_DIR}/${fromSkill}`;

    // A file above the plugin root has no path in an install until it
    // moves into the plugin.
    const isAbovePlugin = leavesDirectory(fromPlugin);
    const named = isAbovePlugin
      ? "its path from `${CLAUDE_PLUGIN_ROOT}`"
      : `\`${written}\``;
    const move = isAbovePlugin
      ? ` It resolves to ${resolved}, outside ${pluginRoot}/. Install copies the plugin alone: move the file into the plugin, or commit a symlink inside it that points at the file.`
      : "";

    const label =
      index === undefined
        ? undefined
        : /^[ \t>]*\[([^\]]+)\]:\s*<?$/.exec(
            text.slice(text.lastIndexOf("\n", index - 1) + 1, index),
          )?.[1];
    const repair =
      label === undefined
        ? `write ${named} in backticks`
        : `replace every use of [${label}] with ${named} in backticks, and delete this definition`;

    return [
      {
        line: index === undefined ? undefined : lineAt(text, index),
        message: `${label === undefined ? "links" : `defines [${label}] as a link`} to ${target}.${move} An agent reads the skill and never follows a link: ${repair}. Claude Code resolves the path when it loads the skill.`,
      },
    ];
  });
}

// A run of backticks, the text it opens and a closing run of the same
// length: a code span, or a copy of one inside a fenced block.
const CODE_SPAN_CANDIDATE = /(?<!`)(`+)(?!`)([^`\n]+?)(?<!`)\1(?!`)/g;

/**
 * Each inline code span with the index where its text starts. A parser
 * decides what is a span, so a fence inside a quote or a list item, or a
 * triple-backtick span at the start of a line, reads as Markdown does.
 * The parser reports no positions, so every candidate gets a numbered tag
 * and the tags that come back name the real spans.
 */
export function locatedCodeSpans(
  text: string,
): { content: string; index: number }[] {
  const candidates = [...text.matchAll(CODE_SPAN_CANDIDATE)].map(
    ({ 1: fence = "", 2: content = "", index }) => ({
      content,
      index: index + fence.length,
    }),
  );
  const tagged = candidates.reduceRight(
    (source, { content, index }, tag) =>
      `${source.slice(0, index + content.length)}\uE000${tag}\uE001${source.slice(index + content.length)}`,
    text,
  );
  const spans = new Set<number>();

  Bun.markdown.render(tagged, {
    codespan: (children) => {
      const tag = /\uE000(\d+)\uE001$/.exec(children)?.[1];

      if (tag !== undefined) {
        spans.add(Number(tag));
      }

      return children;
    },
  });

  return candidates.filter((_, tag) => spans.has(tag));
}

// One relative path: dot segments first, then names.
const RELATIVE_PATH = /^(?:\.{1,2}\/)*[\w@+-][\w.@+-]*(?:\/[\w.@+-]+)*\/?$/;

/**
 * The variable path for a file bundled with the plugin, written as a
 * skill would name it: `../` and `./` from the skill's directory, a bare
 * path from the skill's directory or the plugin root. A bare name names
 * only a file or directory next to the SKILL.md, since a skill that
 * writes `README.md` means the project's.
 */
function bundledPath(
  root: string,
  path: string,
  written: string,
): string | undefined {
  const skillDirectory = posix.dirname(path);
  const pluginRoot = posix.dirname(posix.dirname(skillDirectory));
  const bases = written.startsWith(".")
    ? [skillDirectory]
    : written.includes("/")
      ? [skillDirectory, pluginRoot]
      : [skillDirectory];

  const resolved = bases
    .map((base) => posix.join(base, written))
    .find(
      (candidate) =>
        candidate !== path &&
        !leavesDirectory(posix.relative(pluginRoot, candidate)) &&
        existsSync(join(root, candidate)),
    );

  if (resolved === undefined) {
    return undefined;
  }

  const fromSkill = posix.relative(skillDirectory, resolved);

  return leavesDirectory(fromSkill)
    ? `\${CLAUDE_PLUGIN_ROOT}/${posix.relative(pluginRoot, resolved)}`
    : `\${CLAUDE_SKILL_DIR}/${fromSkill}`;
}

/**
 * Flags a code span in a SKILL.md that names a bundled file without its
 * variable. An agent resolves `references/rounds.md` against the project
 * it works in, so the span names `${CLAUDE_PLUGIN_ROOT}/references/rounds.md`.
 * The SKILL.md path is relative to the root.
 */
export function validateBareSkillPaths(
  root: string,
  path: string,
  text: string,
): Finding[] {
  return locatedCodeSpans(text).flatMap(({ content, index }) => {
    const written = content.trim();
    const variablePath = RELATIVE_PATH.test(written)
      ? bundledPath(root, path, written)
      : undefined;

    if (variablePath === undefined) {
      return [];
    }

    return [
      {
        line: lineAt(text, index),
        message: `names ${written}, a file bundled with the plugin, without its variable. An agent resolves it against the project it works in: write \`${variablePath}\`.`,
      },
    ];
  });
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateFrontmatter(file: string, text: string): Finding[] {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];

  if (frontmatter === undefined) {
    return [
      {
        line: 1,
        message:
          "has no frontmatter. Open the file with a --- block that sets name, description, user-invocable and disable-model-invocation.",
      },
    ];
  }

  let fields: unknown;

  try {
    fields = Bun.YAML.parse(frontmatter);
  } catch (error) {
    return [
      {
        line: 1,
        message: `frontmatter is not valid YAML (${error instanceof Error ? error.message : String(error)}). Fix the syntax between the --- lines.`,
      },
    ];
  }

  if (!isMapping(fields)) {
    return [
      {
        line: 2,
        message:
          "frontmatter is not a YAML mapping. Write one key: value pair per line.",
      },
    ];
  }

  // The frontmatter starts on line 2, after the opening ---.
  const lines = frontmatter.split(/\r?\n/);
  const lineOf = (key: string): number | undefined => {
    const index = lines.findIndex((line) => line.startsWith(`${key}:`));

    return index === -1 ? undefined : index + 2;
  };

  const directory = basename(dirname(file));
  const findings: Finding[] = Object.entries(REQUIRED_FRONTMATTER)
    .filter(([key]) => !(key in fields))
    .map(([key, example]) => ({
      line: 1,
      message: `frontmatter lacks ${key}. Add the line "${example(directory)}".`,
    }));

  findings.push(
    ...Object.keys(fields)
      .filter((key) => !FRONTMATTER_KEYS.includes(key))
      .map((key) => ({
        line: lineOf(key),
        message: `frontmatter has the unknown key "${key}". Remove it, or use a key Claude Code reads: ${FRONTMATTER_KEYS.join(", ")}.`,
      })),
  );

  if ("name" in fields && fields.name !== directory) {
    findings.push({
      line: lineOf("name"),
      message: `name ${JSON.stringify(fields.name)} differs from the directory "${directory}". Write "name: ${directory}" or rename the directory.`,
    });
  }

  if ("description" in fields) {
    findings.push(...validateDescription(fields.description, lines));
  }

  findings.push(
    ...BOOLEAN_KEYS.filter(
      (key) => key in fields && typeof fields[key] !== "boolean",
    ).map((key) => ({
      line: lineOf(key),
      message: `${key} is ${JSON.stringify(fields[key])}. Write "${key}: true" or "${key}: false".`,
    })),
  );

  if (
    "argument-hint" in fields &&
    typeof fields["argument-hint"] !== "string"
  ) {
    findings.push({
      line: lineOf("argument-hint"),
      message: `argument-hint is ${JSON.stringify(fields["argument-hint"])}. Write it as a quoted string, like argument-hint: "[issue-number]".`,
    });
  }

  return findings;
}

/**
 * Claude Code reads the description to decide when to load the skill. It
 * stays one plain line, so it reads the same in the file and in a diff.
 */
function validateDescription(value: unknown, lines: string[]): Finding[] {
  const index = lines.findIndex((line) => line.startsWith("description:"));
  const line = index + 2;
  const blockScalar = /^description:\s*([>|])/.exec(lines[index] ?? "")?.[1];

  if (blockScalar !== undefined) {
    return [
      {
        line,
        message: `description is a ${blockScalar === ">" ? "folded" : "literal"} block scalar (${blockScalar}). Write it on one line after "description:", in double quotes when it holds ": ".`,
      },
    ];
  }

  if (typeof value !== "string" || value.trim() === "") {
    return [
      {
        line,
        message: `description is ${JSON.stringify(value)}. Write what the skill does and when to use it, on one line after "description:".`,
      },
    ];
  }

  // An indented line that opens with # is a YAML comment.
  if (/^\s+[^\s#]/.test(lines[index + 1] ?? "")) {
    return [
      {
        line,
        message: `description continues on line ${line + 1}. Write it on one line after "description:".`,
      },
    ];
  }

  return [];
}

/**
 * Names each file a plugin commits as or in a name Claude Code reserves
 * at the plugin's root: its bundle cache, which Claude Code may overwrite
 * or write through, and its install records, which install leaves out. A
 * link counts whether its target exists or not.
 */
export function validateReservedNames(root: string): Annotation[] {
  return repoPaths(root, "plugins").flatMap((file) => {
    const [, name = "", inside] =
      /^plugins\/[^/]+\/([^/]+)(\/.)?/.exec(file) ?? [];
    const place = `${inside === undefined ? "is" : "is in"} ${name}`;

    if (isBundleCache(name)) {
      return [
        {
          file,
          message: `${place}, the folder Claude Code unpacks the plugin's MCP bundles into, so it may overwrite the file or write through a link. Move the file to another folder.`,
        },
      ];
    }

    return isInstallRecord(name)
      ? [
          {
            file,
            message: `${place}, a name Claude Code keeps for its own records at a plugin's root, so install leaves the file out. Move the file to another folder.`,
          },
        ]
      : [];
  });
}

export async function validatePlugins(root: string): Promise<{
  checked: { markdown: number; plugins: number };
  problems: Annotation[];
}> {
  const files = repoFiles(root);
  const markdown = files.filter((path) => path.endsWith(".md"));
  const plugins = pluginNames(files);

  const markdownProblems = await Promise.all(
    markdown.map(async (path) => {
      const file = join(root, path);
      const text = await Bun.file(file).text();
      // A SKILL.md takes no relative link, so its own check names each one.
      const findings = /\/skills\/[^/]+\/SKILL\.md$/.test(file)
        ? [
            ...validateSkillPaths(root, path, text),
            ...validateSkillLinks(path, text),
            ...validateBareSkillPaths(root, path, text),
            ...validateFrontmatter(file, text),
          ]
        : validateLinks(file, text);

      return findings.map((finding) =>
        Object.assign(finding, { file: relative(root, file) }),
      );
    }),
  );

  return {
    checked: { markdown: markdown.length, plugins: plugins.length },
    problems: [
      ...markdownProblems.flat(),
      ...validatePluginManifests(root, plugins),
      ...validateMarketplace(root, plugins),
      ...validatePostinstall(root, files),
      ...validateReservedNames(root),
      ...(await validatePluginPaths(root, files)),
      ...(await validateLinkTargets(root)),
    ],
  };
}

export async function main(root = ROOT): Promise<number> {
  const { checked, problems } = await validatePlugins(root);

  for (const problem of problems) {
    console.error(errorAnnotation(problem));
  }

  if (problems.length > 0) {
    return 1;
  }

  console.log(
    `checked ${checked.markdown} Markdown files and ${checked.plugins} plugin${checked.plugins === 1 ? "" : "s"}`,
  );

  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
