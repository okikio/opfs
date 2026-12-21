/// <reference lib="webworker" />
import { serveOpfsPort } from "../../../src/worker/server.ts";

declare const self: DedicatedWorkerGlobalScope & { readonly document?: unknown; readonly parent?: unknown };
const mount = new URL(self.location.href).searchParams.get("mount");
if (!mount) throw new Error("Port test requires a mount.");
const serve = serveOpfsPort({ mount });

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (event.data !== "opfs-session" || event.ports.length !== 1) return;
  if (self.document !== undefined && (event.source !== self.parent || event.origin !== self.location.origin)) {
    return;
  }
  serve(event.ports[0]!);
});
