import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  stageInstall,
  stageReadable,
  validateLinkTargets,
  writeClone,
} from "./marketplace-clone";
import { cwdGitEnvironment } from "./repo-files";
import { tempRepo } from "./temp-repo";

const NOT_IN_CLONE =
  "which resolves in this checkout but not in a marketplace clone: the link, or one on its way, is absolute or reaches a file git does not carry. Install would have no file to copy in its place. Link to a committed file with a relative path.";
const DOES_NOT_EXIST =
  "which does not exist, so install has no file to copy in its place. Restore the target or remove the link.";
const REPEATED =
  "Links that lead to the same directories repeat them in the copy: link to each directory once.";
const OMITTED =
  "a directory that holds the link or that install is already copying, so an install that copies links leaves the link out of plugins/demo. Link to the files the plugin needs.";
const STRANDED =
  "which install leaves out of plugins/demo, so the installed link leads nowhere. Link to a file install keeps.";

/**
 * A plugin with each kind of link install meets in a checkout and a clone
 * alike, and a shared directory whose own links install copies by the
 * same rules.
 */
async function sharingRepo(): Promise<string> {
  const root = realpathSync(
    await tempRepo({
      ".claude-plugin/marketplace.json": JSON.stringify({
        name: "acme-books",
        owner: { name: "Acme Books" },
        plugins: [
          { name: "demo", source: "./plugins/demo", description: "Prunes." },
        ],
      }),
      "plugins/demo/.claude-plugin/plugin.json": JSON.stringify({
        name: "demo",
        description: "Prunes.",
        author: { name: "Acme Books" },
      }),
      "shared/notes.md": "# Notes\n",
      "shared/hooks/hooks.json": "{}\n",
      "other/o.md": "# Other\n",
      "chain/a/a.md": "# A\n",
      "chain/a/sub/s.md": "# Sub\n",
      "chain/b/b.md": "# B\n",
      "plugins/demo/README.md": "# Demo\n",
      "plugins/demo/config.json": '{ "at": "root" }\n',
      "plugins/demo/sub/config.json": '{ "at": "sub" }\n',
      "plugins/demo/sub/deep/d.md": "# Deep\n",
      "plugins/demo/.in_use/state.md": "# State\n",
    }),
  );
  const link = (target: string, path: string) =>
    symlink(target, join(root, path));

  await mkdir(join(root, "plugins/demo/references"));
  await mkdir(join(root, "shared/hooks/inner"));
  await link("../notes.md", "shared/hooks/out.md");
  await link("..", "shared/hooks/inner/back");
  await link("..", "shared/hooks/up2");
  await link("../../other", "shared/hooks/other");
  await link("../shared/hooks", "other/back-to-hooks");
  await link("../../../shared/notes.md", "plugins/demo/references/notes.md");
  await link("../../shared/hooks", "plugins/demo/hooks");
  await link(".", "plugins/demo/loop");
  await link("README.md", "plugins/demo/guide.md");
  await link("../..", "plugins/demo/up");
  await link("..", "plugins/demo/parent");
  // A .. after a directory link leaves the link's target.
  await link("sub/deep", "plugins/demo/alias");
  await link("alias/../config.json", "plugins/demo/x.json");
  // Links that lead from one shared directory to the other and back.
  await link("../../b", "chain/a/sub/to-b");
  await link("../a", "chain/b/to-a");
  await link("../../chain/a/sub", "plugins/demo/chain");
  // Install leaves .in_use out, so a link into it leads nowhere there.
  await link(".in_use/state.md", "plugins/demo/state.md");
  // Claude Code reads a link in the bundle cache as a link.
  await mkdir(join(root, "plugins/demo/.mcpb-cache"));
  await link("../README.md", "plugins/demo/.mcpb-cache/readme.md");

  return root;
}

// Adds the links that lead nowhere, which the copy leaves out, and those
// that resolve in the checkout but not in a clone.
async function linkedRepo(outside: string): Promise<string> {
  const root = await sharingRepo();
  const link = (target: string, path: string) =>
    symlink(target, join(root, path));

  await writeFile(join(root, ".gitignore"), "ignored\nalias.md\n");
  await mkdir(join(root, "ignored"));
  await writeFile(join(root, "ignored/secret.md"), "# Secret\n");
  await mkdir(join(root, "shared/hooks/ignored"));
  await writeFile(join(root, "shared/hooks/ignored/local.json"), "{}\n");
  await writeFile(join(outside, "x.md"), "# X\n");
  await link("../gone.json", ".claude-plugin/missing.json");
  await link("gone.md", "shared/hooks/broken.md");
  await link("../../shared/gone.md", "plugins/demo/gone.md");
  await link("missing/../README.md", "plugins/demo/dotdot.md");
  await link("shared/notes.md", "alias.md");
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

// The plugin as stageInstall copies it.
function stagedPlugin(root: string, work: string): Record<string, string> {
  return tree(join(stageInstall(root, work).installed, "plugins/demo"));
}

describe("validateLinkTargets", () => {
  test("names each plugin symlink that fails once install copies the plugin from a clone", async () => {
    await withLinkedRepo(async (root, outside) => {
      expect(await validateLinkTargets(root)).toEqual([
        { file: "chain/a/sub/to-b", message: `links to ../../b, ${OMITTED}` },
        {
          file: "other/back-to-hooks",
          message: `links to ../shared/hooks, ${OMITTED}`,
        },
        {
          file: "plugins/demo/absolute.md",
          message: `links to ${join(root, "shared/notes.md")}, ${NOT_IN_CLONE}`,
        },
        {
          file: "plugins/demo/dotdot.md",
          message: `links to missing/../README.md, ${DOES_NOT_EXIST}`,
        },
        {
          file: "plugins/demo/gone.md",
          message: `links to ../../shared/gone.md, ${DOES_NOT_EXIST}`,
        },
        { file: "plugins/demo/loop", message: `links to ., ${OMITTED}` },
        {
          file: "plugins/demo/outside.md",
          message: `links to ${join(outside, "x.md")}, ${NOT_IN_CLONE}`,
        },
        { file: "plugins/demo/parent", message: `links to .., ${OMITTED}` },
        {
          file: "plugins/demo/secret.md",
          message: `links to ../../ignored/secret.md, ${NOT_IN_CLONE}`,
        },
        {
          file: "plugins/demo/state.md",
          message: `links to .in_use/state.md, ${STRANDED}`,
        },
        { file: "plugins/demo/up", message: `links to ../.., ${OMITTED}` },
        {
          file: "plugins/demo/via-alias.md",
          message: `links to ../../alias.md, ${NOT_IN_CLONE}`,
        },
        {
          file: "shared/hooks/broken.md",
          message: `links to gone.md, ${DOES_NOT_EXIST}`,
        },
        { file: "shared/hooks/inner/back", message: `links to .., ${OMITTED}` },
        { file: "shared/hooks/up2", message: `links to .., ${OMITTED}` },
      ]);
    });
  });

  test("names a link that leaves the repository and comes back in by the clone's name", async () => {
    const root = await tempRepo({
      "plugins/demo/README.md": "# Demo\n",
      "shared/notes.md": "# Notes\n",
    });

    try {
      await symlink(
        "../../../clone/shared/notes.md",
        join(root, "plugins/demo/notes.md"),
      );

      expect(await validateLinkTargets(root)).toEqual([
        {
          file: "plugins/demo/notes.md",
          message: `links to ../../../clone/shared/notes.md, ${DOES_NOT_EXIST}`,
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("names a link in a directory two plugin links share once", async () => {
    const root = await tempRepo({ "plugins/demo/README.md": "# Demo\n" });

    try {
      await mkdir(join(root, "shared"));
      await symlink("gone.md", join(root, "shared/broken.md"));
      await symlink("../../shared", join(root, "plugins/demo/one"));
      await symlink("../../shared", join(root, "plugins/demo/two"));

      expect(await validateLinkTargets(root)).toEqual([
        {
          file: "shared/broken.md",
          message: `links to gone.md, ${DOES_NOT_EXIST}`,
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("stageInstall and stageReadable", () => {
  test("copies what a clone holds, each plugin as install copies it, and as Claude Code reads it", async () => {
    await withLinkedRepo(async (root) => {
      const work = realpathSync(await mkdtemp(join(tmpdir(), "work-")));

      try {
        const staged = stageInstall(root, work);
        const { plugins, installed } = staged;
        const readable = stageReadable(staged, work);
        const plugin = {
          ".claude-plugin/plugin.json": readFileSync(
            join(root, "plugins/demo/.claude-plugin/plugin.json"),
            "utf8",
          ),
          "README.md": "# Demo\n",
          "chain/s.md": "# Sub\n",
          "chain/to-b/b.md": "# B\n",
          "chain/to-b/to-a/a.md": "# A\n",
          "chain/to-b/to-a/sub/s.md": "# Sub\n",
          "config.json": '{ "at": "root" }\n',
          "hooks/hooks.json": "{}\n",
          "hooks/other/o.md": "# Other\n",
          "hooks/out.md": "# Notes\n",
          "references/notes.md": "# Notes\n",
          "sub/config.json": '{ "at": "sub" }\n',
          "sub/deep/d.md": "# Deep\n",
        };

        expect(plugins).toEqual(["demo"]);
        expect(tree(join(installed, "plugins/demo"))).toEqual({
          ...plugin,
          ".mcpb-cache/readme.md": "-> ../README.md",
          alias: "-> sub/deep",
          "state.md": "-> .in_use/state.md",
          "guide.md": "-> README.md",
          "hooks/inner/back": "-> ..",
          loop: "-> .",
          "x.json": "-> sub/config.json",
        });
        expect(tree(readable)).toEqual({
          ".claude-plugin/marketplace.json": readFileSync(
            join(root, ".claude-plugin/marketplace.json"),
            "utf8",
          ),
          ...Object.fromEntries(
            Object.entries({
              ...plugin,
              ".mcpb-cache/readme.md": "-> ../README.md",
              "alias/d.md": "# Deep\n",
              "guide.md": "# Demo\n",
              "hooks/inner/back": "-> ..",
              loop: "-> .",
              "x.json": '{ "at": "sub" }\n',
            }).map(([path, text]) => [`plugins/demo/${path}`, text]),
          ),
        });
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    });
  });

  test("reads a marketplace whose .claude-plugin directory is a link", async () => {
    const root = await tempRepo({ "meta/marketplace.json": "{}\n" });
    const work = realpathSync(await mkdtemp(join(tmpdir(), "work-")));

    try {
      await symlink("meta", join(root, ".claude-plugin"));

      expect(tree(stageReadable(stageInstall(root, work), work))).toEqual({
        ".claude-plugin/marketplace.json": "{}\n",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  });

  test("keeps a link in the bundle cache, under any case, for the CLI to report", async () => {
    const root = await tempRepo({ "plugins/demo/README.md": "# Demo\n" });
    const work = realpathSync(await mkdtemp(join(tmpdir(), "work-")));

    try {
      const directories = [".MCPB-Cache", ".mcpb-cache. ", "notes"];

      await Promise.all(
        directories.map((directory) =>
          mkdir(join(root, "plugins/demo", directory)),
        ),
      );
      await Promise.all(
        directories.map((directory) =>
          symlink(
            "../README.md",
            join(root, "plugins/demo", directory, "readme.md"),
          ),
        ),
      );

      expect(tree(stageReadable(stageInstall(root, work), work))).toEqual({
        "plugins/demo/.MCPB-Cache/readme.md": "-> ../README.md",
        "plugins/demo/.mcpb-cache. /readme.md": "-> ../README.md",
        "plugins/demo/README.md": "# Demo\n",
        "plugins/demo/notes/readme.md": "# Demo\n",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  });

  test("stops the copy Claude Code reads at the path that passes a limit", async () => {
    const root = await tempRepo({ "plugins/demo/a/one.md": "# One\n" });
    const work = realpathSync(await mkdtemp(join(tmpdir(), "work-")));

    try {
      await mkdir(join(root, "plugins/demo/b"));
      await symlink("../a", join(root, "plugins/demo/b/first"));
      await symlink("../a", join(root, "plugins/demo/b/second"));

      expect(() =>
        stageReadable(stageInstall(root, work), work, {
          entries: 6,
          bytes: 1024,
        }),
      ).toThrow(
        `Copying the plugins as Claude Code reads them passed 6 paths at plugins/demo/b/second. ${REPEATED}`,
      );
      expect(() =>
        stageReadable(stageInstall(root, join(work, "bytes")), work, {
          entries: 100,
          bytes: 13,
        }),
      ).toThrow(
        `Copying the plugins as Claude Code reads them passed 13 bytes at plugins/demo/b/second/one.md. ${REPEATED}`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  });

  test("stops the install copy at the path that passes a limit", async () => {
    const root = await tempRepo({
      "plugins/demo/README.md": "# Demo\n",
      "shared/a.md": "# A\n",
      "shared/b.md": "# B\n",
    });
    const work = realpathSync(await mkdtemp(join(tmpdir(), "work-")));

    try {
      await Promise.all(
        ["first", "second", "third"].map((name) =>
          symlink("../../shared", join(root, "plugins/demo", name)),
        ),
      );

      // The clone holds 9 paths and 15 bytes, so the install copy stops.
      expect(() =>
        stageInstall(root, join(work, "paths"), { entries: 9, bytes: 1024 }),
      ).toThrow(
        `Copying the plugins as install copies them passed 9 paths at plugins/demo/third/b.md. ${REPEATED}`,
      );
      expect(() =>
        stageInstall(root, join(work, "bytes"), { entries: 100, bytes: 20 }),
      ).toThrow(
        `Copying the plugins as install copies them passed 20 bytes at plugins/demo/second/b.md. ${REPEATED}`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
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

  test("stops at the path that passes a limit", async () => {
    const root = await tempRepo({
      "a.md": "# A\n",
      "b.md": "# B\n",
      "c/d/e.md": "# E\n",
    });
    const clone = realpathSync(await mkdtemp(join(tmpdir(), "clone-")));
    const fix =
      "Add the files git need not carry, such as build output, to .gitignore.";

    try {
      expect(() =>
        writeClone(root, join(clone, "paths"), { entries: 2, bytes: 1024 }),
      ).toThrow(
        `Copying the files a commit would carry passed 2 paths at c/d. ${fix}`,
      );
      expect(() =>
        writeClone(root, join(clone, "bytes"), { entries: 10, bytes: 7 }),
      ).toThrow(
        `Copying the files a commit would carry passed 7 bytes at b.md. ${fix}`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(clone, { recursive: true, force: true });
    }
  });
});

// The real installer pins the copy rules. CI installs a pinned release
// (.github/scripts/install-claude-code.sh), so the test fails there
// without one, and runs wherever else claude is on PATH.
const realClaude = Bun.which("claude");
const requiresRealClaude = process.env["CI"] === "true";

describe.skipIf(realClaude === null && !requiresRealClaude)(
  "with the claude CLI",
  () => {
    test("copies a plugin as claude plugin install does", async () => {
      if (realClaude === null) {
        throw new Error(
          "CI runs this test with the claude CLI that ci.yml installs, and PATH holds none.",
        );
      }

      const root = await sharingRepo();
      const home = realpathSync(await mkdtemp(join(tmpdir(), "home-")));
      const claude = (...args: string[]): void => {
        const run = Bun.spawnSync([realClaude, "plugin", ...args], {
          env: {
            PATH: process.env["PATH"] ?? "",
            HOME: home,
            CLAUDE_CONFIG_DIR: join(home, "profile"),
          },
          stdin: "ignore",
        });

        if (!run.success) {
          throw new Error(
            `claude plugin ${args.join(" ")} failed: ${run.stderr.toString()}${run.stdout.toString()}`,
          );
        }
      };

      try {
        claude("marketplace", "add", root);
        claude("install", "demo@acme-books");

        const cache = join(home, "profile/plugins/cache/acme-books/demo");
        const [version] = readdirSync(cache);

        expect(stagedPlugin(root, join(home, "work"))).toEqual(
          tree(join(cache, version ?? "")),
        );
      } finally {
        await rm(root, { recursive: true, force: true });
        await rm(home, { recursive: true, force: true });
      }
    }, 60_000);
  },
);
