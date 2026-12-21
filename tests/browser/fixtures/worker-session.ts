/// <reference lib="webworker" />
import { serveOpfsWorker } from "../../../src/worker/server.ts";

declare const self: SharedWorkerGlobalScope;
const mount = new URL(self.location.href).searchParams.get("mount");
if (!mount) throw new Error("Worker test requires a mount.");
self.addEventListener("connect", serveOpfsWorker({ mount, idleTimeoutMs: 1500 }));
