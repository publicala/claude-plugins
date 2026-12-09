#!/usr/bin/env bun

// Formats the shell scripts with shfmt, which @wasm-fmt/shfmt compiles to
// WebAssembly, so `bun install` brings it at the version bun.lock pins.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { format, type FormatOptions } from "@wasm-fmt/shfmt";

import { shellScripts } from "./shell-scripts";
import { errorAnnotation, type Finding } from "./workflow-command";

const ROOT = join(import.meta.dir, "..");

// shfmt -i 2 -ci, the scripts' own style: two spaces per level, and case
// patterns indented under their case.
const SHFMT_OPTIONS: FormatOptions = { indent: 2, switchCaseIndent: true };

// The part of a shfmt parse error after its path:
// <path>:<line>:<column>: <message>.
const PARSE_ERROR = /^(\d+):(\d+): ([\s\S]*)$/;

export type ShellFormat = { formatted: string } | { problem: Finding };

/** The script as shfmt prints it, or where shfmt stopped parsing it. */
export function formatShell(path: string, text: string): ShellFormat {
  try {
    return { formatted: format(text, path, SHFMT_OPTIONS) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const parsed = reason.startsWith(`${path}:`)
      ? PARSE_ERROR.exec(reason.slice(path.length + 1))
      : null;

    if (parsed === null) {
      return { problem: { message: `${path}: ${reason}` } };
    }

    const [, line = "", col = "", message = ""] = parsed;

    return {
      problem: {
        line: Number(line),
        col: Number(col),
        message: `${path} line ${line}, column ${col}: ${message}`,
      },
    };
  }
}

// A final newline ends the last line, and starts no line of its own.
function lines(text: string): string[] {
  return text.replace(/\n$/, "").split("\n");
}

/** The 1-based line where two versions of a text first differ. */
export function firstChangedLine(before: string, after: string): number {
  const beforeLines = lines(before);
  const afterLines = lines(after);
  const index = beforeLines.findIndex((line, at) => line !== afterLines[at]);

  return index === -1 ? beforeLines.length : index + 1;
}

/**
 * Formats every shell script, or the ones among the paths. With `--check`,
 * it rewrites nothing and fails on a script shfmt would change.
 */
export function main(root = ROOT, args = process.argv.slice(2)): number {
  const { values, positionals } = parseArgs({
    args,
    options: { check: { type: "boolean", default: false } },
    allowPositionals: true,
  });
  const paths = shellScripts(
    root,
    ...positionals.map((path) => `:(literal)${path}`),
  );
  const problems: (Finding & { file: string })[] = [];
  let rewritten = 0;

  for (const path of paths) {
    const text = readFileSync(join(root, path), "utf8");
    const result = formatShell(path, text);

    if ("problem" in result) {
      problems.push({ file: path, ...result.problem });
      continue;
    }

    if (result.formatted === text) {
      continue;
    }

    if (values.check) {
      const line = firstChangedLine(text, result.formatted);

      problems.push({
        file: path,
        line,
        message: `${path} line ${line}: shfmt formats it differently. Run \`bun run format\` to rewrite the file.`,
      });
      continue;
    }

    writeFileSync(join(root, path), result.formatted);
    rewritten += 1;
  }

  for (const problem of problems) {
    console.error(errorAnnotation(problem));
  }

  if (problems.length > 0) {
    return 1;
  }

  console.log(
    values.check
      ? `checked ${paths.length} shell scripts with shfmt`
      : `formatted ${rewritten} of ${paths.length} shell scripts with shfmt`,
  );

  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
