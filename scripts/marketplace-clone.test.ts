import { describe, expect, test } from "bun:test";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  copyAsInstalled,
  validateLinkTargets,
  writeClone,
} from "./marketplace-clone";
import { tempRepo } from "./temp-repo";

const NOT_IN_CLONE =
  "which resolves in this checkout but not in a marketplace clone: the link, or one on its way, is absolute or reaches a file git does not carry. Install would have no file to copy in its place. Link to a committed file with a relative path.";

// A plugin with links to committed, ignored, missing and outside files.
async function linkedRepo(outside: string): Promise<string> {
  const root = realpathSync(
    await tempRepo({
      ".gitignore": "ignored\nalias.md\n",
      "shared/notes.md": "# Notes\n",
      "shared/hooks/hooks.json": "{}\n",
      "shared/hooks/ignored/local.json": "{}\n",
      "ignored/secret.md": "# Secret\n",
      "plugins/demo/README.md": "# Demo\n",
    }),
  );
  const link = (target: string, path: string) =>
    symlink(target, join(root, path));

  await writeFile(join(outside, "x.md"), "# X\n");
  await mkdir(join(root, "plugins/demo/references"));
  await link("shared/notes.md", "alias.md");
  await link("../../../shared/notes.md", "plugins/demo/references/notes.md");
  await link("../../shared/hooks", "plugins/demo/hooks");
  await link(".", "plugins/demo/loop");
  await link("../../shared/gone.md", "plugins/demo/gone.md");
  await link("../../ignored/secret.md", "plugins/demo/secret.md");
  await link("../../alias.md", "plugins/demo/via-alias.md");
  await link(join(root, "shared/notes.md"), "plugins/demo/absolute.md");
  await link(join(outside, "x.md"), "plugins/demo/outside.md");

  return root;
}

async function withLinkedRepo(
  use: (root: string, outside: string) => Promise<void>,
): Promise<void> {
  const outside = realpathSync(await mkdtemp(join(tmpdir(), "outside-")));
  const root = await linkedRepo(outside);

  try {
    await use(root, outside);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
}

// Every file under a directory, each with its text, a link as its target.
function tree(directory: string, prefix = ""): Record<string, string> {
  return Object.fromEntries(
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = join(directory, entry.name);
      const name = `${prefix}${entry.name}`;

      return entry.isDirectory()
        ? Object.entries(tree(path, `${name}/`))
        : [[name, readFileSync(path, "utf8")]];
    }),
  );
}

describe("validateLinkTargets", () => {
  test("names each plugin symlink a marketplace clone can't follow", async () => {
    await withLinkedRepo(async (root, outside) => {
      expect(await validateLinkTargets(root)).toEqual([
        {
          file: "plugins/demo/absolute.md",
          message: `links to ${join(root, "shared/notes.md")}, ${NOT_IN_CLONE}`,
        },
        {
          file: "plugins/demo/gone.md",
          message:
            "links to ../../shared/gone.md, which does not exist, so install has no file to copy in its place. Restore the target or remove the link.",
        },
        {
          file: "plugins/demo/outside.md",
          message: `links to ${join(outside, "x.md")}, ${NOT_IN_CLONE}`,
        },
        {
          file: "plugins/demo/secret.md",
          message: `links to ../../ignored/secret.md, ${NOT_IN_CLONE}`,
        },
        {
          file: "plugins/demo/via-alias.md",
          message: `links to ../../alias.md, ${NOT_IN_CLONE}`,
        },
      ]);
    });
  });
});

describe("copyAsInstalled", () => {
  test("copies what a clone holds, each link replaced by its target", async () => {
    await withLinkedRepo(async (root) => {
      const work = realpathSync(await mkdtemp(join(tmpdir(), "work-")));
      const clone = join(work, "clone");
      const installed = join(work, "installed");

      try {
        writeClone(root, clone);
        copyAsInstalled(clone, join(clone, "plugins"), installed);

        expect(
          lstatSync(join(clone, "plugins/demo/hooks")).isSymbolicLink(),
        ).toBe(true);
        expect(tree(installed)).toEqual({
          "demo/README.md": "# Demo\n",
          "demo/hooks/hooks.json": "{}\n",
          "demo/references/notes.md": "# Notes\n",
        });
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    });
  });
});
