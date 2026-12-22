import { expect, test } from "@playwright/test";
import fixtures from "../fixtures/xar/independent.json" with { type: "json" };

const archive = fixtures.objects.find(({ algorithm, compression }) =>
  algorithm === "sha256" && compression === "gzip"
)!;
const expected = { text: "XAR ora", archived: "verified", extracted: "verified", original: 1368, retired: 1 };

test("XAR workers retire on refusal, timeout and cancellation", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async (base64) => {
    const { readXarWorker } = await import(
      "/src/archive/xar/mod.ts" as string
    ) as typeof import("../../src/archive/xar/mod.ts");
    const { compileEmbeddedSharedWasm, readSharedXar } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const module = await compileEmbeddedSharedWasm();
    const original = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
    const damaged = original.slice();
    const digest = 28 + Number(new DataView(damaged.buffer).getBigUint64(8));
    damaged[digest] = damaged[digest]! ^ 1;
    const results = [];
    for (const sharedWasm of [false, true]) {
      for (const mode of ["checksum", "timeout", "abort", "retry"] as const) {
        let posted = 0;
        let retired = 0;
        const abort = new AbortController();
        const reason = new Error("XAR selection cancelled");
        const options = {
          signal: abort.signal,
          replyTimeoutMs: mode === "timeout" ? 35 : 3000,
          createWorker() {
            const backend = mode === "timeout" || mode === "abort" ? "silent" : sharedWasm ? "shared-wasm" : "wasm";
            const worker = new Worker(`/tests/browser/fixtures/xar.worker.ts?backend=${backend}&delivery=inline`, {
              type: "module",
            });
            return {
              addEventListener: worker.addEventListener.bind(worker),
              removeEventListener: worker.removeEventListener.bind(worker),
              postMessage(message: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
                posted++;
                worker.postMessage(message, Array.isArray(transfer) ? { transfer } : transfer);
                if (mode === "abort") abort.abort(reason);
              },
              terminate() {
                retired++;
                worker.terminate();
              },
            };
          },
        };
        const bytes = mode === "checksum" ? damaged : original;
        const pending = sharedWasm
          ? readSharedXar(bytes, "hello.txt", 9, 7, { ...options, module })
          : readXarWorker(bytes, "hello.txt", 9, 7, options);
        const outcome = await pending.then(
          (value) => new TextDecoder().decode(value.bytes),
          (error: { code?: string; message?: string }) =>
            error === reason ? "abort" : error.code ?? (error.message?.includes("did not reply") ? "timeout" : "other"),
        );
        results.push({ outcome, posted, retired });
      }
    }
    return results;
  }, archive.base64);
  const modes = [
    { outcome: "checksum-mismatch", posted: 1, retired: 1 },
    { outcome: "timeout", posted: 1, retired: 1 },
    { outcome: "abort", posted: 1, retired: 1 },
    { outcome: "XAR ora", posted: 1, retired: 1 },
  ];
  expect(results).toEqual([...modes, ...modes]);
});

const bzip = fixtures.objects.find(({ compression }) => compression === "bzip2")!;

const lzma = fixtures.objects.find(({ compression }) => compression === "lzma")!;
const xz = fixtures.objects.find(({ compression }) => compression === "xz")!;

for (const member of [archive, bzip, lzma, xz]) {
  for (const variant of ["portable", "scalar", "simd"] as const) {
    for (const delivery of variant === "portable" ? ["inline"] as const : ["raw", "inline", "gzip"] as const) {
      for (const transport of ["transfer", "shared"] as const) {
        test(`reads XAR ${member.compression} in a ${variant} ${delivery} Worker over ${transport}`, async ({ page }) => {
          await page.goto("/tests/browser/fixtures/xz.html");
          const result = await page.evaluate(async ({ base64, variant, delivery, transport }) => {
            const { readXarWorker } = await import(
              "/src/archive/xar/mod.ts" as string
            ) as typeof import("../../src/archive/xar/mod.ts");
            const bytes = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
            let retired = 0;
            const result = await readXarWorker(bytes, "hello.txt", 9, 7, {
              transport,
              createWorker() {
                const backend = variant === "portable" ? "portable" : "wasm";
                const worker = new Worker(
                  `/tests/browser/fixtures/xar.worker.ts?backend=${backend}&variant=${variant}&delivery=${delivery}`,
                  { type: "module" },
                );
                return {
                  addEventListener: worker.addEventListener.bind(worker),
                  removeEventListener: worker.removeEventListener.bind(worker),
                  postMessage: worker.postMessage.bind(worker),
                  terminate() {
                    retired++;
                    worker.terminate();
                  },
                };
              },
            });
            return {
              text: new TextDecoder().decode(result.bytes),
              archived: result.archived,
              extracted: result.extracted,
              original: bytes.length,
              retired,
            };
          }, { base64: member.base64, variant, delivery, transport });
          expect(result).toEqual({ ...expected, original: atob(member.base64).length });
        });
      }
    }
  }
}

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`reads XAR in imported shared ${variant} Wasm memory using ${delivery} delivery`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const result = await page.evaluate(async ({ base64, variant, delivery }) => {
        const { compileEmbeddedSharedWasm, compileSharedWasm, readSharedXar } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/opfs${variant === "simd" ? "-simd" : ""}.wasm`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        const bytes = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
        let retired = 0;
        const result = await readSharedXar(bytes, "hello.txt", 9, 7, {
          module,
          createWorker() {
            const worker = new Worker("/tests/browser/fixtures/xar.worker.ts?backend=shared-wasm", { type: "module" });
            return {
              addEventListener: worker.addEventListener.bind(worker),
              removeEventListener: worker.removeEventListener.bind(worker),
              postMessage: worker.postMessage.bind(worker),
              terminate() {
                retired++;
                worker.terminate();
              },
            };
          },
        });
        return {
          text: new TextDecoder().decode(result.bytes),
          archived: result.archived,
          extracted: result.extracted,
          packedBytes: result.packedBytes,
          decodedBytes: result.decodedBytes,
          original: bytes.length,
          retired,
        };
      }, { base64: archive.base64, variant, delivery });
      expect(result).toEqual({ ...expected, packedBytes: 28, decodedBytes: 20 });
    });
  }
}
