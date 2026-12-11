// A marketplace install reads a clone of the repository, then copies each
// plugin to its cache. A plugin symlink reaches users only when a clone
// can follow it and the copy keeps it working.
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import {
  isBundleCache,
  isInstallRecord,
  pluginNames,
} from "./plugin-manifests";
import { repoPaths } from "./repo-files";
import type { Annotation } from "./workflow-command";

/** A plugin symlink that fails users, by its path in the repository. */
interface LinkProblem {
  file: string;
  plugin: string;
  // unfollowed: a clone can't follow it. omitted: an install that copies
  // links leaves it out. stranded: install keeps it but leaves out its
  // target.
  kind: "unfollowed" | "omitted" | "stranded";
}

/** The most a staged copy may write. */
export interface CopyLimits {
  entries: number;
  bytes: number;
}

const COPY_LIMITS: CopyLimits = { entries: 100_000, bytes: 1024 ** 3 };

const REPEATED_DIRECTORIES =
  "Links that lead to the same directories repeat them in the copy: link to each directory once.";

/** What a copy holds, where it goes, and the fix when it holds too much. */
interface CopyTarget {
  copying: string;
  into: string;
  fix: string;
}

/** What a staged copy has written, against its limits. */
class CopyBudget {
  private entries = 0;
  private bytes = 0;
  private readonly limits: CopyLimits;
  private readonly target: CopyTarget;

  constructor(limits: CopyLimits, target: CopyTarget) {
    this.limits = limits;
    this.target = target;
  }

  /**
   * Counts one more path the copy writes. Each copy reads a directory in
   * name order, so a limit stops it at the same path on every system.
   */
  count(destination: string): void {
    this.entries += 1;

    if (this.entries > this.limits.entries) {
      this.stop(destination, `${this.limits.entries} paths`);
    }
  }

  /** Copies a file once its bytes fit the limit. */
  copyFile(source: string, destination: string): void {
    this.bytes += statSync(source).size;

    if (this.bytes > this.limits.bytes) {
      this.stop(destination, `${this.limits.bytes} bytes`);
    }

    copyFileSync(source, destination);
  }

  private stop(destination: string, limit: string): never {
    const { copying, into, fix } = this.target;

    throw new Error(
      `Copying ${copying} passed ${limit} at ${relative(into, destination)}. ${fix}`,
    );
  }
}

export interface StagedInstall {
  plugins: string[];
  clone: string;
  // Each plugin as install copies it, links and all.
  installed: string;
  problems: LinkProblem[];
}

/**
 * Writes each path a commit could carry into the destination, a symlink
 * as the same link, and returns the paths.
 */
export function writeClone(
  root: string,
  destination: string,
  limits = COPY_LIMITS,
): string[] {
  const paths = repoPaths(root);
  const made = new Set<string>();
  const budget = new CopyBudget(limits, {
    copying: "the files a commit would carry",
    into: destination,
    fix: "Add the files git need not carry, such as build output, to .gitignore.",
  });

  for (const path of paths) {
    const source = join(root, path);
    const copy = join(destination, path);
    const stats = lstatSync(source);

    // A tracked file since replaced by a directory keeps its path in the
    // list, and the directory's own files follow it.
    if (stats.isDirectory()) {
      continue;
    }

    // Each directory the copy makes counts once, as each path does.
    for (
      let directory = dirname(copy);
      directory !== destination && !made.has(directory);
      directory = dirname(directory)
    ) {
      made.add(directory);
      budget.count(directory);
    }

    budget.count(copy);
    mkdirSync(dirname(copy), { recursive: true });

    if (stats.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), copy);
    } else {
      budget.copyFile(source, copy);
    }
  }

  return paths;
}

function isWithin(directory: string, path: string): boolean {
  const fromDirectory = relative(directory, path);

  // relative() writes the system's separator, and on Windows an absolute
  // path for one on another drive.
  return !(
    fromDirectory === ".." ||
    fromDirectory.startsWith(`..${sep}`) ||
    isAbsolute(fromDirectory)
  );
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
 * unless the target holds the link or is a directory the copy is already
 * following: install leaves those out. The copy also leaves out a link
 * that leads nowhere, and the names Claude Code keeps for its own records
 * at the plugin's root.
 *
 * Claude Code can also install a plugin with a copy of each link's
 * target, so a link to a directory that holds it fails even where it
 * stays a link.
 */
function copyAsInstalled(
  clone: string,
  plugin: string,
  destination: string,
  budget: CopyBudget,
): LinkProblem[] {
  const pluginRoot = join(clone, plugin);
  const problems: LinkProblem[] = [];
  const kept: { file: string; copy: string }[] = [];

  const copyLink = (
    root: string,
    source: string,
    copy: string,
    followed: string[],
  ): void => {
    const file = relative(clone, source);
    const directory = dirname(source);
    const real = realPathWithin(clone, source);

    // The copy leaves out a link that leads nowhere, which reads no file
    // for users however install copies it.
    if (real === undefined) {
      problems.push({ file, plugin, kind: "unfollowed" });

      return;
    }

    // A link back to a directory the copy is in or is following would
    // copy forever.
    const loops = isWithin(real, directory) || followed.includes(real);

    if (loops) {
      problems.push({ file, plugin, kind: "omitted" });
    }

    // Install resolves a link as the system does, and keeps one inside the
    // directory it copies with the path to its target.
    if (isWithin(root, real)) {
      symlinkSync(relative(directory, real) || ".", copy);
      kept.push({ file, copy });

      return;
    }

    if (loops) {
      return;
    }

    if (statSync(real).isDirectory()) {
      copyTree(real, real, copy, [...followed, real]);
    } else {
      budget.copyFile(real, copy);
    }
  };

  const copyTree = (
    root: string,
    source: string,
    copy: string,
    followed: string[],
  ): void => {
    mkdirSync(copy, { recursive: true });

    for (const name of readdirSync(source).toSorted()) {
      const from = join(source, name);
      const to = join(copy, name);
      const stats = lstatSync(from);

      if (source === pluginRoot && isInstallRecord(name)) {
        continue;
      }

      budget.count(to);

      if (stats.isSymbolicLink()) {
        copyLink(root, from, to, followed);
      } else if (stats.isDirectory()) {
        copyTree(root, from, to, followed);
      } else {
        budget.copyFile(from, to);
      }
    }
  };

  copyTree(pluginRoot, pluginRoot, destination, []);

  // A kept link leads nowhere once install leaves its target out.
  for (const { file, copy } of kept) {
    if (!existsSync(copy)) {
      problems.push({ file, plugin, kind: "stranded" });
    }
  }

  return problems;
}

function isInBundleCache(plugin: string, path: string): boolean {
  const [top = ""] = relative(plugin, path).split(sep);

  return isBundleCache(top);
}

/**
 * Copies an installed plugin as Claude Code reads it: it follows a link
 * that points inside the plugin, so the copy holds the target there. A
 * link back to a directory the copy is inside stays a link, so a path
 * through it still reads a file. A link in the bundle cache stays a link
 * as well, for the CLI to report. Every other link stays out of the copy:
 * validateLinkTargets names it.
 */
function copyAsRead(
  root: string,
  source: string,
  destination: string,
  budget: CopyBudget,
  inside = new Map<string, string>(),
): void {
  // Through a link in the cache, Claude Code could write outside the plugin.
  if (isInBundleCache(root, source) && lstatSync(source).isSymbolicLink()) {
    budget.count(destination);
    symlinkSync(readlinkSync(source), destination);

    return;
  }

  const real = realPathWithin(root, source);

  if (real === undefined) {
    return;
  }

  budget.count(destination);

  const copyOfReal = inside.get(real);

  if (copyOfReal !== undefined) {
    symlinkSync(relative(dirname(destination), copyOfReal) || ".", destination);

    return;
  }

  if (!statSync(real).isDirectory()) {
    budget.copyFile(real, destination);

    return;
  }

  mkdirSync(destination, { recursive: true });

  for (const entry of readdirSync(real).toSorted()) {
    copyAsRead(
      root,
      join(real, entry),
      join(destination, entry),
      budget,
      new Map([...inside, [real, destination]]),
    );
  }
}

/**
 * Writes a clone of the repository to a new directory in work, and
 * each plugin as install copies it to work/installed.
 */
export function stageInstall(
  root: string,
  work: string,
  limits = COPY_LIMITS,
): StagedInstall {
  mkdirSync(work, { recursive: true });

  // A link that leaves the repository and comes back in by the name of
  // its directory works only where that name matches: the clone's name is
  // random, so such a link fails here.
  const clone = mkdtempSync(join(work, "clone-"));
  const installed = join(work, "installed");
  const budget = new CopyBudget(limits, {
    copying: "the plugins as install copies them",
    into: installed,
    fix: REPEATED_DIRECTORIES,
  });
  const plugins = pluginNames(writeClone(root, clone, limits));
  const problems = plugins.flatMap((name) =>
    copyAsInstalled(
      clone,
      `plugins/${name}`,
      join(installed, "plugins", name),
      budget,
    ),
  );

  return { plugins, clone, installed, problems };
}

/**
 * Writes the marketplace and each installed plugin as Claude Code reads
 * them to work/readable, and returns that path.
 */
export function stageReadable(
  { plugins, clone, installed }: StagedInstall,
  work: string,
  limits = COPY_LIMITS,
): string {
  const readable = join(work, "readable");
  const budget = new CopyBudget(limits, {
    copying: "the plugins as Claude Code reads them",
    into: readable,
    fix: REPEATED_DIRECTORIES,
  });

  // Claude Code reads the marketplace in the clone, through any link.
  copyAsRead(
    clone,
    join(clone, ".claude-plugin"),
    join(readable, ".claude-plugin"),
    budget,
  );

  for (const name of plugins) {
    const plugin = join(installed, "plugins", name);

    copyAsRead(plugin, plugin, join(readable, "plugins", name), budget);
  }

  return readable;
}

function linkMessage(root: string, { file, plugin, kind }: LinkProblem) {
  const link = `links to ${readlinkSync(join(root, file))}`;

  if (kind === "omitted") {
    return `${link}, a directory that holds the link or that install is already copying, so an install that copies links leaves the link out of ${plugin}. Link to the files the plugin needs.`;
  }

  if (kind === "stranded") {
    return `${link}, which install leaves out of ${plugin}, so the installed link leads nowhere. Link to a file install keeps.`;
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
