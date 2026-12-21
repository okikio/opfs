/** Measures complete XZ range batches through private Wasm and shared Wasm Workers. @module */
import { execFileSync } from "node:child_process";
import { chromium } from "@playwright/test";
import { bench, do_not_optimize } from "mitata";
import { createServer } from "vite";
import { type BenchState, report } from "#bench/harness/result.ts";

const blockSizes = [1, 4] as const;
const samples = blockSizes.map((blockMiB) => {
  const bytes = Uint8Array.from(
    { length: blockMiB * 4 * 1024 * 1024 },
    (_, at) => ((at % 32749) * 71 + (at >>> 8)) & 255,
  );
  const encoded = execFileSync(
    "xz",
    ["-0", "--threads=1", `--block-size=${blockMiB}MiB`, "--stdout"],
    { input: bytes, maxBuffer: 20 * 1024 * 1024 },
  );
  return { blockMiB, text: encoded.toString("base64") };
});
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
    const measure = await page.evaluateHandle(async (samples) => {
      const { compileSharedWasm, readSharedXz } = await import(
        "/src/native/shared.ts" as string
      ) as typeof import("#src/native/shared.ts");
      const { createWasmNative } = await import(
        "/src/native/wasm.ts" as string
      ) as typeof import("#src/native/wasm.ts");
      const archives = new Map(samples.map(({ blockMiB, text }) => [
        blockMiB,
        Uint8Array.from(atob(text), (byte) => byte.charCodeAt(0)),
      ]));
      const shared = await compileSharedWasm(await fetch("/src/native/shared/opfs-simd.wasm"));
      const separate = await WebAssembly.compileStreaming(fetch("/src/native/opfs-simd.wasm"));
      return async (backend: "private" | "workers", blockMiB: 1 | 4) => {
        const packed = archives.get(blockMiB)!;
        // Each range selects a different independently encoded block.
        const ranges = Array.from({ length: 4 }, (_, at) => ({
          offset: (at + 1) * blockMiB * 1048576 - 65536,
          length: 65536,
        }));
        if (backend === "private") {
          using wasm = await createWasmNative(separate);
          return ranges.map(({ offset, length }) => wasm.readXz(packed, offset, length).length);
        }
        const output = await readSharedXz(packed, ranges, {
          module: shared,
          createWorker: () => new Worker("/tests/browser/fixtures/xz.shared.worker.ts", { type: "module" }),
        });
        return output.map(({ length }) => length);
      };
    }, samples);
    console.log("Chromium", browser.version(), "four disjoint blocks, modules compiled before sampling");
    bench("four 64 KiB ranges / $block MiB blocks / $backend", function* (
      state: BenchState<{ backend: "private" | "workers"; block: typeof blockSizes[number] }>,
    ) {
      const args = { backend: state.get("backend"), block: state.get("block") };
      yield async () =>
        do_not_optimize(await measure.evaluate((read, value) => read(value.backend, value.block), args));
    }).args({ backend: ["private", "workers"], block: [...blockSizes] });
    await report();
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
