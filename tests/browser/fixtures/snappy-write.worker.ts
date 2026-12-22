/// <reference lib="webworker" />
import { serveSnappyWriteWorker } from "../../../src/archive/snappy.ts";

serveSnappyWriteWorker(globalThis, async () => {
  const parameters = new URL(globalThis.location.href).searchParams;
  const variant = parameters.get("variant") === "simd" ? "simd" : "scalar";
  switch (parameters.get("delivery")) {
    case "inline": {
      const { createRawEmbeddedWasmNative } = await import("../../../src/native/embedded-raw.ts");
      return await createRawEmbeddedWasmNative(variant);
    }
    case "gzip": {
      const { createEmbeddedWasmNative } = await import("../../../src/native/embedded.ts");
      return await createEmbeddedWasmNative(variant);
    }
    default: {
      const { createWasmNative } = await import("../../../src/native/wasm.ts");
      return await createWasmNative(
        await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"),
      );
    }
  }
});
