/** Serve the installed Lzip adapter over one dedicated test thread. */
import { parentPort } from "node:worker_threads";
import { serveSharedLzipWorker } from "@okikio/opfs/native/shared";

const scope = new EventTarget();
scope.postMessage = (value) => parentPort.postMessage(value);
serveSharedLzipWorker(scope);
parentPort.on("message", (data) => scope.dispatchEvent(new MessageEvent("message", { data })));
