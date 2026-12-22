/** Serve an installed Snappy kernel on a dedicated test thread. */
import { parentPort, workerData } from "node:worker_threads";
import { serveSharedSnappyWorker, serveSharedSnappyWriteWorker } from "@okikio/opfs/native/shared";

const scope = new EventTarget();
scope.postMessage = (value) => parentPort.postMessage(value);
const serve = workerData === "write" ? serveSharedSnappyWriteWorker : serveSharedSnappyWorker;
serve(scope);
parentPort.on("message", (data) => scope.dispatchEvent(new MessageEvent("message", { data })));
