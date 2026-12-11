#!/usr/bin/env bun

// Runs `claude plugin validate` on the marketplace and every plugin as
// install copies them, and fails on each error and warning it reports
// except one: plugin.json carries no version, as CLAUDE.md asks.
import { readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { lineOfPath, MARKETPLACE, manifestPath } from "./plugin-manifests";
import { stageInstall, stageReadable } from "./marketplace-clone";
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

/**
 * The part of a `claude plugin validate --json` report this check reads.
 * The report's directory section holds the plugin directory's listing
 * checks (README, license, icon), which an install doesn't depend on.
 */
export interface ValidationReport {
  manifest: FileReport | null;
  contents: FileReport[];
}

// The marketplace report repeats each plugin's plugin.json findings under
// this prefix. The plugin's own run reports them on its plugin.json.
const MARKETPLACE_PLUGIN_PATH = /^plugins\[\d+\] plugin\.json → /;

// A key path into a JSON file, such as plugins.1.source or
// plugins[1].source.
const JSON_KEY_PATH = /^[\w-]+(?:\.[\w-]+|\[\d+\])*$/;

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
  if (!file.endsWith(".json") || !JSON_KEY_PATH.test(path)) {
    return undefined;
  }

  let text: string;

  // The file can be gone, or be a directory the CLI reports.
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }

  const keys = path
    .replaceAll(/\[(\d+)\]/g, ".$1")
    .split(".")
    .map((key) => (/^\d+$/.test(key) ? Number(key) : key));

  return keys
    .map((_, dropped) => lineOfPath(text, keys.slice(0, keys.length - dropped)))
    .find((line) => line !== undefined);
}

/**
 * Each error and warning in the report, as an annotation on the
 * repository file that repoPath names for the file the report names.
 */
export function reportProblems(
  report: ValidationReport,
  repoPath: (file: string) => string,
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
          file: repoPath(file),
          line: lineOfIssue(file, issue.path),
          message: `claude plugin validate reports ${severity} at ${issue.path}: ${issue.message}`,
        })),
    );
}

async function run(
  command: string[],
  cwd: string,
  environment: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const child = Bun.spawn(command, {
    cwd,
    env: { ...process.env, ...environment },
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

/** A path's real path inside a directory, relative to it. */
function realPathIn(directory: string, path: string): string | undefined {
  try {
    return relative(directory, realpathSync(join(directory, path)));
  } catch {
    return undefined;
  }
}

async function validateManifest(
  claude: string,
  work: string,
  manifest: string,
  repoPath: (file: string) => string,
): Promise<Annotation[]> {
  // A profile of its own keeps the developer's settings out of the check,
  // and the check's writes out of the developer's profile.
  const { stdout, stderr, exitCode } = await run(
    [claude, "plugin", "validate", "--json", manifest],
    work,
    { CLAUDE_CONFIG_DIR: join(work, "profile") },
  );
  const command = `claude plugin validate --json ${repoPath(manifest)}`;
  const errorOutput = stderr.trim() || "(none)";
  const report = parseReport(stdout);

  if (report === undefined) {
    throw new Error(
      `${command} exited ${exitCode} without a report this check can read. Its error output: ${errorOutput}`,
    );
  }

  const namesAnError = [report.manifest, ...report.contents].some(
    (fileReport) => (fileReport?.errors.length ?? 0) > 0,
  );

  // Without --strict, the CLI exits 1 only for an error in its report.
  if (exitCode !== 0 && !namesAnError) {
    throw new Error(
      `${command} exited ${exitCode}, and its report names no error. Its error output: ${errorOutput}`,
    );
  }

  return reportProblems(report, repoPath);
}

/**
 * Validates the marketplace manifest and each plugin's plugin.json in a
 * copy laid out as install lays it out, from the files a marketplace
 * clone holds. Given a directory, the CLI validates a marketplace.json
 * over a plugin.json, so each run names its manifest.
 */
export async function validateWithClaude(
  root: string,
  claude: string,
): Promise<{ plugins: number; problems: Annotation[] }> {
  // A report names each file under the path the CLI was given, so the
  // work directory's real path keeps them under it.
  const work = realpathSync(
    await mkdtemp(join(tmpdir(), "claude-plugin-validate-")),
  );

  try {
    // validate:plugins names each plugin symlink the copy leaves out.
    const staged = stageInstall(root, work);
    const { plugins, clone, installed } = staged;
    const readable = stageReadable(staged, work);

    // A finding on a file the copy holds lands on the file it came from,
    // past each link install or Claude Code follows. A file the copy
    // lacks, such as a component the CLI expected, keeps its own path.
    const repoPath = (file: string): string => {
      const path = relative(readable, file);

      return realPathIn(clone, realPathIn(installed, path) ?? path) ?? path;
    };
    // Every run ends before the finally block removes the files it reads.
    const reports = await Promise.allSettled(
      [MARKETPLACE, ...plugins.map((name) => manifestPath(name))].map(
        (manifest) =>
          validateManifest(claude, work, join(readable, manifest), repoPath),
      ),
    );
    const problems = reports.map((report) => {
      if (report.status === "rejected") {
        throw report.reason;
      }

      return report.value;
    });

    return {
      plugins: plugins.length,
      problems: problems
        .flat()
        .toSorted(
          (a, b) =>
            a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0),
        ),
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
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
