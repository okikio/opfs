/** Measures the complete fixed gzip stream, including Worker setup and sink consumption. @module */
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";

const server = await createServer({
  configFile: "tests/browser/vite.config.ts",
  server: { host: "127.0.0.1", port: 4178, strictPort: true },
});
try {
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto("http://127.0.0.1:4178/tests/browser/fixtures/xz.html");
    const measure = await page.evaluateHandle(async () => {
      const { compressStream } = await import(
        "/src/codec/native.ts" as string
      ) as typeof import("#src/codec/native.ts");
      const privateModule = await WebAssembly.compileStreaming(fetch("/src/native/opfs-simd.wasm"));
      const sharedModule = await WebAssembly.compileStreaming(fetch("/src/native/shared/opfs-simd.wasm"));
      const script = `
        import { serveDeflateWorker } from "${location.origin}/src/codec/parallel.ts";
        import { createWasmNative } from "${location.origin}/src/native/wasm.ts";
        const configured = Promise.withResolvers();
        self.addEventListener("message", (event) => {
          if (event.data?.module) {
            event.stopImmediatePropagation();
            configured.resolve(event.data.module);
          }
        });
        serveDeflateWorker(self, { loadWasm: () => configured.promise.then(createWasmNative) });
      `;
      const privateUrl = URL.createObjectURL(new Blob([script], { type: "text/javascript" }));
      const size = 8 * 1024 * 1024;
      let seed = 0x13579bdf;
      const sources = {
        entropy: Uint8Array.from({ length: size }, () => {
          seed ^= seed << 13;
          seed ^= seed >>> 17;
          seed ^= seed << 5;
          return seed;
        }),
        repeating: Uint8Array.from({ length: size }, (_, index) => index % 251),
      };
      return async (pattern: "entropy" | "repeating", backend: "ts" | "private" | "shared") => {
        const bytes = sources[pattern];
        let offset = 0;
        const source = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset === bytes.length) return controller.close();
            controller.enqueue(bytes.subarray(offset, offset + 65536));
            offset += 65536;
          },
        }, { highWaterMark: 0 });
        const parallelDeflate = backend === "ts" ? undefined : {
          workers: 4,
          ...(backend === "private"
            ? { memory: "shared" as const }
            : { memory: "wasm-shared" as const, sharedWasm: sharedModule }),
          createWorker() {
            const worker = new Worker(
              backend === "private" ? privateUrl : "/tests/browser/fixtures/parallel.worker.ts",
              { type: "module" },
            );
            if (backend === "private") worker.postMessage({ module: privateModule });
            return worker;
          },
        };
        return (await new Response(compressStream(source, "gzip", {
          parallelDeflate,
          portableCompression: "fixed",
          inputChunkBytes: 65536,
        })).arrayBuffer()).byteLength;
      };
    });
    console.log(
      "Chromium",
      browser.version(),
      "SIMD modules compiled before sampling; worker startup and termination included",
    );
    const patterns = ["entropy", "repeating"] as const;
    const backends = ["ts", "private", "shared"] as const;
    bench("8 MiB $pattern / $backend", function* (
      state: BenchState<{ pattern: typeof patterns[number]; backend: typeof backends[number] }>,
    ) {
      const args = [state.get("pattern"), state.get("backend")] as const;
      yield async () =>
        do_not_optimize(await measure.evaluate((encode, [pattern, backend]) => encode(pattern, backend), args));
    }).args({ pattern: [...patterns], backend: [...backends] });
    await report();
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
