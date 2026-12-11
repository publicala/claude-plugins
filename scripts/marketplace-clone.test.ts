import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  stageInstall,
  validateLinkTargets,
  writeClone,
} from "./marketplace-clone";
import { cwdGitEnvironment } from "./repo-files";
import { tempRepo } from "./temp-repo";

const NOT_IN_CLONE =
  "which resolves in this checkout but not in a marketplace clone: the link, or one on its way, is absolute or reaches a file git does not carry. Install would have no file to copy in its place. Link to a committed file with a relative path.";
const ANCESTOR =
  "a directory that holds plugins/demo, and install leaves such a link out. Link to the files the plugin needs.";
const BREAKS =
  "and install copies the link as it is into plugins/demo, where it leads to no file inside the plugin. Point it at a committed file next to it or below it.";

// A plugin with each kind of link install meets, and a shared directory
// whose own links install copies as they are.
async function linkedRepo(outside: string): Promise<string> {
  const root = realpathSync(
    await tempRepo({
      ".gitignore": "ignored\nalias.md\n",
      ".claude-plugin/marketplace.json": "{}\n",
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
  await mkdir(join(root, "shared/hooks/inner"));
  await link("../gone.json", ".claude-plugin/missing.json");
  await link("shared/notes.md", "alias.md");
  await link("gone.md", "shared/hooks/broken.md");
  await link("../notes.md", "shared/hooks/out.md");
  await link("..", "shared/hooks/inner/back");
  await link("../../../shared/notes.md", "plugins/demo/references/notes.md");
  await link("../../shared/hooks", "plugins/demo/hooks");
  await link(".", "plugins/demo/loop");
  await link("README.md", "plugins/demo/guide.md");
  await link("../..", "plugins/demo/up");
  await link("..", "plugins/demo/parent");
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

// Every file under a directory with its text, and every link with where
// it points.
function tree(directory: string, prefix = ""): Record<string, string> {
  return Object.fromEntries(
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = join(directory, entry.name);
      const name = `${prefix}${entry.name}`;

      if (entry.isSymbolicLink()) {
        return [[name, `-> ${readlinkSync(path)}`]];
      }

      return entry.isDirectory()
        ? Object.entries(tree(path, `${name}/`))
        : [[name, readFileSync(path, "utf8")]];
    }),
  );
}

describe("validateLinkTargets", () => {
  test("names each plugin symlink that fails once install copies the plugin from a clone", async () => {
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
        { file: "plugins/demo/parent", message: `links to .., ${ANCESTOR}` },
        {
          file: "plugins/demo/secret.md",
          message: `links to ../../ignored/secret.md, ${NOT_IN_CLONE}`,
        },
        { file: "plugins/demo/up", message: `links to ../.., ${ANCESTOR}` },
        {
          file: "plugins/demo/via-alias.md",
          message: `links to ../../alias.md, ${NOT_IN_CLONE}`,
        },
        {
          file: "shared/hooks/broken.md",
          message: `links to gone.md, ${BREAKS}`,
        },
        {
          file: "shared/hooks/out.md",
          message: `links to ../notes.md, ${BREAKS}`,
        },
      ]);
    });
  });
});

describe("stageInstall", () => {
  test("copies what a clone holds, each plugin as install copies it and as Claude Code reads it", async () => {
    await withLinkedRepo(async (root) => {
      const work = realpathSync(await mkdtemp(join(tmpdir(), "work-")));

      try {
        const { plugins, installed, readable } = stageInstall(root, work);

        expect(plugins).toEqual(["demo"]);
        expect(tree(installed)).toEqual({
          "plugins/demo/README.md": "# Demo\n",
          "plugins/demo/guide.md": "-> README.md",
          "plugins/demo/hooks/broken.md": "-> gone.md",
          "plugins/demo/hooks/hooks.json": "{}\n",
          "plugins/demo/hooks/inner/back": "-> ..",
          "plugins/demo/hooks/out.md": "-> ../notes.md",
          "plugins/demo/loop": "-> .",
          "plugins/demo/references/notes.md": "# Notes\n",
        });
        expect(tree(readable)).toEqual({
          ".claude-plugin/marketplace.json": "{}\n",
          "plugins/demo/README.md": "# Demo\n",
          "plugins/demo/guide.md": "# Demo\n",
          "plugins/demo/hooks/hooks.json": "{}\n",
          "plugins/demo/references/notes.md": "# Notes\n",
        });
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    });
  });
});

describe("writeClone", () => {
  test("writes the files of a directory that replaced a tracked file", async () => {
    const root = await tempRepo({ "notes.md": "# Notes\n" });
    const clone = realpathSync(await mkdtemp(join(tmpdir(), "clone-")));

    try {
      Bun.spawnSync(["git", "add", "notes.md"], {
        cwd: root,
        env: cwdGitEnvironment(),
      });
      await rm(join(root, "notes.md"));
      await mkdir(join(root, "notes.md"));
      await writeFile(join(root, "notes.md/index.md"), "# Index\n");

      expect(writeClone(root, clone)).toEqual([
        "notes.md",
        "notes.md/index.md",
      ]);
      expect(tree(clone)).toEqual({ "notes.md/index.md": "# Index\n" });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(clone, { recursive: true, force: true });
    }
  });
});
