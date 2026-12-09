#!/usr/bin/env bun

// ShellCheck, which @vscode-shellcheck/shellcheck-wasm compiles to
// WebAssembly, so `bun install` brings it at the version bun.lock pins.
// As a command it takes ShellCheck's own arguments and standard input,
// which is how actionlint runs it on the scripts in workflows.
import { readdir, readFile, stat } from "node:fs/promises";
import { Worker } from "node:worker_threads";

import {
  createShellCheck,
  type FileType,
  type LintResult,
  type ShellCheckFileSystem,
  wasmUrl,
} from "@vscode-shellcheck/shellcheck-wasm";

const FILE_SYSTEM_ERRORS = new Map([
  ["ENOENT", "FileNotFound"],
  ["ENOTDIR", "FileNotADirectory"],
  ["EISDIR", "FileIsADirectory"],
  ["EACCES", "NoPermissions"],
  ["EPERM", "NoPermissions"],
]);

function fileType(entry: {
  isFile(): boolean;
  isDirectory(): boolean;
}): FileType {
  if (entry.isFile()) {
    return "file";
  }

  return entry.isDirectory() ? "directory" : "other";
}

// The runner reads the `code` of a failure to tell ShellCheck why a path
// can't be read.
async function hostCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }

    const code = "code" in error ? String(error.code) : "";

    throw Object.assign(new Error(error.message, { cause: error }), {
      code: FILE_SYSTEM_ERRORS.get(code) ?? code,
    });
  }
}

/**
 * The host's own paths, read-only, so ShellCheck reads files and
 * .shellcheckrc as the native binary would.
 */
export const hostFileSystem: ShellCheckFileSystem = {
  stat: (path) =>
    hostCall(async () => {
      const stats = await stat(path);

      return { type: fileType(stats), size: stats.size, mtime: stats.mtimeMs };
    }),
  readFile: (path) =>
    hostCall(async () => new Uint8Array(await readFile(path))),
  readDirectory: (path) =>
    hostCall(async () =>
      (await readdir(path, { withFileTypes: true })).map(
        (entry): [string, FileType] => [entry.name, fileType(entry)],
      ),
    ),
};

/**
 * Runs ShellCheck once with these arguments, in the working directory,
 * and returns what it printed and its exit code: 0 with no findings, 1
 * with findings, 2 or more when it couldn't check the input.
 */
export async function runShellCheck(
  args: readonly string[],
  { stdin = "", cwd = process.cwd() } = {},
): Promise<LintResult> {
  const shellcheck = createShellCheck({
    module: WebAssembly.compile(await readFile(wasmUrl)),
    createWorker() {
      const worker = new Worker(
        new URL("shellcheck-worker.ts", import.meta.url),
      );

      return {
        // A Worker's postMessage takes a transfer list, and no target origin.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        postMessage: (message) => worker.postMessage(message),
        onMessage: (listener) => worker.on("message", listener),
        onError: (listener) => worker.on("error", listener),
        onExit: (listener) => worker.on("exit", listener),
        terminate: () => worker.terminate(),
      };
    },
  });

  try {
    return await shellcheck.lint({
      args,
      stdin,
      env: { PWD: cwd },
      fs: hostFileSystem,
    });
  } finally {
    await shellcheck.dispose();
  }
}

/** Runs ShellCheck as its command line would, and returns its exit code. */
export async function main(args = process.argv.slice(2)): Promise<number> {
  // ShellCheck reads standard input only for the file argument "-".
  const stdin = args.includes("-") ? await Bun.stdin.text() : "";
  const { stdout, stderr, exitCode } = await runShellCheck(args, { stdin });

  process.stdout.write(stdout);
  process.stderr.write(stderr);

  return exitCode;
}

if (import.meta.main) {
  process.exit(await main());
}
