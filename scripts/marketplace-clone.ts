// A marketplace install reads a clone of the repository, then copies each
// plugin to its cache with every symlink replaced by its target. A link
// reaches users only when a clone can follow it.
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
import { dirname, join, relative } from "node:path";

import { leavesDirectory } from "./plugin-paths";
import { repoPaths } from "./repo-files";
import type { Annotation } from "./workflow-command";

/**
 * Writes each path a commit could carry into the destination, a symlink
 * as the same link, and returns the paths.
 */
export function writeClone(root: string, destination: string): string[] {
  const paths = repoPaths(root);

  for (const path of paths) {
    const source = join(root, path);
    const copy = join(destination, path);

    mkdirSync(dirname(copy), { recursive: true });

    if (lstatSync(source).isSymbolicLink()) {
      symlinkSync(readlinkSync(source), copy);
    } else {
      copyFileSync(source, copy);
    }
  }

  return paths;
}

/** The real path of a path in a clone, when it resolves inside the clone. */
function realPathInClone(clone: string, path: string): string | undefined {
  try {
    const real = realpathSync(path);

    return leavesDirectory(relative(clone, real)) ? undefined : real;
  } catch {
    return undefined;
  }
}

/**
 * Copies a path from a clone as install copies it, each symlink replaced
 * by its target. A link the clone can't follow stays out of the copy:
 * validateLinkTargets names it.
 */
export function copyAsInstalled(
  clone: string,
  source: string,
  destination: string,
  ancestors: string[] = [],
): void {
  const real = realPathInClone(clone, source);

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
    copyAsInstalled(clone, join(real, entry), join(destination, entry), [
      ...ancestors,
      real,
    ]);
  }
}

/**
 * Names each symlink in a plugin that a marketplace clone can't follow:
 * its target is missing, or the link or one on its way is absolute or
 * reaches a file git does not carry. Install copies the target in the
 * link's place, so the plugin would ship without it.
 */
export async function validateLinkTargets(root: string): Promise<Annotation[]> {
  const clone = realpathSync(
    await mkdtemp(join(tmpdir(), "marketplace-clone-")),
  );

  try {
    return writeClone(root, clone)
      .filter(
        (path) =>
          path.startsWith("plugins/") &&
          lstatSync(join(clone, path)).isSymbolicLink() &&
          realPathInClone(clone, join(clone, path)) === undefined,
      )
      .map((file) => {
        const link = readlinkSync(join(root, file));

        return {
          file,
          message: existsSync(join(root, file))
            ? `links to ${link}, which resolves in this checkout but not in a marketplace clone: the link, or one on its way, is absolute or reaches a file git does not carry. Install would have no file to copy in its place. Link to a committed file with a relative path.`
            : `links to ${link}, which does not exist, so install has no file to copy in its place. Restore the target or remove the link.`,
        };
      });
  } finally {
    await rm(clone, { recursive: true, force: true });
  }
}
