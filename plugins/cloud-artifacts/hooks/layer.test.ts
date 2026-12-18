import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
} from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import hooks from "./hooks.json";
import { hasTimeout, writeFakeClaude } from "./test-tools";

// A test runs the hook several times as a subprocess, with curl and tar.
setDefaultTimeout(20_000);

const HOOK = join(import.meta.dir, "layer.sh");
const TOKEN = "store-token";
const PACKAGE = "env-layer-ada";
const DOMAIN = "acme-books.example";

type Release = { version: string; archive: Uint8Array };
type Files = Record<
  string,
  string | { content: string; executable: true } | { symlink: string }
>;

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
const missingArchives = new Set<string>();
const latestOverrides = new Map<string, () => Response | undefined>();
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
      if (version === "latest") {
        const override = latestOverrides.get(packageName)?.();
        if (override !== undefined) {
          return override;
        }
      }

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

      return file === name && !missingArchives.has(packageName)
        ? new Response(release.archive)
        : Response.json({ error: "No file." }, { status: 404 });
    },
  });
});

afterAll(() => server.stop(true));

afterEach(async () => {
  releases.clear();
  missingArchives.clear();
  latestOverrides.clear();
  requests.length = 0;
  await Promise.all(
    temporary
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

// Reads through one descriptor, so the content and the mode come from the same file.
function fileState(path: string): { content: string; mode: number } {
  const descriptor = openSync(path, "r");

  try {
    return {
      content: readFileSync(descriptor, "utf8"),
      mode: fstatSync(descriptor).mode,
    };
  } finally {
    closeSync(descriptor);
  }
}

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "cloud-layers-"));
  temporary.push(path);

  return path;
}

async function publishLayer(
  version: string,
  manifest: object,
  files: Files,
  packageName = PACKAGE,
): Promise<void> {
  await publishPackage(packageName, version, {
    "manifest.json": JSON.stringify({
      package: packageName,
      version,
      ...manifest,
    }),
    ...files,
  });
}

async function publishPackage(
  packageName: string,
  version: string,
  files: Files,
): Promise<void> {
  const source = await temporaryDirectory();

  await Promise.all(
    Object.entries(files).map(async ([path, file]) => {
      const target = join(source, packageName, path);
      await mkdir(join(target, ".."), { recursive: true });
      if (typeof file === "object" && "symlink" in file) {
        symlinkSync(file.symlink, target);
      } else {
        await writeFile(
          target,
          typeof file === "string" ? file : file.content,
          {
            mode: typeof file === "string" ? 0o644 : 0o755,
          },
        );
      }
    }),
  );

  const archive = join(source, "layer.tar.gz");
  const tar = Bun.spawnSync([
    "tar",
    "-czf",
    archive,
    "-C",
    source,
    packageName,
  ]);
  expect(tar.exitCode).toBe(0);
  releases.set(packageName, { version, archive: readFileSync(archive) });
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

// A command of the plugin tools that the plugin tools/commands/team also holds.
const teamCommand = "tools/commands/team/commands/run.md";

// A skill whose SKILL.md the hook copies to fill in its directory.
function expandedSkill(name: string): Files {
  return {
    [`repos/tools/.claude/skills/${name}/SKILL.md`]:
      "---\nname: alpha\n---\nRead ${CLAUDE_SKILL_DIR}/notes.md.\n",
  };
}

async function homeFor(email: string | null): Promise<string> {
  const home = await temporaryDirectory();

  if (email !== null) {
    await writeAccount(home, email);
  }

  return home;
}

async function writeAccount(directory: string, email: string): Promise<void> {
  await writeFile(
    join(directory, ".claude.json"),
    JSON.stringify({ oauthAccount: { emailAddress: email } }),
  );
}

async function runHookIn(
  home: string,
  environment: Record<string, string> = {},
  command = ["sh", HOOK],
  input = "",
) {
  const hook = Bun.spawn(command, {
    stdin: new TextEncoder().encode(input),
    stdout: "pipe",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      CLOUD_LAYERS: "1",
      CLOUD_LAYERS_DOMAIN: DOMAIN,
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

function sessionStartCommand(script: string): string {
  const command = hooks.hooks.SessionStart.flatMap((entry) => entry.hooks).find(
    (hook) => hook.command.endsWith(`/hooks/${script}"`),
  )?.command;

  if (command === undefined) {
    throw new Error(`hooks.json has no SessionStart command for ${script}.`);
  }

  return command;
}

// Sources the file the way a session does, with a USER the file must not read.
function pathAfterSourcing(environmentFile: string): string {
  return Bun.spawnSync(
    ["sh", "-c", '. "$1" && printf %s "$PATH"', "sh", environmentFile],
    { env: { PATH: "/usr/bin:/bin", USER: "someone-else" } },
  ).stdout.toString();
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
    expect(lstatSync(join(skills, "alpha")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(skills, "jot")).isSymbolicLink()).toBe(true);
    expect(
      lstatSync(
        join(session.home, ".claude/commands/note.md"),
      ).isSymbolicLink(),
    ).toBe(true);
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

  test.skipIf(!hasTimeout())(
    "runs the boot script after the layer applies when both SessionStart entries start together",
    async () => {
      await publishLayer(
        "1.0.0",
        { ...fullManifest, boot: "boot.sh" },
        {
          ...fullFiles,
          "boot.sh": {
            content:
              '#!/usr/bin/env bash\nset -euo pipefail\n\ntest -L "$HOME/.claude/skills/alpha"\necho "$LAYER_VERSION" > "$HOME/booted"\n',
            executable: true,
          },
        },
      );
      const home = await homeFor(`ada@${DOMAIN}`);
      const plugin = { CLAUDE_PLUGIN_ROOT: join(import.meta.dir, "..") };

      const input = JSON.stringify({ session_id: "session-1" });

      const [session, boot] = await Promise.all(
        ["session-start.sh", "layer-boot.sh"].map((script) =>
          runHookIn(
            home,
            plugin,
            ["sh", "-c", sessionStartCommand(script)],
            input,
          ),
        ),
      );

      expect(session?.applied()).toMatchObject({
        boot: join(session?.installed("1.0.0") ?? "", "boot.sh"),
        session_id: "session-1",
      });
      expect(JSON.stringify(session?.applied())).toMatch(
        /"started_at":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ"/,
      );
      expect(boot?.exitCode).toBe(0);
      expect(readFileSync(join(home, "booted"), "utf8")).toBe("1.0.0\n");
    },
  );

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

  test("quotes apostrophes in executable and PHP wrapper paths", async () => {
    const script = "repos/tools/bin/ada's notes";
    await publishLayer(
      "1.0.0",
      {
        bin: [
          { name: "tools", run: script },
          { name: "tools-php", run: "repos/tools/tools.php", with: "php" },
        ],
      },
      {
        [script]: { content: '#!/bin/sh\necho "tools $*"\n', executable: true },
        "repos/tools/tools.php": "<?php echo 'tools-php';\n",
      },
    );
    const home = join(await temporaryDirectory(), "Ada's home");
    await mkdir(home);
    await writeAccount(home, `ada@${DOMAIN}`);
    const php = join(home, "fake-php");
    await writeFile(php, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });

    const session = await runHookIn(home);
    const bin = join(home, ".local/bin");

    expect(run(join(bin, "tools"))).toBe("tools one two");
    expect(run(join(bin, "tools-php"), { CLOUD_LAYERS_PHP: php })).toBe(
      `${session.installed("1.0.0")}/repos/tools/tools.php\none\ntwo`,
    );
  });

  test("leaves an existing wrapper .new sibling intact", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    const bin = join(home, ".local/bin");
    const sibling = join(bin, "tools.new");
    await mkdir(bin, { recursive: true });
    await writeFile(sibling, "Keep this file.\n", { mode: 0o640 });
    const before = fileState(sibling);

    await runHookIn(home);

    expect(run(join(bin, "tools"))).toBe("tools one two");
    expect(fileState(sibling)).toEqual(before);
  });

  test.each(["fresh", "reused"])(
    "gives shared executables priority and combines hook output in a %s home",
    async (homeType) => {
      const shared = "shared-tools";
      await publishPackage(shared, "1.0.0", {
        "bin/tools": { content: "#!/bin/sh\necho shared\n", executable: true },
      });
      await publishLayer("1.0.0", fullManifest, fullFiles);
      const home = await homeFor(`ada@${DOMAIN}`);
      if (homeType === "reused") {
        await runHookIn(home);
        expect(run(join(home, ".local/bin/tools"))).toBe("tools one two");
        requests.length = 0;
      }
      const command = sessionStartCommand("session-start.sh");

      const session = await runHookIn(
        home,
        {
          CLAUDE_PLUGIN_ROOT: join(import.meta.dir, ".."),
          CLOUD_ARTIFACTS_PACKAGES: shared,
        },
        ["sh", "-c", command],
      );

      expect(session.exitCode).toBe(0);
      expect(requests.map((request) => request.path)).toEqual([
        `/v1/${shared}/latest`,
        `/v1/${shared}/1.0.0/${shared}-v1.0.0-${platform()}.tar.gz`,
        `/v1/${PACKAGE}/latest`,
        ...(homeType === "fresh"
          ? [`/v1/${PACKAGE}/1.0.0/${PACKAGE}-v1.0.0-${platform()}.tar.gz`]
          : []),
      ]);
      expect(run(join(home, ".local/bin/tools"))).toBe("shared");
      expect(session.context).toStartWith(
        `cloud-artifacts: ${shared} 1.0.0 installed`,
      );
      const [, layerReport] = session.context.split("\n");
      expect(layerReport).toStartWith(`cloud-layers: ${PACKAGE}: `);
      expect(layerReport).toEndWith("so the command tools was not written");
      expect(session.context).toContain("\n\nInstructions from");
      expect(session.context).toEndWith(
        "Answer Acme Books questions in Spanish.",
      );
      expect(session.reloadsSkills).toBe(true);
      expect(session.applied()["executables"]).toEqual(["tools-php"]);
    },
  );

  test.each(["\n\n", null])(
    "omits empty SessionStart context and keeps the skill reload (%j)",
    async (emptyContext) => {
      const directory = await temporaryDirectory();
      const sessionStart = join(directory, "session-start.sh");
      const sharedContext = "Shared package ready.\n\n";
      await Promise.all([
        copyFile(join(import.meta.dir, "session-start.sh"), sessionStart),
        writeFile(
          join(directory, "install.sh"),
          'printf "%s\\n" "$SHARED_OUTPUT"\n',
        ),
        writeFile(
          join(directory, "layer.sh"),
          'printf "%s\\n" "$LAYER_OUTPUT"\n',
        ),
      ]);

      const session = await runHookIn(
        directory,
        {
          SHARED_OUTPUT: JSON.stringify({
            hookSpecificOutput: {
              additionalContext: sharedContext,
              reloadSkills: false,
            },
          }),
          LAYER_OUTPUT: JSON.stringify({
            hookSpecificOutput: {
              additionalContext: emptyContext,
              reloadSkills: true,
            },
          }),
        },
        ["sh", sessionStart],
      );

      expect(session.context).toBe("Shared package ready.");
      expect(session.reloadsSkills).toBe(true);
    },
  );

  test("gives both installs one deadline 10 seconds inside the hook's timeout", async () => {
    const directory = await temporaryDirectory();
    const sessionStart = join(directory, "session-start.sh");
    const stub =
      'printf \'{"hookSpecificOutput":{"additionalContext":"%s %s"}}\\n\' "${0##*/}" "$CLOUD_ARTIFACTS_DEADLINE"\n';
    await Promise.all([
      copyFile(join(import.meta.dir, "session-start.sh"), sessionStart),
      writeFile(join(directory, "install.sh"), stub),
      writeFile(join(directory, "layer.sh"), stub),
    ]);
    const hookSeconds = Number(
      /^hook_seconds=(\d+)$/m.exec(readFileSync(sessionStart, "utf8"))?.[1],
    );
    const started = Math.floor(Date.now() / 1000);

    const session = await runHookIn(directory, {}, ["sh", sessionStart]);
    const [install, layer] = session.context
      .split("\n")
      .map((line) => line.split(" "));

    expect(
      hooks.hooks.SessionStart.flatMap((entry) => entry.hooks).find((hook) =>
        hook.command.endsWith('/hooks/session-start.sh"'),
      )?.timeout,
    ).toBe(hookSeconds);
    expect(install?.[0]).toBe("install.sh");
    expect(layer?.[0]).toBe("layer.sh");
    expect(install?.[1]).toBe(layer?.[1]);
    expect(Number(layer?.[1]) - started).toBeGreaterThanOrEqual(
      hookSeconds - 10,
    );
    expect(Number(layer?.[1]) - started).toBeLessThanOrEqual(hookSeconds - 9);
  });

  test("stops the layer download at the session start deadline", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);

    const session = await runHook({
      CLOUD_ARTIFACTS_DEADLINE: String(Math.floor(Date.now() / 1000)),
    });

    expect(requests).toEqual([]);
    expect(session.context).toBe(
      `cloud-layers: ${PACKAGE}: unable to read the latest release from the store: the install ran out of its time budget\n`,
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

  test("records the run when CLAUDE.md is too large for a command argument", async () => {
    // Past Linux's 128 KiB limit for one argument and macOS's 1 MiB for all of them.
    const instructions = "Answer Acme Books questions in Spanish.\n".repeat(
      60_000,
    );
    await publishLayer("1.0.0", fullManifest, {
      ...fullFiles,
      "CLAUDE.md": instructions,
    });

    const session = await runHook();

    expect(session.context).toEndWith(instructions);
    expect(session.applied()).toMatchObject({
      status: "applied",
      version: "1.0.0",
    });
    expect(session.applied()["claude_md_characters"]).toBeGreaterThan(
      instructions.length,
    );
  });

  test("names a skill folder written with a trailing slash by its last component", async () => {
    await publishLayer(
      "1.0.0",
      {
        skills: [
          "repos/tools/.claude/skills/alpha/",
          "repos/tools/.claude/skills/beta/.",
        ],
      },
      fullFiles,
    );

    const first = await runHook();
    const second = await runHookIn(first.home);

    for (const session of [first, second]) {
      expect(session.applied()).toMatchObject({
        skills: ["alpha", "beta"],
        skipped: [],
      });
    }
    for (const skill of ["alpha", "beta"]) {
      expect(
        lstatSync(join(second.home, ".claude/skills", skill)).isSymbolicLink(),
      ).toBe(true);
    }
  });

  test("keeps an earlier entry when the new version cannot link it", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const first = await runHook();
    const skills = join(first.home, ".claude/skills");
    const earlierAlpha = readlinkSync(join(skills, "alpha"));
    const earlierNote = readlinkSync(
      join(first.home, ".claude/commands/note.md"),
    );
    await publishLayer("2.0.0", fullManifest, fullFiles);
    // A file where the expanded copies go makes every expansion fail.
    await writeFile(
      join(first.home, ".local/share/cloud-layers/.expanded", PACKAGE, "2.0.0"),
      "",
    );

    const upgrade = await runHookIn(first.home);

    expect(readlinkSync(join(skills, "alpha"))).toBe(earlierAlpha);
    expect(readlinkSync(join(first.home, ".claude/commands/note.md"))).toBe(
      earlierNote,
    );
    expect(readlinkSync(join(skills, "beta"))).toBe(
      join(upgrade.installed("2.0.0"), "repos/tools/.claude/skills/beta"),
    );
    expect(upgrade.applied()).toMatchObject({
      status: "applied",
      version: "2.0.0",
      skills: ["beta"],
      commands: [],
      skipped: [
        "unable to link the skill alpha, so its earlier version stays",
        "unable to link the skill jot, so its earlier version stays",
        "unable to link the command note.md, so its earlier version stays",
      ],
    });
  });

  test("removes a dropped command that links the same file as a kept one", async () => {
    await publishLayer(
      "1.0.0",
      { plugins: [{ path: "tools" }, { path: "tools/commands/team" }] },
      { [teamCommand]: "Run the team task.\n" },
    );
    const first = await runHook();
    const commands = join(first.home, ".claude/commands");
    const earlier = readlinkSync(join(commands, "team/commands/run.md"));
    expect(readlinkSync(join(commands, "run.md"))).toBe(earlier);
    await publishLayer(
      "2.0.0",
      { plugins: [{ path: "tools" }] },
      { [teamCommand]: "Read ${CLAUDE_PLUGIN_ROOT}/notes.md.\n" },
    );
    const expanded = join(first.home, ".local/share/cloud-layers/.expanded");
    await mkdir(join(expanded, PACKAGE), { recursive: true });
    await writeFile(join(expanded, PACKAGE, "2.0.0"), "");

    await runHookIn(first.home);

    expect({
      kept: readlinkSync(join(commands, "team/commands/run.md")),
      dropped: existsSync(join(commands, "run.md")),
    }).toEqual({ kept: earlier, dropped: false });
  });

  test("keeps an earlier entry renamed only in case when the new version cannot link it", async () => {
    const manifest = { skills: ["repos/tools/.claude/skills"] };
    await publishLayer("1.0.0", manifest, expandedSkill("Alpha"));
    const first = await runHook();
    const skills = join(first.home, ".claude/skills");
    const earlier = readlinkSync(join(skills, "Alpha"));
    const caseInsensitive = existsSync(join(skills, "ALPHA"));
    await publishLayer("2.0.0", manifest, expandedSkill("alpha"));
    await writeFile(
      join(first.home, ".local/share/cloud-layers/.expanded", PACKAGE, "2.0.0"),
      "",
    );

    const upgrade = await runHookIn(first.home);

    expect({
      earlierLink: existsSync(join(skills, "Alpha"))
        ? readlinkSync(join(skills, "Alpha"))
        : null,
      skipped: upgrade.applied()["skipped"],
    }).toEqual(
      caseInsensitive
        ? {
            earlierLink: earlier,
            skipped: [
              "unable to link the skill alpha, so its earlier version stays",
            ],
          }
        : { earlierLink: null, skipped: ["unable to link the skill alpha"] },
    );
  });

  test("reports a link it cannot write without claiming an earlier version", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await mkdir(join(home, ".claude"));
    await writeFile(join(home, ".claude/skills"), "");

    const session = await runHookIn(home);

    expect(session.applied()).toMatchObject({
      status: "applied",
      skills: [],
      commands: ["note.md"],
      skipped: [
        "unable to link the skill alpha",
        "unable to link the skill beta",
        "unable to link the skill jot",
      ],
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

  test("reports that the account has no published layer", async () => {
    const session = await runHook();

    const reason = `cloud-layers: ${PACKAGE} has no published release, so no layer was applied`;
    expect(session.context).toBe(`${reason}\n`);
    expect(session.reloadsSkills).toBe(false);
    expect(session.applied()).toMatchObject({
      status: "none",
      id: "ada",
      version: "",
      report: [reason],
    });
  });

  test("replaces another account's layer entries and removes them after a latest lookup returns 404", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const { home } = await runHook();
    const alpha = join(home, ".claude/skills/alpha");
    const beta = join(home, ".claude/skills/beta");
    const note = join(home, ".claude/commands/note.md");
    const tools = join(home, ".local/bin/tools");
    const php = join(home, ".local/bin/tools-php");
    const personal = join(home, ".claude/commands/personal.md");
    await writeFile(personal, "Keep this command.\n");
    symlinkSync(personal, join(home, ".claude/commands/personal-link.md"));
    await writeFile(
      join(home, ".local/bin/personal"),
      "#!/bin/sh\necho personal\n",
    );
    const grace = "env-layer-grace";
    await publishLayer(
      "1.0.0",
      {
        skills: ["skills/alpha"],
        plugins: [{ name: "notes", path: "notes" }],
        bin: [{ name: "tools", run: "bin/tools" }],
      },
      {
        "skills/alpha/SKILL.md": "# Grace's skill\n",
        "notes/commands/note.md": "# Grace's command\n",
        "bin/tools": { content: "#!/bin/sh\necho grace\n", executable: true },
      },
      grace,
    );
    await writeAccount(home, `grace@${DOMAIN}`);

    const switched = await runHookIn(home);

    expect(switched.applied()).toMatchObject({
      status: "applied",
      package: grace,
      skills: ["alpha"],
      commands: ["note.md"],
      executables: ["tools"],
      skipped: [],
    });
    expect(readFileSync(join(alpha, "SKILL.md"), "utf8")).toBe(
      "# Grace's skill\n",
    );
    expect(readFileSync(note, "utf8")).toBe("# Grace's command\n");
    expect(run(tools)).toBe("grace");
    expect(existsSync(beta)).toBe(false);
    expect(existsSync(php)).toBe(false);

    releases.delete(grace);
    const unpublished = await runHookIn(home);

    expect(unpublished.applied()).toMatchObject({
      status: "none",
      package: grace,
    });
    expect(unpublished.context).toBe(
      `cloud-layers: ${grace} has no published release, so no layer was applied\n`,
    );
    expect(unpublished.reloadsSkills).toBe(true);
    expect([alpha, note, tools].map((path) => existsSync(path))).toEqual([
      false,
      false,
      false,
    ]);
    expect(readFileSync(personal, "utf8")).toBe("Keep this command.\n");
    expect(readlinkSync(join(home, ".claude/commands/personal-link.md"))).toBe(
      personal,
    );
    expect(readFileSync(join(home, ".local/bin/personal"), "utf8")).toContain(
      "echo personal",
    );
  });

  test.each(["store outage", "invalid manifest"])(
    "removes the previous account's entries when the new account encounters a %s",
    async (failure) => {
      await publishLayer("1.0.0", fullManifest, fullFiles);
      const { home } = await runHook();
      const formerEntries = [
        join(home, ".claude/skills/alpha"),
        join(home, ".claude/commands/note.md"),
        join(home, ".local/bin/tools"),
      ];
      expect(formerEntries.every((path) => existsSync(path))).toBe(true);
      const personal = join(home, ".claude/commands/personal.md");
      await writeFile(personal, "# Keep my command\n");
      await writeAccount(home, `grace@${DOMAIN}`);
      const grace = "env-layer-grace";
      await publishLayer("1.0.0", { skills: false }, {}, grace);
      let entriesAtLookup: string[] | undefined;
      latestOverrides.set(grace, () => {
        entriesAtLookup = formerEntries.filter((path) => existsSync(path));
        if (failure === "store outage") {
          return Response.json(
            { error: "Store unavailable." },
            { status: 503 },
          );
        }
        return undefined;
      });

      const session = await runHookIn(home);

      expect(entriesAtLookup).toEqual([]);
      expect(session.applied()).toMatchObject({
        status: "failed",
        email: `grace@${DOMAIN}`,
        skills: [],
        commands: [],
        executables: [],
      });
      expect(session.context).toContain(
        failure === "store outage"
          ? "unable to read the latest release"
          : "invalid skills",
      );
      expect(session.reloadsSkills).toBe(true);
      expect(formerEntries.some((path) => existsSync(path))).toBe(false);
      expect(readFileSync(personal, "utf8")).toBe("# Keep my command\n");
    },
  );

  test.each(["CLOUD_LAYERS", "CLOUD_ARTIFACTS_URL"])(
    "removes recorded layer entries and reloads skills when %s is unset",
    async (variable) => {
      await publishLayer("1.0.0", fullManifest, fullFiles);
      const { home } = await runHook();
      const personal = join(home, ".local/bin/personal");
      await writeFile(personal, "#!/bin/sh\necho personal\n");
      requests.length = 0;

      const session = await runHookIn(home, { [variable]: "" });

      expect(requests).toEqual([]);
      expect(session.applied()).toMatchObject({
        status: "disabled",
        email: `ada@${DOMAIN}`,
        skills: [],
        commands: [],
        executables: [],
      });
      expect(session.context).toContain(variable);
      expect(session.reloadsSkills).toBe(true);
      expect(existsSync(join(home, ".claude/skills/alpha"))).toBe(false);
      expect(existsSync(join(home, ".claude/commands/note.md"))).toBe(false);
      expect(existsSync(join(home, ".local/bin/tools"))).toBe(false);
      expect(readFileSync(personal, "utf8")).toContain("echo personal");
    },
  );

  test("reports a 503 and the installed fallback on one line", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const first = await runHook();

    latestOverrides.set(PACKAGE, () =>
      Response.json({ error: "Store unavailable." }, { status: 503 }),
    );

    const offline = await runHookIn(first.home);
    const [report] = offline.context.split("\n");

    expect(report).toMatch(
      /^cloud-layers: env-layer-ada: unable to read the latest release from the store: curl: .*503, so the hook applied the installed version 1\.0\.0$/,
    );
    expect(offline.context).toContain(
      "Answer Acme Books questions in Spanish.",
    );
    expect(offline.applied()).toMatchObject({
      status: "applied",
      version: "1.0.0",
      report: [report],
    });
  });

  test.each([
    {
      failure: "curl explains an error over several lines",
      output: [
        "printf 'curl: (60) SSL certificate problem: unable to get local issuer certificate\\nMore details here: https://curl.se/docs/sslcerts.html\\n\\ncurl failed to verify the legitimacy of the server.\\n' >&2",
      ],
      diagnostic:
        "curl: (60) SSL certificate problem: unable to get local issuer certificate",
    },
    {
      failure: "the response stops after part of its body",
      output: [
        'printf \'{\\n  "package": "env-layer-ada",\\n\'',
        "printf 'curl: (18) transfer closed with outstanding read data remaining\\n' >&2",
      ],
      diagnostic:
        "curl: (18) transfer closed with outstanding read data remaining",
    },
    {
      failure: "the response stops inside a multibyte character",
      output: [
        'printf \'{\\n  "name": "Se\\303\'',
        "printf 'curl: (18) transfer closed with outstanding read data remaining\\n' >&2",
      ],
      diagnostic:
        "curl: (18) transfer closed with outstanding read data remaining",
    },
  ])(
    "keeps the fallback report on one line when $failure",
    async ({ output, diagnostic }) => {
      await publishLayer("1.0.0", fullManifest, fullFiles);
      const first = await runHook();
      const tools = await temporaryDirectory();
      await writeFile(
        join(tools, "curl"),
        ["#!/bin/sh", ...output, "printf '\\n000'", "exit 60", ""].join("\n"),
        { mode: 0o755 },
      );

      const offline = await runHookIn(first.home, {
        PATH: `${tools}:${process.env["PATH"] ?? ""}`,
        LC_ALL: "en_US.UTF-8",
      });
      const [report] = offline.context.split("\n");

      expect(report).toBe(
        `cloud-layers: env-layer-ada: unable to read the latest release from the store: ${diagnostic}, so the hook applied the installed version 1.0.0`,
      );
      expect(offline.applied()).toMatchObject({
        status: "applied",
        version: "1.0.0",
        report: [report],
      });
    },
  );

  test("uses the cached layer when the release archive returns 404", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const first = await runHook();
    await publishLayer("2.0.0", {}, {});
    missingArchives.add(PACKAGE);
    requests.length = 0;

    const fallback = await runHookIn(first.home);

    expect(requests.map((request) => request.path)).toEqual([
      `/v1/${PACKAGE}/latest`,
      `/v1/${PACKAGE}/2.0.0/${PACKAGE}-v2.0.0-${platform()}.tar.gz`,
    ]);
    expect(fallback.context).toContain("applied the installed version 1.0.0");
    expect(fallback.context).toContain(
      "Answer Acme Books questions in Spanish.",
    );
    expect(fallback.applied()).toMatchObject({
      status: "applied",
      version: "1.0.0",
    });
    expect(run(join(first.home, ".local/bin/tools"))).toBe("tools one two");
  });

  test("blocks offline fallback after a latest 404 until a successful lookup", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const { home } = await runHook();
    releases.delete(PACKAGE);
    const unpublished = await runHookIn(home);
    expect(unpublished.applied()["status"]).toBe("none");
    const offline = { CLOUD_ARTIFACTS_URL: "http://127.0.0.1:9/" };

    const blocked = await runHookIn(home, offline);
    expect(blocked.applied()).toMatchObject({ status: "failed", version: "" });
    expect(blocked.context).not.toContain("applied the installed version");
    expect(existsSync(join(home, ".local/bin/tools"))).toBe(false);

    await publishLayer("2.0.0", {}, {});
    missingArchives.add(PACKAGE);
    const republished = await runHookIn(home);

    expect(republished.applied()).toMatchObject({
      status: "applied",
      version: "1.0.0",
    });
    expect(run(join(home, ".local/bin/tools"))).toBe("tools one two");
    const restored = await runHookIn(home, offline);
    expect(restored.applied()).toMatchObject({
      status: "applied",
      version: "1.0.0",
    });
  });

  test("falls back to the newest cached version with a valid manifest", async () => {
    await publishLayer("1.9.0", fullManifest, fullFiles);
    const { home } = await runHook();
    await publishLayer("1.10.0", fullManifest, {
      ...fullFiles,
      "CLAUDE.md": "Use the Acme Books catalog.\n",
    });
    await runHookIn(home);
    await publishLayer("2.0.0", { ...fullManifest, plugins: false }, fullFiles);
    const rejected = await runHookIn(home);
    expect(rejected.applied()).toMatchObject({
      status: "failed",
      version: "2.0.0",
    });

    const session = await runHookIn(home, {
      CLOUD_ARTIFACTS_URL: "http://127.0.0.1:9/",
    });

    expect(session.applied()).toMatchObject({
      status: "applied",
      version: "1.10.0",
    });
    expect(session.context).toContain("applied the installed version 1.10.0");
    expect(session.context).toEndWith("Use the Acme Books catalog.\n");
  });

  test("requires CLOUD_LAYERS_DOMAIN before looking up a local part", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const allowed = await homeFor(`ada@${DOMAIN}`);
    const other = await homeFor("ada@example.org");

    const sessions = await Promise.all(
      [allowed, other].map((home) =>
        runHookIn(home, { CLOUD_LAYERS_DOMAIN: "" }),
      ),
    );
    for (const session of sessions) {
      expect(session.applied()).toMatchObject({
        status: "none",
        id: "",
        report: [
          "cloud-layers: CLOUD_LAYERS_DOMAIN is required, so no layer was applied",
        ],
      });
      expect(existsSync(join(session.home, ".local/bin/tools"))).toBe(false);
    }

    expect(requests).toEqual([]);
  });

  test("clears the layer when the same local part signs in from a different domain", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const first = await runHook();
    await writeAccount(first.home, "ada@example.org");
    requests.length = 0;

    const session = await runHookIn(first.home);

    expect(requests).toEqual([]);
    expect(session.applied()).toMatchObject({
      status: "none",
      id: "",
      report: [
        "cloud-layers: the Claude account is outside CLOUD_LAYERS_DOMAIN, so no layer was applied",
      ],
    });
    expect(existsSync(join(first.home, ".local/bin/tools"))).toBe(false);
    expect(existsSync(join(first.home, ".claude/skills/alpha"))).toBe(false);
    expect(existsSync(join(first.home, ".claude/commands/note.md"))).toBe(
      false,
    );
  });

  test("uses CLAUDE_CONFIG_DIR for the account, skills and commands", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const home = await homeFor(`grace@${DOMAIN}`);
    const config = await temporaryDirectory();
    await writeAccount(config, `ada@${DOMAIN}`);

    const session = await runHookIn(home, { CLAUDE_CONFIG_DIR: config });

    expect(session.applied()).toMatchObject({ status: "applied", id: "ada" });
    expect(lstatSync(join(config, "skills/alpha")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(config, "commands/note.md")).isSymbolicLink()).toBe(
      true,
    );
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });

  test("reads the account only from the profile CLAUDE_CONFIG_DIR selects", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    const config = await temporaryDirectory();

    const session = await runHookIn(home, { CLAUDE_CONFIG_DIR: config });

    expect(session.context).toBe(
      "cloud-layers: the Claude account's email is not in .claude.json, so no layer was applied\n",
    );
    expect(requests).toEqual([]);
    expect(existsSync(join(config, "skills"))).toBe(false);
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });

  test("reads an empty CLAUDE_CONFIG_DIR as the home profile, as Claude Code does", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const home = await homeFor(`ada@${DOMAIN}`);

    const session = await runHookIn(home, { CLAUDE_CONFIG_DIR: "" });

    expect(session.applied()).toMatchObject({ status: "applied", id: "ada" });
    expect(lstatSync(join(home, ".claude/skills/alpha")).isSymbolicLink()).toBe(
      true,
    );
    expect(
      lstatSync(join(home, ".claude/commands/note.md")).isSymbolicLink(),
    ).toBe(true);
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

  test("skips manifest paths and discovered entries that resolve outside the package", async () => {
    const outside = await temporaryDirectory();
    const markdown = join(outside, "outside.md");
    const script = join(outside, "outside.sh");
    const instructions = "Outside instructions for ${CLAUDE_PLUGIN_ROOT}.\n";
    await writeFile(markdown, instructions);
    await writeFile(script, "#!/bin/sh\necho outside\n", { mode: 0o755 });
    await writeFile(join(outside, "SKILL.md"), instructions);
    await publishLayer(
      "1.0.0",
      {
        skills: ["linked-skills", "skills"],
        plugins: [{ path: "linked-plugin" }, { path: "notes" }],
        bin: [{ name: "outside", run: "bin/linked" }],
        claude_md: "linked-instructions.md",
        boot: "linked-boot.sh",
      },
      {
        "linked-skills": { symlink: outside },
        "linked-plugin": { symlink: outside },
        "linked-instructions.md": { symlink: markdown },
        "linked-boot.sh": { symlink: script },
        "bin/linked": { symlink: script },
        "skills/linked-skill": { symlink: outside },
        "skills/file-link/SKILL.md": { symlink: markdown },
        "skills/safe/SKILL.md": "# Safe skill\n",
        "notes/skills": { symlink: outside },
        "notes/commands/linked-folder": { symlink: outside },
        "notes/commands/topic/file-link.md": { symlink: markdown },
        "notes/commands/topic/safe.md": "# Safe command\n",
      },
    );

    const session = await runHook();
    const applied = session.applied();

    expect(applied).toMatchObject({
      status: "applied",
      skills: ["safe"],
      commands: ["topic/safe.md"],
      executables: [],
      claude_md_characters: 0,
    });
    for (const path of [
      "'linked-skills'",
      "'linked-plugin'",
      "'linked-instructions.md'",
      "'linked-boot.sh'",
      "'bin/linked'",
      "'skills/linked-skill'",
      "'skills/file-link'",
      "'notes/skills'",
      "'notes/commands/linked-folder'",
      "'notes/commands/topic/file-link.md'",
    ]) {
      expect(applied["skipped"]).toContainEqual(expect.stringContaining(path));
    }
    expect(session.context).not.toContain("Outside instructions");
    expect(readFileSync(markdown, "utf8")).toBe(instructions);
    expect(readFileSync(join(outside, "SKILL.md"), "utf8")).toBe(instructions);
  });

  test("refuses a package directory that links outside the layers home", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    const layer = join(home, ".local/share/cloud-layers", PACKAGE);
    const outside = await temporaryDirectory();
    await writeFile(
      join(outside, "manifest.json"),
      JSON.stringify({ claude_md: "CLAUDE.md" }),
    );
    await writeFile(join(outside, "CLAUDE.md"), "Outside instructions.\n");
    await mkdir(layer, { recursive: true });
    symlinkSync(outside, join(layer, "1.0.0"));

    const session = await runHookIn(home);

    expect(session.applied()["status"]).toBe("failed");
    expect(session.context).toContain("resolves outside the package");
    expect(session.context).not.toContain("Outside instructions.");
  });

  test.each([
    ["skills", { skills: [...fullManifest.skills, 10] }],
    [
      "plugins",
      { plugins: [...fullManifest.plugins, "bad", { path: "extra" }] },
    ],
    ["bin", { bin: [...fullManifest.bin, { name: "bad", run: true }] }],
    ["bin", { bin: [{ name: "tools", run: "bin/tools", with: ["php"] }] }],
    ["claude_md", { claude_md: ["CLAUDE.md"] }],
    ["boot", { boot: { run: "boot.sh" } }],
  ])(
    "keeps all previous entries when the new manifest has invalid %s",
    async (section, changes) => {
      await publishLayer("1.0.0", fullManifest, fullFiles);
      const { home } = await runHook();
      const previous = (path: string) => join(home, path);
      const alpha = previous(".claude/skills/alpha");
      const note = previous(".claude/commands/note.md");
      const tools = previous(".local/bin/tools");
      const before = [
        readlinkSync(alpha),
        readlinkSync(note),
        readFileSync(tools, "utf8"),
      ];
      await publishLayer(
        "2.0.0",
        { ...fullManifest, ...changes },
        { ...fullFiles, "extra/commands/new.md": "# New command\n" },
      );

      const invalid = await runHookIn(home);

      expect(invalid.applied()).toMatchObject({
        status: "failed",
        version: "2.0.0",
      });
      expect(invalid.context).toContain(`invalid ${section}`);
      expect(invalid.reloadsSkills).toBe(false);
      expect([
        readlinkSync(alpha),
        readlinkSync(note),
        readFileSync(tools, "utf8"),
      ]).toEqual(before);
      expect(existsSync(previous(".claude/commands/new.md"))).toBe(false);
      expect(invalid.context).not.toContain("Instructions from");
    },
  );

  test("links and cleans up nested plugin commands by their relative paths", async () => {
    const manifest = { plugins: [{ path: "notes" }] };
    const kept = "notes/commands/guides/internal/note.md";
    await publishLayer("1.0.0", manifest, {
      [kept]: "${CLAUDE_PLUGIN_ROOT}/templates\n",
      "notes/commands/other/note.md": "# Drop this command\n",
      "notes/commands/note.md": "# Top-level command\n",
      "notes/commands/linked/note.md": "# A command under a directory link\n",
    });
    const home = await homeFor(`ada@${DOMAIN}`);
    const outside = await temporaryDirectory();
    const commands = join(home, ".claude/commands");
    await mkdir(commands, { recursive: true });
    symlinkSync(outside, join(commands, "linked"));
    const first = await runHookIn(home);
    const nested = join(commands, "guides/internal/note.md");
    const dropped = join(commands, "other/note.md");
    const topLevel = join(commands, "note.md");

    expect(first.applied()["commands"]).toEqual([
      "guides/internal/note.md",
      "note.md",
      "other/note.md",
    ]);
    expect(() => readlinkSync(nested)).not.toThrow();
    expect(readFileSync(nested, "utf8")).toBe(
      `${first.installed("1.0.0")}/notes/templates\n`,
    );
    expect(existsSync(join(outside, "note.md"))).toBe(false);
    expect(readlinkSync(join(commands, "linked"))).toBe(outside);
    expect(existsSync(dropped)).toBe(true);
    expect(existsSync(topLevel)).toBe(true);
    await writeFile(join(commands, "other/personal.md"), "# Keep this file\n");
    await publishLayer("2.0.0", manifest, { [kept]: "# Updated command\n" });

    const upgrade = await runHookIn(home);

    expect(upgrade.applied()["commands"]).toEqual(["guides/internal/note.md"]);
    expect(readFileSync(nested, "utf8")).toBe("# Updated command\n");
    expect(existsSync(dropped)).toBe(false);
    expect(existsSync(topLevel)).toBe(false);
    expect(readFileSync(join(commands, "other/personal.md"), "utf8")).toBe(
      "# Keep this file\n",
    );
  });

  test("expands shared skill and command files separately for each plugin", async () => {
    const variables = "${CLAUDE_PLUGIN_ROOT}\n${CLAUDE_SKILL_DIR}\n";
    await publishLayer(
      "1.0.0",
      { plugins: [{ path: "plugins/notes" }, { path: "plugins/drafts" }] },
      {
        "plugins/notes/skills/jot/SKILL.md": variables,
        "plugins/notes/skills/jot/reference.md": "# Shared reference\n",
        "plugins/notes/commands/note.md": variables,
        "plugins/drafts/skills/outline": { symlink: "../../notes/skills/jot" },
        "plugins/drafts/commands/shared": { symlink: "../../notes/commands" },
        "plugins/drafts/commands/draft.md": {
          symlink: "../../notes/commands/note.md",
        },
      },
    );
    const first = await runHook();
    const session = await runHookIn(first.home);
    const layer = session.installed("1.0.0");
    const notes = join(layer, "plugins/notes");
    const drafts = join(layer, "plugins/drafts");
    const profile = join(session.home, ".claude");

    expect(readFileSync(join(profile, "skills/jot/SKILL.md"), "utf8")).toBe(
      `${notes}\n${notes}/skills/jot\n`,
    );
    expect(readFileSync(join(profile, "skills/outline/SKILL.md"), "utf8")).toBe(
      `${drafts}\n${drafts}/skills/outline\n`,
    );
    expect(
      readFileSync(join(profile, "skills/outline/reference.md"), "utf8"),
    ).toBe("# Shared reference\n");
    expect(readFileSync(join(profile, "commands/note.md"), "utf8")).toBe(
      `${notes}\n${notes}\n`,
    );
    expect(readFileSync(join(profile, "commands/draft.md"), "utf8")).toBe(
      `${drafts}\n${drafts}\n`,
    );
    expect(readFileSync(join(profile, "commands/shared/note.md"), "utf8")).toBe(
      `${drafts}\n${drafts}\n`,
    );
    expect(readFileSync(join(notes, "skills/jot/SKILL.md"), "utf8")).toBe(
      variables,
    );
    expect(readFileSync(join(notes, "commands/note.md"), "utf8")).toBe(
      variables,
    );
  });

  test("puts the bin directory on the session's PATH as a literal path", async () => {
    await publishLayer("1.0.0", fullManifest, fullFiles);
    const home = join(await temporaryDirectory(), 'home of $USER "ada"');
    await mkdir(home);
    await writeAccount(home, `ada@${DOMAIN}`);
    const environmentFile = join(home, "session.env");
    await writeFile(environmentFile, "");

    await runHookIn(home, { CLAUDE_ENV_FILE: environmentFile });

    expect(pathAfterSourcing(environmentFile)).toBe(
      `${home}/.local/bin:/usr/bin:/bin`,
    );
  });
});

function marketplaceFile(names: string[]): string {
  return JSON.stringify({
    name: "cloud-layer",
    owner: { name: `ada@${DOMAIN}` },
    plugins: names.map((name) => ({ name, source: `./plugins/${name}` })),
  });
}

function pluginLayer(names: string[]) {
  return {
    plugins: names.map((name) => ({ name, path: `plugins/${name}` })),
    marketplace: "cloud-layer",
  };
}

const pluginManifest = pluginLayer(["notes", "tasks"]);

const pluginFiles: Files = {
  ".claude-plugin/marketplace.json": marketplaceFile(["notes", "tasks"]),
  "plugins/notes/.claude-plugin/plugin.json": '{"name":"notes"}',
  "plugins/notes/skills/jot/SKILL.md":
    "---\nname: jot\ndescription: Jot a note\n---\nJot it down.\n",
  "plugins/notes/commands/note.md": "Write a note.\n",
  "plugins/notes/agents/scribe.md":
    "---\nname: scribe\ndescription: Writes the notes\n---\nWrite the notes.\n",
  "plugins/notes/hooks/hooks.json": JSON.stringify({
    hooks: {
      UserPromptSubmit: [
        { hooks: [{ type: "command", command: "echo notes-hook" }] },
      ],
    },
  }),
  "plugins/tasks/.claude-plugin/plugin.json": '{"name":"tasks"}',
  "plugins/tasks/skills/todo/SKILL.md":
    "---\nname: todo\ndescription: List the tasks\n---\nList them.\n",
};

// The CLI calls a cloud session makes, after the store answers.
function installCalls(layer: string, names = ["notes", "tasks"]): string[] {
  return [
    "--version",
    "plugin list --json",
    `plugin marketplace add ${layer} --scope user`,
    ...names.map((name) => `plugin install ${name}@cloud-layer --scope user`),
  ];
}

const removeCall = "plugin marketplace remove cloud-layer --scope user --json";

function claudeCalls(home: string): string[] {
  const calls = join(home, "claude-calls");

  return existsSync(calls)
    ? readFileSync(calls, "utf8").split("\n").filter(Boolean)
    : [];
}

// PATH entries that hold no claude, so a test decides which claude a hook finds.
function pathWithoutClaude(): string {
  return (process.env["PATH"] ?? "")
    .split(delimiter)
    .filter((entry) => entry !== "" && !existsSync(join(entry, "claude")))
    .join(delimiter);
}

async function cloudSession(
  home: string,
  environment: Record<string, string> = {},
  command?: string[],
) {
  const bin = join(home, "fake-bin");
  await writeFakeClaude(bin);

  return runHookIn(
    home,
    {
      CLAUDE_CODE_REMOTE: "true",
      PATH: `${bin}${delimiter}${pathWithoutClaude()}`,
      FAKE_CLAUDE_CALLS: join(home, "claude-calls"),
      ...environment,
    },
    command,
  );
}

function linked(home: string, entry: string): boolean {
  return existsSync(join(home, ".claude", entry));
}

function pluginRecords(applied: Record<string, unknown>) {
  return applied["plugins"];
}

describe("layer.sh plugins", () => {
  test("links the plugins and calls no CLI outside a cloud session", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await writeFakeClaude(join(home, "fake-bin"));

    const session = await runHookIn(home, {
      PATH: `${join(home, "fake-bin")}${delimiter}${pathWithoutClaude()}`,
      FAKE_CLAUDE_CALLS: join(home, "claude-calls"),
    });

    expect(claudeCalls(home)).toEqual([]);
    expect(
      ["skills/jot", "skills/todo", "commands/note.md"].map((entry) =>
        linked(home, entry),
      ),
    ).toEqual([true, true, true]);
    expect(session.context).toContain(
      "Skills: 2. Commands: 1. Executables: 0. Plugins: 0",
    );
    expect(session.applied()).toMatchObject({
      marketplace: null,
      plugins: [
        { name: "notes", id: "notes@cloud-layer", result: "linked" },
        { name: "tasks", id: "tasks@cloud-layer", result: "linked" },
      ],
    });
  });

  test("installs each plugin from the package's marketplace in a cloud session, and keeps the CLI's output off the hook's JSON", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);

    const session = await cloudSession(home);
    const layer = session.installed("1.0.0");

    expect(session.exitCode).toBe(0);
    expect(claudeCalls(home)).toEqual(installCalls(layer));
    expect(
      ["skills/jot", "skills/todo", "commands/note.md"].map((entry) =>
        linked(home, entry),
      ),
    ).toEqual([false, false, false]);
    expect(session.context).toContain(
      `cloud-layers: ${PACKAGE} 1.0.0 applied. Skills: 0. Commands: 0. Executables: 0. Plugins: 2\n`,
    );
    expect(session.applied()).toMatchObject({
      marketplace: {
        name: "cloud-layer",
        package: PACKAGE,
        version: "1.0.0",
        directory: layer,
        config_directory: join(home, ".claude"),
      },
      plugins: [
        {
          name: "notes",
          id: "notes@cloud-layer",
          version: "1.0.0",
          result: "installed",
        },
        {
          name: "tasks",
          id: "tasks@cloud-layer",
          version: "1.0.0",
          result: "installed",
        },
      ],
    });
    expect(
      readFileSync(
        join(home, ".local/state/cloud-layers/claude-plugin.log"),
        "utf8",
      ),
    ).toContain("fake claude: a stray line on stdout");
  });

  test.each([
    ["2.1.338", false],
    ["2.1.339", true],
    ["2.10.0", true],
  ])(
    "installs with Claude Code %s only from 2.1.339 on",
    async (version, installs) => {
      await publishLayer("1.0.0", pluginManifest, pluginFiles);
      const home = await homeFor(`ada@${DOMAIN}`);

      const session = await cloudSession(home, {
        FAKE_CLAUDE_VERSION: version,
      });

      expect(linked(home, "skills/jot")).toBe(!installs);
      expect(claudeCalls(home)).toEqual(
        installs ? installCalls(session.installed("1.0.0")) : ["--version"],
      );
      if (!installs) {
        expect(session.context).toContain(
          `cloud-layers: Claude Code ${version} loads plugins installed during a session from 2.1.339 on, so the layer linked the skills and commands of its plugins, which bring no hooks or agents\n`,
        );
      }
    },
  );

  // A layout like the cloud image's: ~/.local/bin first on PATH and empty,
  // and claude in another folder as a link to the install.
  test("installs with a claude on PATH that links into another folder, past an empty ~/.local/bin", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    const install = join(home, "opt/claude-code/bin");
    const node = join(home, "opt/node/bin");
    await writeFakeClaude(install);
    await mkdir(node, { recursive: true });
    await symlink(join(install, "claude"), join(node, "claude"));
    await mkdir(join(home, ".local/bin"), { recursive: true });

    const session = await runHookIn(home, {
      CLAUDE_CODE_REMOTE: "true",
      PATH: [join(home, ".local/bin"), node, pathWithoutClaude()].join(
        delimiter,
      ),
      FAKE_CLAUDE_CALLS: join(home, "claude-calls"),
    });

    expect(claudeCalls(home)).toEqual(installCalls(session.installed("1.0.0")));
    expect(session.context).toContain("Plugins: 2\n");
  });

  test("installs with the native installer's claude, which ~/.local/bin links to", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    const versions = join(home, ".local/share/claude/versions");
    await writeFakeClaude(versions);
    await rename(join(versions, "claude"), join(versions, "2.1.341"));
    await mkdir(join(home, ".local/bin"), { recursive: true });
    await symlink(join(versions, "2.1.341"), join(home, ".local/bin/claude"));

    const session = await runHookIn(home, {
      CLAUDE_CODE_REMOTE: "true",
      PATH: `${join(home, ".local/bin")}${delimiter}${pathWithoutClaude()}`,
      FAKE_CLAUDE_CALLS: join(home, "claude-calls"),
    });

    expect(claudeCalls(home)).toEqual(installCalls(session.installed("1.0.0")));
    expect(linked(home, "skills/jot")).toBe(false);
  });

  test.each([
    ["a file", "file"],
    ["a link outside the native installer's versions", "link"],
  ])(
    "links the plugins when ~/.local/bin/claude is %s",
    async (_case, kind) => {
      await publishLayer("1.0.0", pluginManifest, pluginFiles);
      const home = await homeFor(`ada@${DOMAIN}`);
      const localBin = join(home, ".local/bin");
      if (kind === "file") {
        await writeFakeClaude(localBin);
      } else {
        await writeFakeClaude(join(home, "elsewhere"));
        await mkdir(localBin, { recursive: true });
        await symlink(join(home, "elsewhere/claude"), join(localBin, "claude"));
      }

      const session = await runHookIn(home, {
        CLAUDE_CODE_REMOTE: "true",
        PATH: `${localBin}${delimiter}${pathWithoutClaude()}`,
        FAKE_CLAUDE_CALLS: join(home, "claude-calls"),
      });

      expect(claudeCalls(home)).toEqual([]);
      expect(linked(home, "skills/jot")).toBe(true);
      expect(session.context).toContain(
        "cloud-layers: the claude CLI is neither on PATH outside ~/.local/bin nor the native installer's ~/.local/bin/claude, so the layer linked the skills and commands of its plugins",
      );
    },
  );

  test("removes the links of an earlier fallback once the plugins install", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await cloudSession(home, { FAKE_CLAUDE_VERSION: "2.1.338" });

    const installed = await cloudSession(home);

    expect(
      ["skills/jot", "skills/todo", "commands/note.md"].map((entry) =>
        linked(home, entry),
      ),
    ).toEqual([false, false, false]);
    expect(installed.context).toContain("Plugins: 2");
    expect(installed.reloadsSkills).toBe(true);
  });

  test("links the plugins of a release without the cloud-layer marketplace", async () => {
    await publishLayer(
      "1.0.0",
      { plugins: pluginManifest.plugins },
      pluginFiles,
    );
    const home = await homeFor(`ada@${DOMAIN}`);

    const session = await cloudSession(home);

    expect(claudeCalls(home)).toEqual([]);
    expect(linked(home, "skills/todo")).toBe(true);
    expect(session.context).toContain(
      `cloud-layers: ${PACKAGE} 1.0.0 has no cloud-layer marketplace, so the layer linked`,
    );
  });

  test("links the plugins of a release whose marketplace descriptor has another name", async () => {
    await publishLayer("1.0.0", pluginManifest, {
      ...pluginFiles,
      ".claude-plugin/marketplace.json": JSON.stringify({
        ...JSON.parse(marketplaceFile(["notes", "tasks"])),
        name: "acme",
      }),
    });
    const home = await homeFor(`ada@${DOMAIN}`);

    const session = await cloudSession(home);

    expect(claudeCalls(home)).toEqual([]);
    expect(linked(home, "skills/todo")).toBe(true);
    expect(session.context).toContain(
      `cloud-layers: ${PACKAGE} 1.0.0 has no cloud-layer marketplace, so the layer linked`,
    );
  });

  test.each([
    ["the state folder is a file", "file"],
    ["applied.json is a folder", "folder"],
  ])(
    "links the plugins when %s, so the hook cannot record what it installs",
    async (_case, kind) => {
      await publishLayer("1.0.0", pluginManifest, pluginFiles);
      const home = await homeFor(`ada@${DOMAIN}`);
      const state = join(home, ".local/state/cloud-layers");
      if (kind === "file") {
        // A file, since root writes into a read-only folder.
        await mkdir(join(home, ".local/state"), { recursive: true });
        await writeFile(state, "");
      } else {
        await mkdir(join(state, "applied.json"), { recursive: true });
      }

      const session = await cloudSession(home);

      expect(claudeCalls(home)).toEqual([]);
      expect(linked(home, "skills/jot")).toBe(true);
      expect(session.context).toContain(
        `cloud-layers: unable to write ${state}, where the hook records what it installs, so the layer linked`,
      );
    },
  );

  test("leaves a plugin enabled from another marketplace in place and installs the rest", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);

    const session = await cloudSession(home, {
      FAKE_CLAUDE_PLUGINS: JSON.stringify([
        { id: "notes@acme", enabled: true },
        { id: "tasks@other", enabled: false },
        { id: "tasks@cloud-layer", enabled: true },
      ]),
    });
    const clash = `the plugin notes is enabled from the marketplace acme, so the layer's notes was not installed`;

    expect(claudeCalls(home)).toEqual(
      installCalls(session.installed("1.0.0"), ["tasks"]),
    );
    expect(linked(home, "skills/jot")).toBe(false);
    expect(session.context).toContain(`cloud-layers: ${PACKAGE}: ${clash}\n`);
    expect(session.applied()).toMatchObject({
      skipped: [clash],
      plugins: [
        { name: "notes", result: "skipped", reason: clash },
        { name: "tasks", result: "installed" },
      ],
    });
  });

  test("leaves a plugin that managed settings enable in place before Claude Code installs it", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(
      join(home, ".claude", "remote-settings.json"),
      JSON.stringify({
        enabledPlugins: {
          "notes@acme": true,
          "tasks@other": false,
          "tasks@cloud-layer": true,
        },
      }),
    );

    const session = await cloudSession(home, { FAKE_CLAUDE_PLUGINS: "[]" });
    const clash = `the plugin notes is enabled from the marketplace acme, so the layer's notes was not installed`;

    expect(claudeCalls(home)).toEqual(
      installCalls(session.installed("1.0.0"), ["tasks"]),
    );
    expect(session.applied()).toMatchObject({
      skipped: [clash],
      plugins: [
        { name: "notes", result: "skipped", reason: clash },
        { name: "tasks", result: "installed" },
      ],
    });
  });

  test("links the skills and commands of a plugin whose install fails", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);

    const session = await cloudSession(home, {
      FAKE_CLAUDE_FAIL: "plugin install notes@",
    });
    const log = join(home, ".local/state/cloud-layers/claude-plugin.log");

    expect(
      ["skills/jot", "commands/note.md", "skills/todo"].map((entry) =>
        linked(home, entry),
      ),
    ).toEqual([true, true, false]);
    expect(session.context).toContain(
      `cloud-layers: unable to install the plugin notes (see ${log}), so the layer linked its skills and commands, which bring no hooks or agents\n`,
    );
    expect(session.context).toContain("Plugins: 1\n");
    expect(pluginRecords(session.applied())).toMatchObject([
      { name: "notes", result: "linked" },
      { name: "tasks", result: "installed" },
    ]);
  });

  test.each([
    [
      "the CLI's version is unreadable",
      { FAKE_CLAUDE_VERSION: "unknown" },
      ["--version"],
      "unable to read the claude CLI's version",
    ],
    [
      "the plugin list is unreadable",
      { FAKE_CLAUDE_PLUGINS: '{"plugins":[]}' },
      ["--version", "plugin list --json"],
      "unable to list the installed plugins",
    ],
    [
      "the marketplace cannot be added",
      { FAKE_CLAUDE_FAIL: "plugin marketplace add" },
      ["--version", "plugin list --json", "plugin marketplace add"],
      "unable to add the cloud-layer marketplace",
    ],
  ])(
    "links every plugin when %s",
    async (_case, environment, calls, reason) => {
      await publishLayer("1.0.0", pluginManifest, pluginFiles);
      const home = await homeFor(`ada@${DOMAIN}`);

      const session = await cloudSession(home, environment);

      expect(
        claudeCalls(home).map((call) => call.replace(/ \/.*$/, "")),
      ).toEqual(calls);
      expect([linked(home, "skills/jot"), linked(home, "skills/todo")]).toEqual(
        [true, true],
      );
      expect(session.context).toContain(`cloud-layers: ${reason} (see `);
      expect(session.applied()).toMatchObject({ marketplace: null });
    },
  );

  test("stops a hung install at the session start deadline and links what it could not install", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    const started = Date.now();

    const session = await cloudSession(home, {
      FAKE_CLAUDE_HANG: "plugin install notes@",
      CLOUD_ARTIFACTS_DEADLINE: String(Math.floor(started / 1000) + 5),
    });

    expect(Date.now() - started).toBeLessThan(15_000);
    expect([linked(home, "skills/jot"), linked(home, "skills/todo")]).toEqual([
      true,
      true,
    ]);
    expect(session.context).toContain("unable to install the plugin notes");
    expect(session.context).toContain("unable to install the plugin tasks");
    expect(
      readFileSync(
        join(home, ".local/state/cloud-layers/claude-plugin.log"),
        "utf8",
      ),
    ).toContain("Stopped at the session start deadline:");
  });

  test("reuses this machine's install on a later start of the same version", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    const clash = {
      FAKE_CLAUDE_PLUGINS: '[{"id":"notes@acme","enabled":true}]',
    };
    const first = await cloudSession(home, clash);
    const calls = claudeCalls(home);

    const second = await cloudSession(home, clash);

    expect(claudeCalls(home)).toEqual(calls);
    expect(second.context).toContain(
      "the plugin notes is enabled from the marketplace acme",
    );
    expect(second.context).toContain("Plugins: 1\n");
    expect(pluginRecords(second.applied())).toEqual(
      pluginRecords(first.applied()),
    );
    expect(second.applied()["marketplace"]).toEqual(
      first.applied()["marketplace"],
    );
  });

  test("tries an install the CLI did not finish again at the next start", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    const first = await cloudSession(home, {
      FAKE_CLAUDE_FAIL: "plugin install notes@",
    });

    expect(pluginRecords(first.applied())).toMatchObject([
      { name: "notes", result: "linked", pending: true },
      { name: "tasks", result: "installed" },
    ]);

    const before = claudeCalls(home).length;
    const second = await cloudSession(home);

    expect(claudeCalls(home).slice(before)).toEqual(
      installCalls(second.installed("1.0.0"), ["notes"]),
    );
    expect(linked(home, "skills/jot")).toBe(false);
    expect(second.context).toContain("Plugins: 2\n");
  });

  test("uninstalls an install the CLI did not finish when the next version drops the plugin", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await cloudSession(home, { FAKE_CLAUDE_FAIL: "plugin install notes@" });
    await publishLayer("1.1.0", pluginLayer(["tasks"]), {
      ...pluginFiles,
      ".claude-plugin/marketplace.json": marketplaceFile(["tasks"]),
    });
    const before = claudeCalls(home).length;

    const upgrade = await cloudSession(home);

    expect(claudeCalls(home).slice(before)).toEqual([
      ...installCalls(upgrade.installed("1.1.0"), ["tasks"]),
      "plugin uninstall notes@cloud-layer --scope user --json",
    ]);
    expect(pluginRecords(upgrade.applied())).toMatchObject([
      { name: "tasks", version: "1.1.0", result: "installed" },
    ]);
  });

  test("uninstalls a plugin a new version drops, and names the plugins this session keeps at their earlier version", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await cloudSession(home);
    await publishLayer("1.1.0", pluginLayer(["notes"]), {
      ...pluginFiles,
      ".claude-plugin/marketplace.json": marketplaceFile(["notes"]),
    });
    const before = claudeCalls(home).length;

    const upgrade = await cloudSession(home);

    expect(claudeCalls(home).slice(before)).toEqual([
      ...installCalls(upgrade.installed("1.1.0"), ["notes"]),
      "plugin uninstall tasks@cloud-layer --scope user --json",
    ]);
    expect(upgrade.context).toContain(
      "cloud-layers: the plugin tasks left the layer and was uninstalled. A session that loaded it keeps it until the next Claude Code start\n",
    );
    expect(upgrade.context).toContain(
      "cloud-layers: plugins that changed with 1.1.0: notes. A session that loaded them keeps their earlier version until the next Claude Code start\n",
    );
    expect(upgrade.applied()).toMatchObject({
      marketplace: { version: "1.1.0", directory: upgrade.installed("1.1.0") },
      plugins: [{ name: "notes", version: "1.1.0", result: "installed" }],
    });
  });

  test("uninstalls an earlier install of a plugin that another marketplace now provides", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await cloudSession(home);
    await publishLayer("1.1.0", pluginManifest, pluginFiles);
    const before = claudeCalls(home).length;

    const upgrade = await cloudSession(home, {
      FAKE_CLAUDE_PLUGINS: JSON.stringify([
        { id: "notes@acme", enabled: false, projectEnabled: true },
      ]),
    });

    expect(claudeCalls(home).slice(before)).toEqual([
      ...installCalls(upgrade.installed("1.1.0"), ["tasks"]),
      "plugin uninstall notes@cloud-layer --scope user --json",
    ]);
    expect(upgrade.context).toContain(
      "cloud-layers: uninstalled the earlier install of the plugin notes. A session that loaded it keeps it until the next Claude Code start\n",
    );
    expect(upgrade.context).toContain(
      "cloud-layers: plugins that changed with 1.1.0: tasks.",
    );
    expect(pluginRecords(upgrade.applied())).toMatchObject([
      { name: "notes", result: "skipped" },
      { name: "tasks", version: "1.1.0", result: "installed" },
    ]);
  });

  test("keeps a plugin it could not uninstall on record, and uninstalls it at the next start", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await cloudSession(home);
    await publishLayer("1.1.0", pluginLayer(["notes"]), {
      ...pluginFiles,
      ".claude-plugin/marketplace.json": marketplaceFile(["notes"]),
    });
    const uninstall = "plugin uninstall tasks@cloud-layer --scope user --json";

    await cloudSession(home, { FAKE_CLAUDE_FAIL: "plugin uninstall" });
    const failed = await cloudSession(home, {
      FAKE_CLAUDE_FAIL: "plugin uninstall",
    });

    expect(failed.context).toContain(
      "cloud-layers: unable to uninstall the plugin tasks, which this start did not install (see ",
    );
    expect(pluginRecords(failed.applied())).toEqual([
      expect.objectContaining({
        name: "notes",
        version: "1.1.0",
        result: "installed",
      }),
      expect.objectContaining({
        name: "tasks",
        version: "1.0.0",
        result: "installed",
        pending: true,
      }),
    ]);

    const retried = await cloudSession(home);

    expect(claudeCalls(home).filter((call) => call === uninstall)).toEqual([
      uninstall,
      uninstall,
      uninstall,
    ]);
    expect(retried.context).toContain(
      "cloud-layers: the plugin tasks left the layer and was uninstalled.",
    );
    expect(pluginRecords(retried.applied())).toMatchObject([
      { name: "notes", result: "installed" },
    ]);
  });

  test("calls no CLI for a layer without plugins", async () => {
    await publishLayer("1.0.0", { marketplace: "cloud-layer" }, {});
    const home = await homeFor(`ada@${DOMAIN}`);

    await cloudSession(home);

    expect(claudeCalls(home)).toEqual([]);
  });

  test.each([
    [
      "the layer drops its last plugin",
      async () => {
        await publishLayer("1.1.0", { marketplace: "cloud-layer" }, {});
      },
    ],
    ["CLOUD_LAYERS turns off", async () => {}],
    [
      "the layer loses its release",
      async () => {
        releases.clear();
      },
    ],
    [
      "the account changes",
      async (home: string) => {
        await writeAccount(home, `grace@${DOMAIN}`);
      },
    ],
  ])(
    "removes the marketplace when %s",
    async (change, apply: (home: string) => Promise<void>) => {
      await publishLayer("1.0.0", pluginManifest, pluginFiles);
      const home = await homeFor(`ada@${DOMAIN}`);
      await cloudSession(home);
      const before = claudeCalls(home).length;
      await apply(home);

      const session = await cloudSession(
        home,
        change === "CLOUD_LAYERS turns off" ? { CLOUD_LAYERS: "" } : {},
      );

      expect(claudeCalls(home).slice(before)).toEqual([removeCall]);
      expect(session.context).toContain(
        "cloud-layers: removed the cloud-layer marketplace and its plugins. A session that loaded them keeps them until the next Claude Code start\n",
      );
      expect(session.applied()).toMatchObject({
        marketplace: null,
        plugins: [],
      });
    },
  );

  test("keeps a marketplace it could not remove on record, and removes it at the next start", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    const installed = await cloudSession(home);
    const marketplace = installed.applied()["marketplace"];

    const failed = await cloudSession(home, {
      CLOUD_LAYERS: "",
      FAKE_CLAUDE_FAIL: "plugin marketplace remove",
    });

    expect(failed.context).toContain(
      "cloud-layers: unable to remove the cloud-layer marketplace (see ",
    );
    expect(failed.applied()).toMatchObject({
      marketplace,
      plugins: [{ name: "notes" }, { name: "tasks" }],
    });

    const retried = await cloudSession(home, { CLOUD_LAYERS: "" });

    expect(claudeCalls(home).filter((call) => call === removeCall)).toEqual([
      removeCall,
      removeCall,
    ]);
    expect(retried.applied()).toMatchObject({
      marketplace: null,
      plugins: [],
    });
  });

  test("keeps the earlier installs on record when a fallback cannot remove the marketplace", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await cloudSession(home);
    await publishLayer("1.1.0", pluginManifest, pluginFiles);

    const fallback = await cloudSession(home, {
      FAKE_CLAUDE_VERSION: "2.1.338",
      FAKE_CLAUDE_FAIL: "plugin marketplace remove",
    });

    expect(fallback.context).toContain(
      "cloud-layers: unable to remove the cloud-layer marketplace (see ",
    );
    expect(fallback.applied()).toMatchObject({
      marketplace: { version: "1.0.0" },
      plugins: [
        { name: "notes", version: "1.1.0", result: "linked" },
        { name: "tasks", version: "1.1.0", result: "linked" },
        { name: "notes", version: "1.0.0", result: "installed" },
        { name: "tasks", version: "1.0.0", result: "installed" },
      ],
    });
  });

  test("keeps the earlier installs on record while the CLI is missing, and uninstalls a dropped one once it returns", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await cloudSession(home);
    await publishLayer("1.1.0", pluginLayer(["notes"]), {
      ...pluginFiles,
      ".claude-plugin/marketplace.json": marketplaceFile(["notes"]),
    });

    const missing = await runHookIn(home, {
      CLAUDE_CODE_REMOTE: "true",
      PATH: pathWithoutClaude(),
    });

    expect(missing.context).toContain(
      "cloud-layers: unable to remove the cloud-layer marketplace, since the claude CLI is neither on PATH",
    );
    expect(pluginRecords(missing.applied())).toMatchObject([
      { name: "notes", version: "1.1.0", result: "linked" },
      { name: "notes", version: "1.0.0", result: "installed" },
      { name: "tasks", version: "1.0.0", result: "installed" },
    ]);

    const before = claudeCalls(home).length;
    const returned = await cloudSession(home);

    expect(claudeCalls(home).slice(before)).toContain(
      "plugin uninstall tasks@cloud-layer --scope user --json",
    );
    expect(pluginRecords(returned.applied())).toMatchObject([
      { name: "notes", version: "1.1.0", result: "installed" },
    ]);
  });

  test("removes the marketplace from the profile that installed it", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await cloudSession(home);
    const profile = join(home, "work-profile");
    await mkdir(profile);
    await writeAccount(profile, `ada@${DOMAIN}`);
    const profiles = join(home, "claude-profiles");
    const before = claudeCalls(home).length;

    const moved = await cloudSession(home, {
      CLAUDE_CONFIG_DIR: profile,
      FAKE_CLAUDE_PROFILES: profiles,
    });

    expect(claudeCalls(home).slice(before)).toEqual([
      removeCall,
      ...installCalls(moved.installed("1.0.0")),
    ]);
    expect(readFileSync(profiles, "utf8").split("\n")[0]).toBe(
      join(home, ".claude"),
    );
    expect(moved.applied()).toMatchObject({
      marketplace: { config_directory: profile },
    });
  });

  test("removes another account's plugins at a later start when the first removal failed", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await cloudSession(home);
    await writeAccount(home, `grace@${DOMAIN}`);

    const failed = await cloudSession(home, {
      FAKE_CLAUDE_FAIL: "plugin marketplace remove",
    });

    expect(failed.applied()).toMatchObject({
      email: `grace@${DOMAIN}`,
      marketplace: { package: PACKAGE },
    });

    const offline = await cloudSession(home, {
      CLOUD_ARTIFACTS_URL: "http://127.0.0.1:9/",
    });

    expect(offline.context).toContain(
      "cloud-layers: removed the cloud-layer marketplace and its plugins.",
    );
    expect(offline.applied()).toMatchObject({
      marketplace: null,
      plugins: [],
    });
  });

  test("links the plugins while the marketplace stays in another profile, and installs once it goes", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    const first = await cloudSession(home);
    const profile = join(home, "work-profile");
    await mkdir(profile);
    await writeAccount(profile, `ada@${DOMAIN}`);
    const moved = { CLAUDE_CONFIG_DIR: profile };

    const held = await cloudSession(home, {
      ...moved,
      FAKE_CLAUDE_FAIL: "plugin marketplace remove",
    });

    expect(held.context).toContain(
      "cloud-layers: the cloud-layer marketplace is still in another profile, so the layer linked",
    );
    expect(linked(home, "skills/jot")).toBe(false);
    expect(existsSync(join(profile, "skills/jot"))).toBe(true);
    expect(held.applied()).toMatchObject({
      marketplace: first.applied()["marketplace"],
    });

    const installed = await cloudSession(home, moved);

    expect(installed.context).toContain("Plugins: 2\n");
    expect(installed.applied()).toMatchObject({
      marketplace: { config_directory: profile },
    });
  });

  test("tries a failed uninstall again on a later start of the same version", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await cloudSession(home, { FAKE_CLAUDE_FAIL: "plugin install tasks@" });
    const clash = {
      FAKE_CLAUDE_PLUGINS: '[{"id":"notes@acme","enabled":true}]',
    };
    const uninstall = "plugin uninstall notes@cloud-layer --scope user --json";

    await cloudSession(home, {
      ...clash,
      FAKE_CLAUDE_FAIL: "plugin uninstall",
    });
    const retried = await cloudSession(home, clash);

    expect(claudeCalls(home).filter((call) => call === uninstall)).toEqual([
      uninstall,
      uninstall,
    ]);
    expect(pluginRecords(retried.applied())).toMatchObject([
      { name: "notes", result: "skipped" },
      { name: "tasks", result: "installed" },
    ]);
  });

  test("settles a marketplace add the deadline cut short at the next start", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);

    const stopped = await cloudSession(home, {
      FAKE_CLAUDE_HANG: "plugin marketplace add",
      CLOUD_ARTIFACTS_DEADLINE: String(Math.floor(Date.now() / 1000) + 5),
    });

    expect(stopped.context).toContain(
      "cloud-layers: unable to add the cloud-layer marketplace (see ",
    );
    expect(stopped.applied()).toMatchObject({
      marketplace: { version: "1.0.0", pending: true },
    });

    const settled = await cloudSession(home);

    expect(settled.context).toContain("Plugins: 2\n");
    expect(settled.applied()["marketplace"]).not.toHaveProperty("pending");
  });

  test("reinstalls this version's plugins after a removal that failed, and keeps the record the same size across failures", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);
    await cloudSession(home, { FAKE_CLAUDE_FAIL: "plugin install notes@" });
    const off = {
      CLOUD_LAYERS: "",
      FAKE_CLAUDE_FAIL: "plugin marketplace remove",
    };

    const once = await cloudSession(home, off);
    const onceRecords = pluginRecords(once.applied());
    const twice = await cloudSession(home, off);

    expect(pluginRecords(twice.applied())).toEqual(onceRecords);
    expect(onceRecords).toMatchObject([
      { name: "notes", result: "linked", pending: true },
      { name: "tasks", result: "installed", pending: true },
    ]);

    const before = claudeCalls(home).length;
    const back = await cloudSession(home);

    expect(claudeCalls(home).slice(before)).toEqual(
      installCalls(back.installed("1.0.0")),
    );
    expect(back.context).toContain("Plugins: 2\n");
  });

  test("merges the layer's report into one SessionStart JSON while the CLI prints on stdout", async () => {
    await publishLayer("1.0.0", pluginManifest, pluginFiles);
    const home = await homeFor(`ada@${DOMAIN}`);

    const session = await cloudSession(
      home,
      { CLAUDE_PLUGIN_ROOT: join(import.meta.dir, "..") },
      ["sh", "-c", sessionStartCommand("session-start.sh")],
    );

    expect(session.exitCode).toBe(0);
    expect(session.context).toBe(
      `cloud-layers: ${PACKAGE} 1.0.0 applied. Skills: 0. Commands: 0. Executables: 0. Plugins: 2`,
    );
    expect(claudeCalls(home)).toEqual(installCalls(session.installed("1.0.0")));
  });
});

// The real CLI, in a profile of its own. It needs no login for these calls.
// CI installs a pinned release (.github/scripts/install-claude-code.sh),
// so the test fails there without one, and runs wherever else claude is
// on PATH.
const realClaude = Bun.which("claude");
const requiresRealClaude = process.env["CI"] === "true";

function versionOf(claude: string): string {
  return Bun.spawnSync([claude, "--version"], {
    stdin: "ignore",
  }).stdout.toString();
}

// The version from which the hook installs.
function installMinimum(): string {
  const minimum = /^plugin_install_minimum=(\S+)$/m.exec(
    readFileSync(join(import.meta.dir, "layer.sh"), "utf8"),
  )?.[1];

  if (minimum === undefined) {
    throw new Error("layer.sh sets no plugin_install_minimum.");
  }

  return minimum;
}

// The pinned release can predate the version the hook installs from. Then
// a stand-in reports that version and hands every other call to the real
// CLI, whose plugin commands are the ones under test.
async function claudeFolderForHook(
  claude: string,
  folder: string,
): Promise<string> {
  const minimum = installMinimum();
  const version = /^\d+\.\d+\.\d+/.exec(versionOf(claude))?.[0] ?? "0.0.0";

  if (Bun.semver.order(version, minimum) >= 0) {
    return dirname(claude);
  }

  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "claude"),
    `#!/bin/sh\nif [ "$*" = --version ]; then\n  echo "${minimum} (Claude Code)"\n  exit 0\nfi\nexec ${JSON.stringify(claude)} "$@"\n`,
    { mode: 0o755 },
  );

  return folder;
}

function profileCli(home: string, ...args: string[]) {
  const cli = Bun.spawnSync([realClaude ?? "claude", ...args], {
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, "profile"),
    },
    stdin: "ignore",
  });

  return cli.stdout.toString();
}

describe.skipIf(realClaude === null && !requiresRealClaude)(
  "layer.sh with the claude CLI",
  () => {
    test("installs the layer's plugins with their hooks and agents in a throwaway profile, and removes them with the layer", async () => {
      if (realClaude === null) {
        throw new Error(
          "CI runs this test with the claude CLI that ci.yml installs, and PATH holds none.",
        );
      }

      expect(versionOf(realClaude)).toMatch(/^\d+\.\d+\.\d+ \(Claude Code\)/);

      await publishLayer("1.0.0", pluginManifest, pluginFiles);
      const home = await homeFor(null);
      await mkdir(join(home, "profile"));
      await writeAccount(join(home, "profile"), `ada@${DOMAIN}`);
      const claudeFolder = await claudeFolderForHook(
        realClaude,
        join(home, "claude-bin"),
      );
      const environment = {
        CLAUDE_CODE_REMOTE: "true",
        CLAUDE_CONFIG_DIR: join(home, "profile"),
        CLAUDE_PLUGIN_ROOT: join(import.meta.dir, ".."),
        PATH: `${claudeFolder}${delimiter}${process.env["PATH"] ?? ""}`,
      };
      const sessionStart = [
        "sh",
        "-c",
        sessionStartCommand("session-start.sh"),
      ];

      const installed = await runHookIn(home, environment, sessionStart);
      const listed: unknown = JSON.parse(
        profileCli(home, "plugin", "list", "--json"),
      );
      const details = profileCli(
        home,
        "plugin",
        "details",
        "notes@cloud-layer",
      );

      expect(installed.context).toBe(
        `cloud-layers: ${PACKAGE} 1.0.0 applied. Skills: 0. Commands: 0. Executables: 0. Plugins: 2`,
      );
      expect(listed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "notes@cloud-layer", enabled: true }),
          expect.objectContaining({ id: "tasks@cloud-layer", enabled: true }),
        ]),
      );
      expect(details).toContain("Agents (1)");
      expect(details).toContain("Hooks (1)");
      // Claude Code counts a plugin's commands with its skills.
      expect(details).toContain("Skills (2)");

      await publishLayer("1.1.0", pluginLayer(["notes"]), {
        ...pluginFiles,
        ".claude-plugin/marketplace.json": marketplaceFile(["notes"]),
        "plugins/notes/skills/recap/SKILL.md":
          "---\nname: recap\ndescription: Recap the notes\n---\nRecap them.\n",
      });
      const upgraded = await runHookIn(home, environment, sessionStart);
      const kept: unknown = JSON.parse(
        profileCli(home, "plugin", "list", "--json"),
      );

      expect(upgraded.context).toContain(
        "cloud-layers: the plugin tasks left the layer and was uninstalled.",
      );
      expect(JSON.stringify(kept)).not.toContain("tasks@cloud-layer");
      expect(
        profileCli(home, "plugin", "details", "notes@cloud-layer"),
      ).toContain("Skills (3)");

      await publishLayer("1.2.0", { marketplace: "cloud-layer" }, {});
      const removed = await runHookIn(home, environment, sessionStart);
      const left: unknown = JSON.parse(
        profileCli(home, "plugin", "list", "--json"),
      );

      expect(removed.context).toContain(
        "cloud-layers: removed the cloud-layer marketplace and its plugins.",
      );
      expect(JSON.stringify(left)).not.toContain("@cloud-layer");
      expect(
        profileCli(home, "plugin", "marketplace", "list", "--json"),
      ).not.toContain("cloud-layer");
    }, 60_000);
  },
);
