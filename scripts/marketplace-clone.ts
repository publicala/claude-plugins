// A marketplace install reads a clone of the repository, then copies each
// plugin to its cache. A plugin symlink reaches users only when a clone
// can follow it and the copy keeps it working.
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { pluginNames } from "./plugin-manifests";
import { leavesDirectory } from "./plugin-paths";
import { repoPaths } from "./repo-files";
import type { Annotation } from "./workflow-command";

/** A plugin symlink that fails users, by its path in the repository. */
interface LinkProblem {
  file: string;
  plugin: string;
  // unfollowed: a clone can't follow it. ancestor: it names a directory
  // that holds the plugin. breaks: the copy keeps it, and there it leads
  // out of the plugin.
  kind: "unfollowed" | "ancestor" | "breaks";
}

export interface StagedInstall {
  plugins: string[];
  clone: string;
  // Each plugin as install copies it, links and all.
  installed: string;
  // The marketplace, and each installed plugin as Claude Code reads it.
  readable: string;
  problems: LinkProblem[];
}

/**
 * Writes each path a commit could carry into the destination, a symlink
 * as the same link, and returns the paths.
 */
export function writeClone(root: string, destination: string): string[] {
  const paths = repoPaths(root);

  for (const path of paths) {
    const source = join(root, path);
    const copy = join(destination, path);
    const stats = lstatSync(source);

    // A tracked file since replaced by a directory keeps its path in the
    // list, and the directory's own files follow it.
    if (stats.isDirectory()) {
      continue;
    }

    mkdirSync(dirname(copy), { recursive: true });

    if (stats.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), copy);
    } else {
      copyFileSync(source, copy);
    }
  }

  return paths;
}

function isWithin(directory: string, path: string): boolean {
  return !leavesDirectory(relative(directory, path));
}

/** A path's real path, when it resolves inside the directory. */
function realPathWithin(directory: string, path: string): string | undefined {
  try {
    const real = realpathSync(path);

    return isWithin(directory, real) ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Copies a plugin from a clone as install copies it: a link to a path in
 * the plugin stays a link, a link to a directory that holds the plugin
 * is left out, and any other link is replaced by a copy of its target,
 * whose own links stay as they are.
 */
function copyAsInstalled(
  clone: string,
  plugin: string,
  destination: string,
): LinkProblem[] {
  const pluginRoot = join(clone, plugin);
  const problems: LinkProblem[] = [];
  // Each link in the copy, with its path in the repository.
  const links = new Map<string, string>();

  const copyAsItIs = (source: string, copy: string): void => {
    const stats = lstatSync(source);

    if (stats.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), copy);
      links.set(copy, relative(clone, source));

      return;
    }

    if (!stats.isDirectory()) {
      copyFileSync(source, copy);

      return;
    }

    mkdirSync(copy, { recursive: true });

    for (const entry of readdirSync(source)) {
      copyAsItIs(join(source, entry), join(copy, entry));
    }
  };

  const copyLink = (source: string, copy: string): void => {
    const file = relative(clone, source);
    const real = realPathWithin(clone, source);

    if (real === undefined) {
      problems.push({ file, plugin, kind: "unfollowed" });

      return;
    }

    if (isWithin(pluginRoot, real)) {
      symlinkSync(readlinkSync(source), copy);
      links.set(copy, file);

      return;
    }

    if (isWithin(real, pluginRoot)) {
      problems.push({ file, plugin, kind: "ancestor" });

      return;
    }

    copyAsItIs(real, copy);
  };

  const copyTree = (source: string, copy: string): void => {
    mkdirSync(copy, { recursive: true });

    for (const entry of readdirSync(source, { withFileTypes: true })) {
      const from = join(source, entry.name);
      const to = join(copy, entry.name);

      if (entry.isSymbolicLink()) {
        copyLink(from, to);
      } else if (entry.isDirectory()) {
        copyTree(from, to);
      } else {
        copyFileSync(from, to);
      }
    }
  };

  copyTree(pluginRoot, destination);

  return [
    ...problems,
    ...[...links]
      .filter(([copy]) => realPathWithin(destination, copy) === undefined)
      .map(([, file]) => ({ file, plugin, kind: "breaks" as const })),
  ];
}

/**
 * Copies an installed plugin as Claude Code reads it: it follows a link
 * that points inside the plugin, so the copy holds the target there.
 * Every other link stays out of the copy: validateLinkTargets names it.
 */
function copyAsRead(
  root: string,
  source: string,
  destination: string,
  ancestors: string[] = [],
): void {
  const real = realPathWithin(root, source);

  // A directory link back to an ancestor would copy forever.
  if (real === undefined || ancestors.includes(real)) {
    return;
  }

  if (!statSync(real).isDirectory()) {
    copyFileSync(real, destination);

    return;
  }

  mkdirSync(destination, { recursive: true });

  for (const entry of readdirSync(real)) {
    copyAsRead(root, join(real, entry), join(destination, entry), [
      ...ancestors,
      real,
    ]);
  }
}

/**
 * Writes a clone of the repository to work/clone, each plugin as install
 * copies it to work/installed, and the marketplace with each plugin as
 * Claude Code reads it to work/readable.
 */
export function stageInstall(root: string, work: string): StagedInstall {
  const clone = join(work, "clone");
  const installed = join(work, "installed");
  const readable = join(work, "readable");
  const paths = writeClone(root, clone);
  const plugins = pluginNames(paths);

  // Claude Code reads the marketplace in the clone, through any link.
  for (const path of paths.filter((listed) =>
    listed.startsWith(".claude-plugin/"),
  )) {
    const real = realPathWithin(clone, join(clone, path));

    if (real !== undefined) {
      cpSync(real, join(readable, path), {
        recursive: true,
        dereference: true,
      });
    }
  }

  const problems = plugins.flatMap((name) => {
    const plugin = `plugins/${name}`;
    const copy = join(installed, plugin);
    const linkProblems = copyAsInstalled(clone, plugin, copy);

    copyAsRead(copy, copy, join(readable, plugin));

    return linkProblems;
  });

  return { plugins, clone, installed, readable, problems };
}

function linkMessage(root: string, { file, plugin, kind }: LinkProblem) {
  const link = `links to ${readlinkSync(join(root, file))}`;

  if (kind === "ancestor") {
    return `${link}, a directory that holds ${plugin}, and install leaves such a link out. Link to the files the plugin needs.`;
  }

  if (kind === "breaks") {
    return `${link}, and install copies the link as it is into ${plugin}, where it leads to no file inside the plugin. Point it at a committed file next to it or below it.`;
  }

  return existsSync(join(root, file))
    ? `${link}, which resolves in this checkout but not in a marketplace clone: the link, or one on its way, is absolute or reaches a file git does not carry. Install would have no file to copy in its place. Link to a committed file with a relative path.`
    : `${link}, which does not exist, so install has no file to copy in its place. Restore the target or remove the link.`;
}

/**
 * Names each plugin symlink that fails users once install copies the
 * plugin from a marketplace clone.
 */
export async function validateLinkTargets(root: string): Promise<Annotation[]> {
  const work = realpathSync(
    await mkdtemp(join(tmpdir(), "marketplace-install-")),
  );

  try {
    return stageInstall(root, work)
      .problems.map((problem) => ({
        file: problem.file,
        message: linkMessage(root, problem),
      }))
      .toSorted((a, b) => a.file.localeCompare(b.file));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
