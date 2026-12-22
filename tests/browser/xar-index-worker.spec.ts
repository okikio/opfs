import { expect, test } from "@playwright/test";
import fixtures from "../fixtures/xar/independent.json" with { type: "json" };

const fixture = fixtures.objects.find(({ algorithm, compression }) =>
  algorithm === "sha256" && compression === "gzip"
)!;
const modes = [
  { backend: "portable", variant: "scalar", delivery: "inline", transport: "transfer" },
  { backend: "portable", variant: "scalar", delivery: "inline", transport: "shared" },
  ...(["scalar", "simd"] as const).flatMap((variant) =>
    (["raw", "inline", "gzip"] as const).flatMap((delivery) => [
      { backend: "wasm", variant, delivery, transport: "transfer" as const },
      { backend: "wasm", variant, delivery, transport: "shared" as const },
      { backend: "shared-wasm", variant, delivery, transport: "shared" as const },
    ])
  ),
] as const;

for (const mode of modes) {
  test(
    "indexes XAR in a " + [mode.backend, mode.variant, mode.delivery, mode.transport].join(" ") + " Worker",
    async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const result = await page.evaluate(async ({ base64, mode }) => {
        const { indexXarWorker } = await import(
          "/src/archive/xar/mod.ts" as string
        ) as typeof import("../../src/archive/xar/mod.ts");
        const { compileEmbeddedSharedWasm, compileSharedWasm, indexSharedXar } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const bytes = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
        const heap = 28 + Number(new DataView(bytes.buffer).getBigUint64(8));
        // The file byte is corrupt, but the verified TOC remains readable.
        bytes[heap + 51] = bytes[heap + 51]! ^ 1;
        let retired = 0;
        const createWorker = () => {
          const query = new URLSearchParams(mode);
          const worker = new Worker("/tests/browser/fixtures/xar.worker.ts?" + query, { type: "module" });
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage: worker.postMessage.bind(worker),
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        };
        const index = mode.backend === "shared-wasm"
          ? await indexSharedXar(bytes, {
            createWorker,
            module: mode.delivery === "raw"
              ? await compileSharedWasm(
                await fetch("/src/native/shared/opfs" + (mode.variant === "simd" ? "-simd" : "") + ".wasm"),
              )
              : await compileEmbeddedSharedWasm(mode.variant, mode.delivery),
          })
          : await indexXarWorker(bytes, {
            createWorker,
            transport: mode.transport as "transfer" | "shared",
          });
        const member = index.entries.find(({ path }) => path === "hello.txt");
        return {
          paths: index.entries.map(({ path }) => path),
          toc: index.toc,
          extent: member?.data,
          attribute: member?.attributes[0]?.checksums?.archived?.algorithm,
          heapMatches: index.heapOffset === heap,
          original: bytes.length,
          retired,
        };
      }, { base64: fixture.base64, mode });
      expect(result).toEqual({
        paths: ["empty", "nested", "nested/data.bin", "hello.txt"],
        toc: { checksum: "sha256", status: "verified" },
        extent: { offset: 51, length: 28, size: 20, encoding: "application/x-gzip" },
        attribute: "sha256",
        heapMatches: true,
        original: 1368,
        retired: 1,
      });
    },
  );
}

test("XAR index Workers reject a corrupt TOC and release their endpoints", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async (base64) => {
    const { indexXarWorker } = await import(
      "/src/archive/xar/mod.ts" as string
    ) as typeof import("../../src/archive/xar/mod.ts");
    const { compileEmbeddedSharedWasm, indexSharedXar } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const bytes = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
    const heap = 28 + Number(new DataView(bytes.buffer).getBigUint64(8));
    bytes[heap] = bytes[heap]! ^ 1;
    const module = await compileEmbeddedSharedWasm();
    const outcomes = [];
    for (const backend of ["portable", "wasm", "shared-wasm"] as const) {
      let retired = 0;
      const createWorker = () => {
        const worker = new Worker("/tests/browser/fixtures/xar.worker.ts?backend=" + backend + "&delivery=inline", {
          type: "module",
        });
        return {
          addEventListener: worker.addEventListener.bind(worker),
          removeEventListener: worker.removeEventListener.bind(worker),
          postMessage: worker.postMessage.bind(worker),
          terminate() {
            retired++;
            worker.terminate();
          },
        };
      };
      const request = backend === "shared-wasm"
        ? indexSharedXar(bytes, { module, createWorker })
        : indexXarWorker(bytes, { createWorker });
      const outcome = await request.then(() => "success", (error: { code?: string }) => error.code);
      outcomes.push({ outcome, retired });
    }
    return outcomes;
  }, fixture.base64);
  expect(results).toEqual(Array.from({ length: 3 }, () => ({ outcome: "checksum-mismatch", retired: 1 })));
});
