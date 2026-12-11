#!/usr/bin/env bun

// Runs `claude plugin validate` on the marketplace and on every plugin, and
// fails on each error and warning it reports except one: plugin.json carries
// no version, as CLAUDE.md asks.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";

import { lineOfPath, pluginNames } from "./plugin-manifests";
import { repoFiles } from "./repo-files";
import { type Annotation, errorAnnotation } from "./workflow-command";

const ROOT = join(import.meta.dir, "..");

interface Issue {
  path: string;
  message: string;
}

interface FileReport {
  file: string;
  errors: Issue[];
  warnings: Issue[];
}

/** The part of a `claude plugin validate --json` report this check reads. */
export interface ValidationReport {
  manifest: FileReport | null;
  contents: FileReport[];
}

// The marketplace report repeats each plugin's plugin.json findings under
// this prefix. The plugin's own run reports them on its plugin.json.
const MARKETPLACE_PLUGIN_PATH = /^plugins\[\d+\] plugin\.json → /;

// A dotted key path into a JSON file, such as plugins.1.source.
const JSON_KEY_PATH = /^[\w-]+(?:\.[\w-]+)*$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIssue(value: unknown): value is Issue {
  return (
    isObject(value) &&
    typeof value.path === "string" &&
    typeof value.message === "string"
  );
}

function isFileReport(value: unknown): value is FileReport {
  return (
    isObject(value) &&
    typeof value.file === "string" &&
    Array.isArray(value.errors) &&
    value.errors.every(isIssue) &&
    Array.isArray(value.warnings) &&
    value.warnings.every(isIssue)
  );
}

/** The report the CLI printed, or undefined when it has another shape. */
export function parseReport(output: string): ValidationReport | undefined {
  let parsed: unknown;

  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }

  if (
    !isObject(parsed) ||
    !(parsed.manifest === null || isFileReport(parsed.manifest)) ||
    !Array.isArray(parsed.contents) ||
    !parsed.contents.every(isFileReport)
  ) {
    return undefined;
  }

  return { manifest: parsed.manifest, contents: parsed.contents };
}

/** Whether the issue is the missing version that CLAUDE.md asks for. */
export function isAcceptedWarning({ path, message }: Issue): boolean {
  return path === "version" && message.startsWith("No version specified");
}

/**
 * The line of the key a JSON file's issue names, or of the nearest key
 * above it when the key is missing.
 */
function lineOfIssue(file: string, path: string): number | undefined {
  if (
    !file.endsWith(".json") ||
    !existsSync(file) ||
    !JSON_KEY_PATH.test(path)
  ) {
    return undefined;
  }

  const text = readFileSync(file, "utf8");
  const keys = path
    .split(".")
    .map((key) => (/^\d+$/.test(key) ? Number(key) : key));

  return keys
    .map((_, dropped) => lineOfPath(text, keys.slice(0, keys.length - dropped)))
    .find((line) => line !== undefined);
}

/** Each error and warning in the report, as an annotation on its file. */
export function reportProblems(
  root: string,
  report: ValidationReport,
): Annotation[] {
  return [report.manifest, ...report.contents]
    .filter((fileReport) => fileReport !== null)
    .flatMap(({ file, errors, warnings }) =>
      [
        ...errors.map((issue) => ({ issue, severity: "an error" })),
        ...warnings
          .filter((issue) => !isAcceptedWarning(issue))
          .map((issue) => ({ issue, severity: "a warning" })),
      ]
        .filter(({ issue }) => !MARKETPLACE_PLUGIN_PATH.test(issue.path))
        .map(({ issue, severity }) => ({
          file: relative(root, file) || ".",
          line: lineOfIssue(file, issue.path),
          message: `claude plugin validate reports ${severity} at ${issue.path}: ${issue.message}`,
        })),
    );
}

async function run(
  command: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const child = Bun.spawn(command, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return { stdout, stderr, exitCode };
}

async function validateTarget(
  root: string,
  claude: string,
  target: string,
): Promise<Annotation[]> {
  const { stdout, stderr, exitCode } = await run(
    [claude, "plugin", "validate", "--json", target],
    root,
  );
  const command = `claude plugin validate --json ${relative(root, target) || "."}`;
  const report = parseReport(stdout);

  if (report === undefined) {
    throw new Error(
      `${command} exited ${exitCode} without a report this check can read. Run it in ${root} to see why. Its error output: ${stderr.trim() || "(none)"}`,
    );
  }

  const namesAnError = [report.manifest, ...report.contents].some(
    (fileReport) => (fileReport?.errors.length ?? 0) > 0,
  );

  // Without --strict, the CLI exits 1 only for an error in its report.
  if (exitCode !== 0 && !namesAnError) {
    throw new Error(
      `${command} exited ${exitCode}, and its report names no error. Run it in ${root} to see why. Its error output: ${stderr.trim() || "(none)"}`,
    );
  }

  return reportProblems(root, report);
}

/** Validates the marketplace at the root and each directory under plugins/. */
export async function validateWithClaude(
  root: string,
  claude: string,
): Promise<{ plugins: number; problems: Annotation[] }> {
  // Every target starts at the root's real path, so each file a report
  // names sits under it whether or not the CLI resolves links.
  const realRoot = realpathSync(root);
  const plugins = pluginNames(repoFiles(realRoot));
  const targets = [
    realRoot,
    ...plugins.map((name) => join(realRoot, "plugins", name)),
  ];

  const targetProblems = await Promise.all(
    targets.map((target) => validateTarget(realRoot, claude, target)),
  );

  // The marketplace run also reports its plugins' hooks, and each plugin's
  // own run reports them again.
  const problems = new Map(
    targetProblems
      .flat()
      .map((problem) => [
        JSON.stringify([problem.file, problem.line, problem.message]),
        problem,
      ]),
  );

  return {
    plugins: plugins.length,
    problems: [...problems.values()].toSorted(
      (a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0),
    ),
  };
}

export async function main(
  root = ROOT,
  claude = Bun.which("claude"),
): Promise<number> {
  if (claude === null) {
    console.error(
      "claude is not on PATH, and this check runs claude plugin validate. Install Claude Code (https://code.claude.com/docs/en/setup), then run it again.",
    );

    return 1;
  }

  const { plugins, problems } = await validateWithClaude(root, claude);

  for (const problem of problems) {
    console.error(errorAnnotation(problem));
  }

  if (problems.length > 0) {
    return 1;
  }

  const version = (await run([claude, "--version"], root)).stdout.trim();

  console.log(
    `checked the marketplace and ${plugins} plugin${plugins === 1 ? "" : "s"} with claude plugin validate, ${version}`,
  );

  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
