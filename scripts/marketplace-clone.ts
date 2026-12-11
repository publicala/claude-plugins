// A marketplace install reads a clone of the repository, then copies each
// plugin to its cache. A plugin symlink reaches users only when a clone
// can follow it and the copy keeps it working.
import {
  copyFileSync,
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
import { dirname, join, relative, resolve } from "node:path";

import { pluginNames } from "./plugin-manifests";
import { leavesDirectory } from "./plugin-paths";
import { repoPaths } from "./repo-files";
import type { Annotation } from "./workflow-command";

/** A plugin symlink that fails users, by its path in the repository. */
interface LinkProblem {
  file: string;
  plugin: string;
  // unfollowed: a clone can't follow it. ancestor: it names a directory
  // that holds it. breaks: the copy keeps it, and there it leads out of
  // the plugin.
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
 * Copies a plugin from a clone as install copies it. A link that points
 * inside the directory being copied stays a link. Any other link is
 * replaced by a copy of its target, which is copied by the same rules,
 * unless the target is missing, holds the link, or is a directory the
 * copy is already following: install leaves those out.
 */
function copyAsInstalled(
  clone: string,
  plugin: string,
  destination: string,
): LinkProblem[] {
  const problems: LinkProblem[] = [];
  // Each link the copy keeps, with its path in the repository.
  const links = new Map<string, string>();

  const copyLink = (
    root: string,
    source: string,
    copy: string,
    followed: string[],
  ): void => {
    const file = relative(clone, source);
    const directory = dirname(source);
    const real = realPathWithin(clone, source);
    // Install resolves a link as the system does, and one that leads
    // nowhere as it is written.
    const target = real ?? resolve(directory, readlinkSync(source));

    if (isWithin(root, target)) {
      symlinkSync(relative(directory, target) || ".", copy);
      links.set(copy, file);

      return;
    }

    if (real === undefined) {
      problems.push({ file, plugin, kind: "unfollowed" });

      return;
    }

    if (isWithin(real, directory)) {
      problems.push({ file, plugin, kind: "ancestor" });

      return;
    }

    // A link back to a directory the copy is following would copy forever.
    if (followed.includes(real)) {
      return;
    }

    if (statSync(real).isDirectory()) {
      copyTree(real, real, copy, [...followed, real]);
    } else {
      copyFileSync(real, copy);
    }
  };

  const copyTree = (
    root: string,
    source: string,
    copy: string,
    followed: string[],
  ): void => {
    mkdirSync(copy, { recursive: true });

    for (const entry of readdirSync(source, { withFileTypes: true })) {
      const from = join(source, entry.name);
      const to = join(copy, entry.name);

      if (entry.isSymbolicLink()) {
        copyLink(root, from, to, followed);
      } else if (entry.isDirectory()) {
        copyTree(root, from, to, followed);
      } else {
        copyFileSync(from, to);
      }
    }
  };

  const pluginRoot = join(clone, plugin);

  copyTree(pluginRoot, pluginRoot, destination, []);

  return [
    ...problems,
    ...[...links]
      .filter(([copy]) => realPathWithin(destination, copy) === undefined)
      .map(([, file]) => ({ file, plugin, kind: "breaks" as const })),
  ];
}

/**
 * Copies an installed plugin as Claude Code reads it: it follows a link
 * that points inside the plugin, so the copy holds the target there. A
 * link back to a directory the copy is inside stays a link, so a path
 * through it still reads a file. Every other link stays out of the copy:
 * validateLinkTargets names it.
 */
function copyAsRead(
  root: string,
  source: string,
  destination: string,
  inside = new Map<string, string>(),
): void {
  const real = realPathWithin(root, source);

  if (real === undefined) {
    return;
  }

  const copyOfReal = inside.get(real);

  if (copyOfReal !== undefined) {
    symlinkSync(relative(dirname(destination), copyOfReal) || ".", destination);

    return;
  }

  if (!statSync(real).isDirectory()) {
    copyFileSync(real, destination);

    return;
  }

  mkdirSync(destination, { recursive: true });

  for (const entry of readdirSync(real)) {
    copyAsRead(
      root,
      join(real, entry),
      join(destination, entry),
      new Map([...inside, [real, destination]]),
    );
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
    mkdirSync(dirname(join(readable, path)), { recursive: true });
    copyAsRead(clone, join(clone, path), join(readable, path));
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
    return `${link}, a directory that holds the link, and install leaves such a link out of ${plugin}. Link to the files the plugin needs.`;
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
    // A shared directory two links copy reports its links once.
    const problems = new Map(
      stageInstall(root, work).problems.map((problem) => {
        const message = linkMessage(root, problem);

        return [`${problem.file}\n${message}`, { file: problem.file, message }];
      }),
    );

    return [...problems.values()].toSorted((a, b) =>
      a.file.localeCompare(b.file),
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
