/// <reference lib="webworker" />

import { serveDeflateWorker } from "#src/codec/parallel.ts";

const scope = self as DedicatedWorkerGlobalScope;
const mode = new URL(scope.location.href).searchParams.get("mode");
if (mode === "invalid") {
  scope.addEventListener("message", () => scope.postMessage({ job: -1, blocks: [] }));
} else if (mode !== "silent") {
  let released = false;
  let held: (() => void) | undefined;
  if (mode === "slow") {
    scope.addEventListener("message", (event) => {
      if (!event.data?.release) return;
      event.stopImmediatePropagation();
      released = true;
      held?.();
      held = undefined;
    });
  }
  serveDeflateWorker({
    addEventListener: scope.addEventListener.bind(scope),
    removeEventListener: scope.removeEventListener.bind(scope),
    postMessage(reply, transfer?: Transferable[] | StructuredSerializeOptions) {
      const send = () => scope.postMessage(reply, Array.isArray(transfer) ? { transfer } : transfer);
      if (mode === "slow" && reply.job === 0 && !released) held = send;
      else send();
    },
  });
}
