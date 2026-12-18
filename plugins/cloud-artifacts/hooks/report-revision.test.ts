import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOOK = join(import.meta.dir, "report-revision.sh");
const REVISION = "0123456789abcdef".repeat(4);

const requests: { method: string; path: string; authorization: string }[] = [];
const store = Bun.serve({
  port: 0,
  fetch(request) {
    requests.push({
      method: request.method,
      path: new URL(request.url).pathname,
      authorization: request.headers.get("Authorization") ?? "",
    });

    return new Response("{}");
  },
});
const directory = await mkdtemp(join(tmpdir(), "report-revision-"));
const revisionFile = join(directory, "setup-revision");

afterAll(async () => {
  await store.stop(true);
  await rm(directory, { recursive: true, force: true });
});

beforeEach(() => {
  requests.length = 0;
});

// Async, so the store in this process can answer while the hook runs.
async function report(environment: Record<string, string> = {}) {
  const hook = Bun.spawn(["sh", HOOK], {
    env: {
      PATH: process.env["PATH"] ?? "",
      CLOUD_ARTIFACTS_URL: `http://localhost:${store.port}/`,
      CLOUD_ARTIFACTS_SETUP_REVISION_FILE: revisionFile,
      ...environment,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    hook.exited,
    new Response(hook.stdout).text(),
    new Response(hook.stderr).text(),
  ]);

  return { exitCode, stdout, stderr };
}

describe("report-revision.sh", () => {
  test("reports the revision the setup script wrote, with the placeholder token", async () => {
    await writeFile(revisionFile, `${REVISION}\n`);

    const result = await report();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
    expect(requests).toEqual([
      {
        method: "PUT",
        path: `/v1/setup-revisions/${REVISION}`,
        authorization: "Bearer network-secret",
      },
    ]);
  });

  test.each([
    ["no revision file", null],
    ["a revision that is not a sha256", "not-a-revision\n"],
    ["an uppercase revision", `${REVISION.toUpperCase()}\n`],
  ])("sends nothing for %s", async (_, content) => {
    await rm(revisionFile, { force: true });
    if (content !== null) {
      await writeFile(revisionFile, content);
    }

    const result = await report();

    expect(result.exitCode).toBe(0);
    expect(requests).toEqual([]);
  });

  test("sends nothing without a store", async () => {
    await writeFile(revisionFile, `${REVISION}\n`);

    expect((await report({ CLOUD_ARTIFACTS_URL: "" })).exitCode).toBe(0);
    expect(requests).toEqual([]);
  });

  test("exits 0 and prints nothing when the store is down", async () => {
    await writeFile(revisionFile, `${REVISION}\n`);

    const result = await report({ CLOUD_ARTIFACTS_URL: "http://localhost:9" });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });
});
