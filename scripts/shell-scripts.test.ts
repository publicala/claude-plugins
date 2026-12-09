import { describe, expect, test } from "bun:test";
import { chmod, mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import { cwdGitEnvironment } from "./repo-files";
import { isShellScript, shellScripts } from "./shell-scripts";
import { tempRepo } from "./temp-repo";

describe("isShellScript", () => {
  test("takes a .sh file whatever its first line", () => {
    expect(isShellScript("hooks/store.sh", "# shellcheck shell=sh\n")).toBe(
      true,
    );
  });

  test("takes a file with no extension whose shebang runs sh, bash or zsh, directly or through env", () => {
    expect(
      [
        "#!/bin/sh\necho",
        "#!/usr/bin/env bash",
        "#!/bin/zsh -e",
        "#!/usr/bin/env -S bash -e",
        "#!/usr/bin/env bun",
        "#!/usr/bin/env node",
        "echo #!/bin/sh",
      ].map((text) => isShellScript("bin/run", text)),
    ).toEqual([true, true, true, true, false, false, false]);
  });

  test("leaves a file with another extension to its own tools", () => {
    expect(isShellScript("scripts/build.ts", "#!/bin/sh\n")).toBe(false);
  });
});

describe("shellScripts", () => {
  test("lists the shell scripts git would commit under the pathspecs, sorted, without symlinks", async () => {
    const root = await tempRepo({
      ".gitignore": "ignored.sh\n",
      "plugins/demo/hooks/run.sh": "echo run\n",
      "plugins/demo/bin/tool": "#!/usr/bin/env bash\necho tool\n",
      "plugins/demo/bin/notes": "Notes for the tool.\n",
      "plugins/demo/scripts/build.ts": "#!/usr/bin/env bun\n",
      "scripts/setup.sh": "echo setup\n",
      "ignored.sh": "echo ignored\n",
    });

    try {
      await symlink("run.sh", join(root, "plugins/demo/hooks/link.sh"));

      expect(shellScripts(root)).toEqual([
        "plugins/demo/bin/tool",
        "plugins/demo/hooks/run.sh",
        "scripts/setup.sh",
      ]);
      expect(shellScripts(root, "plugins")).toEqual([
        "plugins/demo/bin/tool",
        "plugins/demo/hooks/run.sh",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("leaves out a nested repository, which git lists as a directory", async () => {
    const root = await tempRepo({ "hooks/run.sh": "echo run\n" });

    try {
      await mkdir(join(root, "vendor/tool"), { recursive: true });
      Bun.spawnSync(["git", "init", "--quiet"], {
        cwd: join(root, "vendor/tool"),
        env: cwdGitEnvironment(),
      });

      expect(shellScripts(root)).toEqual(["hooks/run.sh"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.getuid?.() === 0)(
    "fails on a file it can't read",
    async () => {
      const root = await tempRepo({ "hooks/run.sh": "echo run\n" });

      try {
        await chmod(join(root, "hooks/run.sh"), 0o000);

        expect(() => shellScripts(root)).toThrow("permission denied");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
