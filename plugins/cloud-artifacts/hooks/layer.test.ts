import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
} from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOOK = join(import.meta.dir, "layer.sh");
const TOKEN = "store-token";
const PACKAGE = "env-layer-ada";

type Release = { version: string; archive: Uint8Array };
type Files = Record<string, string | { content: string; executable: true }>;

type HookOutput = {
  hookSpecificOutput: {
    hookEventName: "SessionStart";
    additionalContext: string;
    reloadSkills: boolean;
  };
};

function isHookOutput(value: unknown): value is HookOutput {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const specific: unknown = Reflect.get(value, "hookSpecificOutput");

  return (
    typeof specific === "object" &&
    specific !== null &&
    Reflect.get(specific, "hookEventName") === "SessionStart" &&
    typeof Reflect.get(specific, "additionalContext") === "string" &&
    typeof Reflect.get(specific, "reloadSkills") === "boolean"
  );
}

function readHookOutput(output: string): {
  context: string;
  reloadsSkills: boolean;
} {
  if (output === "") {
    return { context: "", reloadsSkills: false };
  }

  const parsed: unknown = JSON.parse(output);

  if (!isHookOutput(parsed)) {
    throw new Error(`The hook printed unexpected output: ${output}`);
  }

  return {
    context: parsed.hookSpecificOutput.additionalContext,
    reloadsSkills: parsed.hookSpecificOutput.reloadSkills,
  };
}

const releases = new Map<string, Release>();
const requests: { path: string; authorization: string | null }[] = [];
const temporary: string[] = [];
let server: ReturnType<typeof Bun.serve>;

function platform(): string {
  const system = process.platform === "darwin" ? "macos" : "linux";
  const machine = process.arch === "arm64" ? "arm64" : "x86_64";

  return `${system}-${machine}`;
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      const authorization = request.headers.get("Authorization");
      requests.push({ path, authorization });

      if (authorization !== `Bearer ${TOKEN}`) {
        return Response.json({ error: "Missing token." }, { status: 401 });
      }

      const [, , packageName = "", version, file] = path.split("/");
      const release = releases.get(packageName);

      if (release === undefined) {
        return Response.json({ error: "No package." }, { status: 404 });
      }

      const name = `${packageName}-v${release.version}-${platform()}.tar.gz`;

      if (version === "latest") {
        return Response.json({
          package: packageName,
          version: release.version,
          files: [
            {
              name,
              platform: platform(),
              sha256: createHash("sha256")
                .update(release.archive)
                .digest("hex"),
              size: release.archive.byteLength,
            },
          ],
        });
      }

      return file === name
        ? new Response(release.archive)
        : Response.json({ error: "No file." }, { status: 404 });
    },
  });
});

afterAll(() => server.stop(true));

afterEach(async () => {
  releases.clear();
  requests.length = 0;
  await Promise.all(
    temporary
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "cloud-layers-"));
  temporary.push(path);

  return path;
}

async function publishLayer(
  version: string,
  manifest: object,
  files: Files,
): Promise<void> {
  const source = await temporaryDirectory();
  const all: Files = {
    "manifest.json": JSON.stringify({ package: PACKAGE, version, ...manifest }),
    ...files,
  };

  await Promise.all(
    Object.entries(all).map(async ([path, file]) => {
      const target = join(source, PACKAGE, path);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, typeof file === "string" ? file : file.content, {
        mode: typeof file === "string" ? 0o644 : 0o755,
      });
    }),
  );

  const archive = join(source, "layer.tar.gz");
  const tar = Bun.spawnSync(["tar", "-czf", archive, "-C", source, PACKAGE]);
  expect(tar.exitCode).toBe(0);
  releases.set(PACKAGE, { version, archive: readFileSync(archive) });
}

const fullManifest = {
  skills: ["repos/tools/.claude/skills"],
  plugins: [{ name: "notes", path: "plugins/notes" }],
  bin: [
    { name: "tools", run: "repos/tools/bin/tools" },
    { name: "tools-php", run: "repos/tools/tools.php", with: "php" },
  ],
  claude_md: "CLAUDE.md",
};

const fullFiles: Files = {
  "repos/tools/README.md": "# Tools\n",
  "repos/tools/.claude/skills/alpha/SKILL.md":
    "---\nname: alpha\n---\nRead ${CLAUDE_SKILL_DIR}/../../../README.md first.\n",
  "repos/tools/.claude/skills/beta/SKILL.md": "---\nname: beta\n---\nBeta.\n",
  "repos/tools/bin/tools": {
    content: '#!/bin/sh\necho "tools $*"\n',
    executable: true,
  },
  "repos/tools/tools.php": "<?php echo 'tools-php';\n",
  "plugins/notes/skills/jot/SKILL.md":
    "---\nname: jot\n---\nTemplates: ${CLAUDE_PLUGIN_ROOT}/templates. Here: ${CLAUDE_SKILL_DIR}.\n",
  "plugins/notes/commands/note.md":
    "Write a note with ${CLAUDE_PLUGIN_ROOT}/templates/note.md.\n",
  "plugins/notes/templates/note.md": "# Note\n",
  "CLAUDE.md": "Answer Acme Books questions in Spanish.\n",
};

async function homeFor(email: string | null): Promise<string> {
  const home = await temporaryDirectory();

  if (email !== null) {
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: email } }),
    );
  }

  return home;
}

async function runHookIn(
  home: string,
  environment: Record<string, string> = {},
) {
  const hook = Bun.spawn(["sh", HOOK], {
    stdout: "pipe",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      CLOUD_LAYERS: "1",
      CLOUD_ARTIFACTS_URL: `http://127.0.0.1:${server.port}/`,
      CLOUD_ARTIFACTS_TOKEN: TOKEN,
      ...environment,
    },
  });
  const output = await new Response(hook.stdout).text();

  return {
    home,
    exitCode: await hook.exited,
    ...readHookOutput(output),
    installed: (version: string) =>
      join(home, ".local/share/cloud-layers", PACKAGE, version),
    applied: (): Record<string, unknown> => {
      const parsed: unknown = JSON.parse(
        readFileSync(
          join(home, ".local/state/cloud-layers/applied.json"),
          "utf8",
        ),
      );

      if (typeof parsed !== "object" || parsed === null) {
        throw new Error("applied.json does not hold an object.");
      }

      return Object.fromEntries(Object.entries(parsed));
    },
  };
}

async function runHook(environment: Record<string, string> = {}) {
  return runHookIn(await homeFor("Ada@Acme-Books.example"), environment);
}

function run(command: string, environment: Record<string, string> = {}) {
  const child = Bun.spawnSync([command, "one", "two"], {
    env: { PATH: "/usr/bin:/bin", ...environment },
  });

  return child.stdout.toString().trim();
}

describe("layer.sh", () => {
  test("does nothing unless CLOUD_LAYERS is 1 and a store is set", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);

    const off = await runHook({ CLOUD_LAYERS: "" });
    const noStore = await runHook({ CLOUD_ARTIFACTS_URL: "" });

    expect([off.exitCode, noStore.exitCode]).toEqual([0, 0]);
    expect([off.context, noStore.context]).toEqual(["", ""]);
    expect(requests).toEqual([]);
    expect(existsSync(join(off.home, ".local/state/cloud-layers"))).toBe(false);
  });

  test("applies the account owner's layer", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);

    const session = await runHook();
    const layer = session.installed("1.0.0");
    const skills = join(session.home, ".claude/skills");

    expect(session.exitCode).toBe(0);
    expect(requests[0]).toEqual({
      path: `/v1/${PACKAGE}/latest`,
      authorization: `Bearer ${TOKEN}`,
    });
    expect(readlinkSync(join(skills, "alpha"))).toBe(
      join(layer, "repos/tools/.claude/skills/alpha"),
    );
    expect(readlinkSync(join(skills, "jot"))).toBe(
      join(layer, "plugins/notes/skills/jot"),
    );
    expect(readlinkSync(join(session.home, ".claude/commands/note.md"))).toBe(
      join(layer, "plugins/notes/commands/note.md"),
    );
    expect(readFileSync(join(skills, "alpha/SKILL.md"), "utf8")).toContain(
      `Read ${layer}/repos/tools/.claude/skills/alpha/../../../README.md first.`,
    );
    expect(readFileSync(join(skills, "jot/SKILL.md"), "utf8")).toContain(
      `Templates: ${layer}/plugins/notes/templates. Here: ${layer}/plugins/notes/skills/jot.`,
    );
    expect(
      readFileSync(join(session.home, ".claude/commands/note.md"), "utf8"),
    ).toBe(`Write a note with ${layer}/plugins/notes/templates/note.md.\n`);
    expect(session.reloadsSkills).toBe(true);
    expect(session.context).toContain(
      `cloud-layers: ${PACKAGE} 1.0.0 applied. Skills: 3. Commands: 1. Executables: 2`,
    );
    expect(session.context).toContain(
      `Instructions from ${PACKAGE}, the personal layer of ada@acme-books.example (version 1.0.0).`,
    );
    expect(session.context).toEndWith(
      "Answer Acme Books questions in Spanish.\n",
    );
    expect(session.applied()).toMatchObject({
      status: "applied",
      email: "ada@acme-books.example",
      id: "ada",
      package: PACKAGE,
      version: "1.0.0",
      directory: layer,
      skills: ["alpha", "beta", "jot"],
      commands: ["note.md"],
      executables: ["tools", "tools-php"],
      skipped: [],
    });
    expect(session.applied()["claude_md_characters"]).toBeGreaterThan(40);
  });

  test("writes commands that run the layer's files", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const session = await runHook();
    const bin = join(session.home, ".local/bin");
    const php = join(session.home, "fake-php");
    await writeFile(php, '#!/bin/sh\necho "php $*"\n');
    await chmod(php, 0o755);
    const layer = session.installed("1.0.0");

    expect(run(join(bin, "tools"))).toBe("tools one two");
    expect(run(join(bin, "tools-php"), { CLOUD_LAYERS_PHP: php })).toBe(
      `php ${layer}/repos/tools/tools.php one two`,
    );
  });

  test("a later session reuses the unpacked version and sends CLAUDE.md again", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const first = await runHook();
    requests.length = 0;

    const second = await runHookIn(first.home);

    expect(requests.map((request) => request.path)).toEqual([
      `/v1/${PACKAGE}/latest`,
    ]);
    expect(second.context).toContain("Answer Acme Books questions in Spanish.");
    expect(second.applied()).toMatchObject({
      skills: ["alpha", "beta", "jot"],
    });
  });

  test("an upgrade removes what the new version dropped", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const first = await runHook();
    await publishLayer(
      "1.1.0",
      { skills: ["repos/tools/.claude/skills/alpha"], bin: [] },
      {
        "repos/tools/README.md": "# Tools\n",
        "repos/tools/.claude/skills/alpha/SKILL.md": "---\nname: alpha\n---\n",
      },
    );

    const upgrade = await runHookIn(first.home);
    const home = upgrade.home;

    expect(readlinkSync(join(home, ".claude/skills/alpha"))).toBe(
      join(upgrade.installed("1.1.0"), "repos/tools/.claude/skills/alpha"),
    );
    expect(existsSync(join(home, ".claude/skills/beta"))).toBe(false);
    expect(existsSync(join(home, ".claude/skills/jot"))).toBe(false);
    expect(existsSync(join(home, ".claude/commands/note.md"))).toBe(false);
    expect(existsSync(join(home, ".local/bin/tools"))).toBe(false);
    expect(upgrade.reloadsSkills).toBe(true);
    expect(upgrade.context).not.toContain("Instructions from");
  });

  test("stays silent for an account without a published layer", async () => {
    const session = await runHook();

    expect(session.context).toBe("");
    expect(session.applied()).toMatchObject({
      status: "none",
      id: "ada",
      version: "",
    });
  });

  test("applies the installed version when the store cannot answer", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const first = await runHook();

    const offline = await runHookIn(first.home, {
      CLOUD_ARTIFACTS_URL: "http://127.0.0.1:9/",
    });

    expect(offline.context).toContain("Applied the installed version 1.0.0");
    expect(offline.context).toContain(
      "Answer Acme Books questions in Spanish.",
    );
    expect(offline.applied()).toMatchObject({
      status: "applied",
      version: "1.0.0",
    });
  });

  test("applies no layer to an account outside CLOUD_LAYERS_DOMAIN", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);

    const session = await runHook({ CLOUD_LAYERS_DOMAIN: "example.org" });

    expect(session.context).toBe("");
    expect(requests).toEqual([]);
    expect(session.applied()).toMatchObject({ status: "none", id: "" });
  });

  test("reads the account from CLAUDE_CONFIG_DIR", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const home = await homeFor(null);
    const config = await temporaryDirectory();
    await writeFile(
      join(config, ".claude.json"),
      JSON.stringify({
        oauthAccount: { emailAddress: "ada@acme-books.example" },
      }),
    );

    const session = await runHookIn(home, { CLAUDE_CONFIG_DIR: config });

    expect(session.applied()).toMatchObject({ status: "applied", id: "ada" });
  });

  test("reports an account it cannot name a layer for", async () => {
    const withoutEmail = await runHookIn(await homeFor(null));
    const dotted = await runHookIn(
      await homeFor("ada.lovelace@acme-books.example"),
    );

    expect(withoutEmail.context).toBe(
      "cloud-layers: the Claude account's email is not in .claude.json, so no layer was applied\n",
    );
    expect(dotted.context).toBe(
      "cloud-layers: the account's local part 'ada.lovelace' is not a layer name (lowercase letters, digits and hyphens), so no layer was applied\n",
    );
    expect(requests).toEqual([]);
  });

  test("leaves skills, commands and executables someone else put there", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const home = await homeFor("ada@acme-books.example");
    const elsewhere = await temporaryDirectory();
    await mkdir(join(home, ".claude/skills/alpha"), { recursive: true });
    symlinkSync(elsewhere, join(home, ".claude/skills/beta"));
    await mkdir(join(home, ".local/bin"), { recursive: true });
    await writeFile(join(home, ".local/bin/tools"), "#!/bin/sh\necho mine\n");

    const session = await runHookIn(home);

    expect(lstatSync(join(home, ".claude/skills/alpha")).isDirectory()).toBe(
      true,
    );
    expect(readlinkSync(join(home, ".claude/skills/beta"))).toBe(elsewhere);
    expect(readFileSync(join(home, ".local/bin/tools"), "utf8")).toBe(
      "#!/bin/sh\necho mine\n",
    );
    expect(session.context).toContain(
      `cloud-layers: ${PACKAGE}: ${home}/.claude/skills/alpha exists and is not a link, so the skill alpha was not linked`,
    );
    expect(session.context).toContain(
      `cloud-layers: ${PACKAGE}: ${home}/.claude/skills/beta links to another package, so the skill beta was not linked`,
    );
    expect(session.context).toContain(
      `cloud-layers: ${PACKAGE}: ${home}/.local/bin/tools exists and the layer did not write it, so the command tools was not written`,
    );
    expect(session.applied()).toMatchObject({
      skills: ["jot"],
      executables: ["tools-php"],
    });
  });

  test("refuses manifest paths outside the package", async () => {
    await publishLayer(
      "1.0.0",
      {
        skills: ["../../.ssh"],
        plugins: [{ name: "x", path: "/etc" }],
        bin: [{ name: "evil", run: "repos/../../../../bin/sh" }],
      },
      {},
    );

    const session = await runHook();

    expect(session.context).toContain(
      "the skills folder '../../.ssh' is not a folder of the package",
    );
    expect(session.context).toContain(
      "the plugin folder '/etc' is not a folder of the package",
    );
    expect(session.context).toContain(
      "the command evil runs 'repos/../../../../bin/sh', which is not a file of the package",
    );
    expect(existsSync(join(session.home, ".local/bin/evil"))).toBe(false);
  });

  test("puts the bin directory on the session's PATH", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const home = await homeFor("ada@acme-books.example");
    const environmentFile = join(home, "session.env");
    await writeFile(environmentFile, "");

    await runHookIn(home, { CLAUDE_ENV_FILE: environmentFile });

    expect(readFileSync(environmentFile, "utf8")).toBe(
      `export PATH="${home}/.local/bin:$PATH"\n`,
    );
  });
});
