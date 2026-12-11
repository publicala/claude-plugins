#!/usr/bin/env bun

// Runs `claude plugin validate` on the marketplace and on every plugin as
// install copies it, and fails on each error and warning it reports except
// one: plugin.json carries no version, as CLAUDE.md asks.
import {
  cpSync,
  existsSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, relative } from "node:path";

import {
  lineOfPath,
  MARKETPLACE,
  manifestPath,
  pluginNames,
} from "./plugin-manifests";
import { repoFiles, repoPaths } from "./repo-files";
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
    statSync(file, { throwIfNoEntry: false })?.isFile() !== true ||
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

/** A manifest to validate, and the way back to the repository's files. */
interface Target {
  manifest: string;
  repoPath: (file: string) => string;
}

async function validateTarget(
  claude: string,
  cwd: string,
  { manifest, repoPath }: Target,
): Promise<Annotation[]> {
  const { stdout, stderr, exitCode } = await run(
    [claude, "plugin", "validate", "--json", manifest],
    cwd,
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
 * Copies a plugin's files the way install does, each symlink replaced by
 * a copy of its target, and names the plugin's manifest in the copy. A
 * finding on a copied file lands on the file the symlink points at.
 */
function stagePlugin(
  root: string,
  files: string[],
  name: string,
  stage: string,
): Target {
  const pluginRoot = `plugins/${name}`;
  const copy = join(stage, name);

  const pluginFiles = files.filter((file) => file.startsWith(`${pluginRoot}/`));

  for (const path of pluginFiles) {
    cpSync(join(root, path), join(copy, posix.relative(pluginRoot, path)), {
      dereference: true,
      recursive: true,
    });
  }

  return {
    manifest: join(copy, posix.relative(pluginRoot, manifestPath(name))),
    repoPath: (file) => {
      const inPlugin = join(pluginRoot, relative(copy, file));
      const inRepository = join(root, inPlugin);

      return existsSync(inRepository)
        ? relative(root, realpathSync(inRepository))
        : inPlugin;
    },
  };
}

/**
 * A finding for each symlink in a plugin whose target is missing. Install
 * copies the target in the link's place, so the plugin ships without it.
 */
function missingLinkTargets(root: string): Annotation[] {
  return repoPaths(root, "plugins")
    .filter((path) => !existsSync(join(root, path)))
    .map((file) => ({
      file,
      message: `links to ${readlinkSync(join(root, file))}, which does not exist, so install has no file to copy in its place. Restore the target or remove the link.`,
    }));
}

/**
 * Validates the marketplace manifest in place, and each plugin's
 * plugin.json in a copy laid out as install lays it out. Given a
 * directory, the CLI validates a marketplace.json over a plugin.json, so
 * each run names its manifest.
 */
export async function validateWithClaude(
  root: string,
  claude: string,
): Promise<{ plugins: number; problems: Annotation[] }> {
  // A report names each file under the path the CLI was given. Real paths
  // keep those under the root and the stage, whether or not the CLI
  // resolves links.
  const realRoot = realpathSync(root);
  const files = repoFiles(realRoot);
  const plugins = pluginNames(files);
  const stage = realpathSync(
    await mkdtemp(join(tmpdir(), "claude-plugin-validate-")),
  );

  try {
    const targets: Target[] = [
      {
        manifest: join(realRoot, MARKETPLACE),
        repoPath: (file) => relative(realRoot, file),
      },
      ...plugins.map((name) => stagePlugin(realRoot, files, name, stage)),
    ];
    const problems = await Promise.all(
      targets.map((target) => validateTarget(claude, realRoot, target)),
    );

    return {
      plugins: plugins.length,
      problems: [...missingLinkTargets(realRoot), ...problems.flat()].toSorted(
        (a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0),
      ),
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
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
