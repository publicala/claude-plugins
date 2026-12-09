import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { basename, join } from "node:path";

import { repoFiles } from "./repo-files";

const SHELL_SHEBANG =
  /^#!\s*(?:\S*\/)?(?:env\s+(?:-\S+\s+)*)?(?:sh|bash|zsh)(?:\s|$)/;

/** Whether a file's first line runs it with sh, bash or zsh. */
function hasShellShebang(text: string): boolean {
  return SHELL_SHEBANG.test(text.split("\n", 1)[0] ?? "");
}

/**
 * Whether a file is a shell script: a `.sh` file, or a file named with no
 * extension whose shebang runs sh, bash or zsh.
 */
export function isShellScript(path: string, text: string): boolean {
  return (
    path.endsWith(".sh") ||
    (!basename(path).includes(".") && hasShellShebang(text))
  );
}

// The text of a regular file, read through the descriptor its type was
// checked on, or undefined for anything else. A symlink is refused at
// open, and its target is listed at its own path.
function regularFileText(file: string): string | undefined {
  let descriptor: number;

  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ELOOP") {
      return undefined;
    }

    throw error;
  }

  try {
    return fstatSync(descriptor).isFile()
      ? readFileSync(descriptor, "utf8")
      : undefined;
  } finally {
    closeSync(descriptor);
  }
}

/**
 * The shell scripts a commit could carry under the pathspecs, as
 * repo-relative paths, symlinks left out.
 */
export function shellScripts(root: string, ...pathspecs: string[]): string[] {
  return repoFiles(root, ...pathspecs).filter((path) => {
    const text = regularFileText(join(root, path));

    return text !== undefined && isShellScript(path, text);
  });
}
