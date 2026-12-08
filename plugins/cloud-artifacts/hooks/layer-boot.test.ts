import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import hooks from "./hooks.json";

// A test runs the hook as a subprocess, and some wait for it on purpose.
setDefaultTimeout(20_000);

const HOOK = join(import.meta.dir, "layer-boot.sh");
const PACKAGE = "env-layer-ada";
const temporary: string[] = [];
const services: number[] = [];

afterEach(async () => {
  for (const pid of services.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // The service already ended.
    }
  }
  await Promise.all(
    temporary
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

type Layer = { home: string; directory: (version: string) => string };

async function layerHome(): Promise<Layer> {
  const home = await mkdtemp(join(tmpdir(), "cloud-layers-boot-"));
  temporary.push(home);

  return {
    home,
    directory: (version) =>
      join(home, ".local/share/cloud-layers", PACKAGE, version),
  };
}

async function installRelease(
  layer: Layer,
  version: string,
  script: string,
): Promise<string> {
  const directory = layer.directory(version);
  await mkdir(join(directory, "repos/tools"), { recursive: true });
  await writeFile(
    join(directory, "boot.sh"),
    `#!/usr/bin/env bash\nset -euo pipefail\n\n${script}`,
    { mode: 0o755 },
  );

  return directory;
}

async function recordApplied(
  layer: Layer,
  version: string,
  changes: Record<string, unknown> = {},
): Promise<void> {
  const state = join(layer.home, ".local/state/cloud-layers");
  await mkdir(state, { recursive: true });
  await writeFile(
    join(state, "applied.json"),
    JSON.stringify({
      status: "applied",
      package: PACKAGE,
      version,
      directory: layer.directory(version),
      boot: join(layer.directory(version), "boot.sh"),
      applied_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      ...changes,
    }),
  );
}

function bootRecord(layer: Layer): Record<string, unknown> {
  const parsed: unknown = JSON.parse(
    readFileSync(
      join(layer.home, ".local/state/cloud-layers/boot.json"),
      "utf8",
    ),
  );

  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("boot.json does not hold an object.");
  }

  return Object.fromEntries(Object.entries(parsed));
}

function startBoot(layer: Layer, environment: Record<string, string> = {}) {
  const hook = Bun.spawn(["sh", HOOK], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: layer.home,
      CLOUD_LAYERS: "1",
      CLOUD_ARTIFACTS_URL: "http://127.0.0.1:9/",
      ...environment,
    },
  });

  return {
    finished: (async () => ({
      exitCode: await hook.exited,
      stdout: await new Response(hook.stdout).text(),
      stderr: await new Response(hook.stderr).text(),
    }))(),
  };
}

function runBoot(layer: Layer, environment: Record<string, string> = {}) {
  return startBoot(layer, environment).finished;
}

describe("layer-boot.sh", () => {
  test("gets a hook timeout that covers the wait for the layer and the script's limit", () => {
    const entries = hooks.hooks.SessionStart.flatMap((entry) => entry.hooks);
    const entry = (script: string) =>
      entries.find((hook) => hook.command.endsWith(`/hooks/${script}"`));
    const source = readFileSync(HOOK, "utf8");
    const seconds = (pattern: RegExp) => Number(pattern.exec(source)?.[1]);
    const wait = seconds(/CLOUD_LAYERS_BOOT_WAIT_SECONDS:-(\d+)/);
    const limit = seconds(/CLOUD_LAYERS_BOOT_SECONDS:-(\d+)/);
    const stop = seconds(/--kill-after=(\d+)/);

    expect(entry("layer-boot.sh")).toMatchObject({ asyncRewake: true });
    expect(wait).toBeGreaterThan(entry("session-start.sh")?.timeout ?? 0);
    expect(entry("layer-boot.sh")?.timeout).toBeGreaterThan(
      wait + limit + stop,
    );
  });

  test("runs the boot script from the layer's repositories in the session's environment", async () => {
    const layer = await layerHome();
    const directory = await installRelease(
      layer,
      "1.0.0",
      'printf "%s\\n" "$PWD" "$LAYER_DIR" "$LAYER_VERSION" "$ACME_TOKEN" > "$HOME/booted"\necho started\n',
    );
    await recordApplied(layer, "1.0.0");

    const boot = await runBoot(layer, { ACME_TOKEN: "network-secret" });

    expect(boot).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(readFileSync(join(layer.home, "booted"), "utf8")).toBe(
      `${join(directory, "repos")}\n${directory}\n1.0.0\nnetwork-secret\n`,
    );
    expect(bootRecord(layer)).toMatchObject({
      package: PACKAGE,
      version: "1.0.0",
      script: join(directory, "boot.sh"),
      status: "ok",
      exit_code: 0,
    });
    expect(
      readFileSync(join(layer.home, ".local/state/cloud-layers/boot.log"), {
        encoding: "utf8",
      }),
    ).toBe("started\n");
  });

  test("runs from the package root when the layer copies no repository", async () => {
    const layer = await layerHome();
    const directory = await installRelease(
      layer,
      "1.0.0",
      'pwd > "$HOME/booted"\n',
    );
    await rm(join(directory, "repos"), { recursive: true });
    await recordApplied(layer, "1.0.0");

    expect((await runBoot(layer)).exitCode).toBe(0);
    expect(readFileSync(join(layer.home, "booted"), "utf8").trim()).toBe(
      directory,
    );
  });

  test("waits for the applied.json of this session start", async () => {
    const layer = await layerHome();
    await installRelease(layer, "2.0.0", 'echo 2.0.0 > "$HOME/booted"\n');
    await recordApplied(layer, "1.0.0", {
      applied_at: "2026-01-01T00:00:00Z",
    });

    const boot = startBoot(layer, { CLOUD_LAYERS_BOOT_WAIT_SECONDS: "15" });
    await Bun.sleep(1500);
    expect(existsSync(join(layer.home, "booted"))).toBe(false);
    await recordApplied(layer, "2.0.0");

    expect((await boot.finished).exitCode).toBe(0);
    expect(readFileSync(join(layer.home, "booted"), "utf8")).toBe("2.0.0\n");
  });

  test("ends quietly when this session start records no layer in time", async () => {
    const layer = await layerHome();
    await installRelease(layer, "1.0.0", 'touch "$HOME/booted"\n');
    await recordApplied(layer, "1.0.0", {
      applied_at: "2026-01-01T00:00:00Z",
    });

    const boot = await runBoot(layer, { CLOUD_LAYERS_BOOT_WAIT_SECONDS: "1" });

    expect(boot).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(existsSync(join(layer.home, "booted"))).toBe(false);
    expect(
      existsSync(join(layer.home, ".local/state/cloud-layers/boot.json")),
    ).toBe(false);
  });

  test.each([
    ["layers are off", {}, { CLOUD_LAYERS: "" }],
    ["no store is set", {}, { CLOUD_ARTIFACTS_URL: "" }],
    ["no layer applied", { status: "none" }, {}],
    ["the layer has no boot script", { boot: "" }, {}],
  ])("does nothing when %s", async (_case, applied, environment) => {
    const layer = await layerHome();
    await installRelease(layer, "1.0.0", 'touch "$HOME/booted"\n');
    await recordApplied(layer, "1.0.0", applied);

    const boot = await runBoot(layer, environment);

    expect(boot).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(existsSync(join(layer.home, "booted"))).toBe(false);
  });

  test("runs once per machine and version, whatever the outcome", async () => {
    const layer = await layerHome();
    const script = 'echo run >> "$HOME/runs"\nexit 4\n';
    await installRelease(layer, "1.0.0", script);
    await installRelease(layer, "2.0.0", script);
    const runs = () =>
      readFileSync(join(layer.home, "runs"), "utf8").trim().split("\n");

    await recordApplied(layer, "1.0.0");
    expect((await runBoot(layer)).exitCode).toBe(2);
    await recordApplied(layer, "1.0.0");
    expect(await runBoot(layer)).toEqual({
      exitCode: 0,
      stdout: "",
      stderr: "",
    });
    expect(runs()).toHaveLength(1);

    await recordApplied(layer, "2.0.0");
    expect((await runBoot(layer)).exitCode).toBe(2);
    expect(runs()).toHaveLength(2);
    expect(bootRecord(layer)).toMatchObject({ version: "2.0.0" });
  });

  test("wakes Claude with the end of the log when the boot script fails", async () => {
    const layer = await layerHome();
    await installRelease(
      layer,
      "1.0.0",
      'for line in $(seq 1 25); do echo "line $line"; done\necho "composer failed" >&2\nexit 3\n',
    );
    await recordApplied(layer, "1.0.0");

    const boot = await runBoot(layer);
    const log = join(layer.home, ".local/state/cloud-layers/boot.log");

    expect(boot.exitCode).toBe(2);
    expect(boot.stdout).toBe("");
    expect(boot.stderr).toStartWith(
      `cloud-layers: the boot script of ${PACKAGE} 1.0.0 failed with exit code 3 after `,
    );
    expect(boot.stderr).toContain(
      `The rest of the layer applied. The last lines of ${log}:\n\n`,
    );
    expect(boot.stderr).toEndWith("line 25\ncomposer failed\n");
    expect(boot.stderr).not.toContain("line 6\n");
    expect(bootRecord(layer)).toMatchObject({
      status: "failed",
      exit_code: 3,
      log,
    });
  });

  test.skipIf(Bun.which("timeout") === null)(
    "stops a boot script that runs past its limit",
    async () => {
      const layer = await layerHome();
      await installRelease(
        layer,
        "1.0.0",
        'echo waiting\nsleep 30\ntouch "$HOME/booted"\n',
      );
      await recordApplied(layer, "1.0.0");

      const boot = await runBoot(layer, { CLOUD_LAYERS_BOOT_SECONDS: "1" });

      expect(boot.exitCode).toBe(2);
      expect(boot.stderr).toStartWith(
        `cloud-layers: the boot script of ${PACKAGE} 1.0.0 ran past its 1-second limit and was stopped after `,
      );
      expect(boot.stderr).toEndWith("waiting\n");
      expect(existsSync(join(layer.home, "booted"))).toBe(false);
      expect(bootRecord(layer)).toMatchObject({
        status: "timed-out",
        exit_code: 124,
      });
    },
  );

  test("ends while a service the boot script started keeps running", async () => {
    const layer = await layerHome();
    await installRelease(
      layer,
      "1.0.0",
      'sleep 30 &\necho $! > "$HOME/service.pid"\n',
    );
    await recordApplied(layer, "1.0.0");
    const started = Date.now();

    const boot = await runBoot(layer);
    const pid = Number(
      readFileSync(join(layer.home, "service.pid"), "utf8").trim(),
    );
    services.push(pid);

    expect(boot.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(() => process.kill(pid, 0)).not.toThrow();
  });
});
