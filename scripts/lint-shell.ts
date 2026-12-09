#!/usr/bin/env bun

// Runs ShellCheck over every shell script, with the settings in
// .shellcheckrc, and reports each finding as an annotation.
import { join } from "node:path";

import { SHELLCHECK_VERSION } from "@vscode-shellcheck/shellcheck-wasm";

import { shellScripts } from "./shell-scripts";
import { runShellCheck } from "./shellcheck";
import { type Annotation, errorAnnotation } from "./workflow-command";

const ROOT = join(import.meta.dir, "..");

interface ShellCheckComment {
  file: string;
  line: number;
  column: number;
  level: string;
  code: number;
  message: string;
}

function isComment(value: unknown): value is ShellCheckComment {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const comment: Partial<Record<keyof ShellCheckComment, unknown>> = value;

  return (
    typeof comment.file === "string" &&
    typeof comment.line === "number" &&
    typeof comment.column === "number" &&
    typeof comment.level === "string" &&
    typeof comment.code === "number" &&
    typeof comment.message === "string"
  );
}

/**
 * The findings in ShellCheck's json1 report, each with its rule and the
 * rule's page, which explains the fix and when a finding is deliberate.
 */
export function shellCheckFindings(report: string): Annotation[] {
  const parsed: unknown = JSON.parse(report);
  const comments: unknown =
    typeof parsed === "object" && parsed !== null && "comments" in parsed
      ? parsed.comments
      : undefined;

  if (!Array.isArray(comments) || !comments.every(isComment)) {
    throw new Error(
      `ShellCheck printed a report this check can't read: ${report}`,
    );
  }

  return comments
    .toSorted(
      (a, b) =>
        a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column,
    )
    .map(({ file, line, column, level, code, message }) => ({
      file,
      line,
      col: column,
      message: `${file} line ${line}, column ${column}: ${message} (SC${code}, ${level}). See https://www.shellcheck.net/wiki/SC${code}`,
    }));
}

export async function main(root = ROOT): Promise<number> {
  const paths = shellScripts(root);

  if (paths.length === 0) {
    console.log("found no shell scripts to check");

    return 0;
  }

  const { stdout, stderr, exitCode } = await runShellCheck(
    ["--format=json1", ...paths],
    { cwd: root },
  );

  if (exitCode > 1) {
    console.error(
      `ShellCheck couldn't check the shell scripts (exit code ${exitCode}): ${stderr.trim()}`,
    );

    return exitCode;
  }

  const findings = shellCheckFindings(stdout);

  for (const finding of findings) {
    console.error(errorAnnotation(finding));
  }

  if (findings.length > 0) {
    return 1;
  }

  console.log(
    `checked ${paths.length} shell scripts with ShellCheck ${SHELLCHECK_VERSION}`,
  );

  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
