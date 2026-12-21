/// <reference lib="webworker" />

import { serveDeflateWorker } from "#src/codec/parallel.ts";

const scope = self as DedicatedWorkerGlobalScope;
const params = new URL(scope.location.href).searchParams;
const mode = params.get("mode");
const variant = params.get("variant");
const delivery = params.get("delivery");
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
  serveDeflateWorker(
    {
      addEventListener: scope.addEventListener.bind(scope),
      removeEventListener: scope.removeEventListener.bind(scope),
      postMessage(reply, transfer?: Transferable[] | StructuredSerializeOptions) {
        const send = () => scope.postMessage(reply, Array.isArray(transfer) ? { transfer } : transfer);
        if (mode === "slow" && reply.job === 0 && !released) held = send;
        else send();
      },
    },
    variant === "simd" || variant === "scalar"
      ? {
        async loadWasm() {
          const native = delivery === "inline"
            ? await (await import("#src/native/embedded-raw.ts")).createRawEmbeddedWasmNative(variant)
            : delivery === "gzip"
            ? await (await import("#src/native/embedded.ts")).createEmbeddedWasmNative(variant)
            : await (await import("#src/native/wasm.ts")).createWasmNative(
              await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"),
            );
          if (native.xzSimd !== (variant === "simd") || !native.prepareDeflateBatch) {
            native[Symbol.dispose]();
            throw new Error("The Worker loaded the wrong Wasm build.");
          }
          return native;
        },
      }
      : {},
  );
}
