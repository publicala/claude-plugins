// The Worker that scripts/shellcheck.ts starts: it runs each lint on a
// fresh instance of the WebAssembly module.
import { parentPort } from "node:worker_threads";

import { startWorker } from "@vscode-shellcheck/shellcheck-wasm/worker";

if (parentPort === null) {
  throw new Error(
    "scripts/shellcheck-worker.ts runs as the Worker that scripts/shellcheck.ts starts. Run scripts/shellcheck.ts instead.",
  );
}

const port = parentPort;

startWorker({
  postMessage: (message) => port.postMessage(message),
  onMessage: (listener) => port.on("message", listener),
});
