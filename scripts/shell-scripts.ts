import { lstatSync, readFileSync } from "node:fs";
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

/**
 * The shell scripts a commit could carry under the pathspecs, as
 * repo-relative paths. A symlink is left out, since its target is checked
 * at its own path.
 */
export function shellScripts(root: string, ...pathspecs: string[]): string[] {
  return repoFiles(root, ...pathspecs).filter((path) => {
    const file = join(root, path);

    return (
      lstatSync(file).isFile() &&
      isShellScript(path, readFileSync(file, "utf8"))
    );
  });
}
