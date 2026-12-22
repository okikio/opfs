import { expect, test } from "@playwright/test";
import fixtures from "../fixtures/xar/independent.json" with { type: "json" };

const archive = fixtures.objects.find(({ algorithm, compression }) =>
  algorithm === "sha256" && compression === "gzip"
)!;

const bzip = fixtures.objects.find(({ compression }) => compression === "bzip2")!;

const lzma = fixtures.objects.find(({ compression }) => compression === "lzma")!;
const xz = fixtures.objects.find(({ compression }) => compression === "xz")!;

for (
  const [member, textPacked] of [
    [archive, 28],
    [bzip, 62],
    [lzma, 44],
    [xz, 76],
  ] as const
) {
  for (const variant of ["scalar", "simd"] as const) {
    for (const delivery of ["file", "raw", "gzip"] as const) {
      test(`reads a verified XAR ${member.compression} member through ${delivery} ${variant} Wasm in the browser`, async ({ page }) => {
        await page.goto("/tests/browser/fixtures/xz.html");
        const result = await page.evaluate(async ({ base64, variant, delivery }) => {
          const { createEmbeddedWasmNative } = await import(
            "/src/native/embedded.ts" as string
          ) as typeof import("../../src/native/embedded.ts");
          const { createRawEmbeddedWasmNative } = await import(
            "/src/native/embedded-raw.ts" as string
          ) as typeof import("../../src/native/embedded-raw.ts");
          const { createWasmNative } = await import(
            "/src/native/wasm.ts" as string
          ) as typeof import("../../src/native/wasm.ts");
          using native = delivery === "gzip"
            ? await createEmbeddedWasmNative(variant)
            : delivery === "raw"
            ? await createRawEmbeddedWasmNative(variant)
            : await createWasmNative(
              await (await fetch(`/src/native/opfs${variant === "simd" ? "-simd" : ""}.wasm`)).arrayBuffer(),
            );
          const archive = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
          const index = native.indexXar(archive);
          const selected = native.readXar(archive, "hello.txt", 9, 7);
          return {
            ...selected,
            bytes: new TextDecoder().decode(selected.bytes),
            paths: index.entries.map((entry) => entry.path),
            toc: index.toc,
          };
        }, { base64: member.base64, variant, delivery });
        expect(result).toEqual({
          bytes: "XAR ora",
          packedBytes: textPacked,
          decodedBytes: 20,
          archived: "verified",
          extracted: "verified",
          paths: member.producer === "bsdtar"
            ? ["empty", "hello.txt", "nested", "nested/data.bin"]
            : ["empty", "nested", "nested/data.bin", "hello.txt"],
          toc: { checksum: member.algorithm, status: "verified" },
        });
      });
    }
  }
}

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["file", "raw", "gzip"] as const) {
    test(`pulls positional XAR batches through ${delivery} ${variant} Wasm`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const result = await page.evaluate(async ({ variant, delivery, base64 }) => {
        const { createEmbeddedWasmNative } = await import(
          "/src/native/embedded.ts" as string
        ) as typeof import("../../src/native/embedded.ts");
        const { createRawEmbeddedWasmNative } = await import(
          "/src/native/embedded-raw.ts" as string
        ) as typeof import("../../src/native/embedded-raw.ts");
        const { createWasmNative } = await import(
          "/src/native/wasm.ts" as string
        ) as typeof import("../../src/native/wasm.ts");
        using native = delivery === "gzip"
          ? await createEmbeddedWasmNative(variant)
          : delivery === "raw"
          ? await createRawEmbeddedWasmNative(variant)
          : await createWasmNative(
            await (await fetch(`/src/native/opfs${variant === "simd" ? "-simd" : ""}.wasm`)).arrayBuffer(),
          );

        const prefix = new Uint8Array(
          await (await fetch(
            "/crates/core/tests/fixtures/xar/sparse-prefix.xar",
          )).arrayBuffer(),
        );
        const member = prefix.length + 2 ** 32 + 123;
        const observed: [number, number][] = [];
        const source = {
          size: member + 65553,
          stability: "caller" as const,
          async read(offset: number, length: number) {
            await Promise.resolve();
            observed.push([offset, length]);
            if (offset < prefix.length) return prefix.subarray(offset, offset + length);
            if (offset < member || length > 65536) throw new Error("source read outside the fixture");
            return new Uint8Array(length).fill(offset === member + 8 ? 65 : 66);
          },
        };
        const first = { path: "sparse", offset: 8, length: 4 };
        const second = { path: "sparse", offset: 4, length: 1 };
        const selections = await native.readXarBatchAt(source, [first, second]);
        const windows = observed.splice(0);
        let failed = false;
        try {
          await native.readXarBatchAt({
            ...source,
            async read(offset, length) {
              return offset === member + 65536 ? new Uint8Array(2) : await source.read(offset, length);
            },
          }, [first, { ...second, offset: 0, length: 65553 }]);
        } catch (error) {
          failed = error instanceof RangeError && error.message.includes("short or oversized");
        }
        const retry = await native.readXarBatchAt(source, [second]);
        const compressed = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
        const [verified] = await native.readXarBatchAt({
          size: compressed.length,
          stability: "immutable",
          read: (offset, length) => Promise.resolve(compressed.subarray(offset, offset + length)),
        }, [{ path: "hello.txt", offset: 9, length: 7 }]);
        return {
          bytes: selections.map(({ bytes }) => Array.from(bytes)),
          windows,
          prefixLength: prefix.length,
          member,
          failed,
          retry: Array.from(retry[0]!.bytes),
          compressed: new TextDecoder().decode(verified!.bytes),
          checksum: verified!.extracted,
        };
      }, { variant, delivery, base64: xz.base64 });
      expect(result.bytes).toEqual([[65, 65, 65, 65], [66]]);
      expect(result.windows).toEqual([
        [0, 28],
        [28, result.prefixLength - 28],
        [result.member + 8, 4],
        [result.member + 4, 1],
      ]);
      expect(result.failed).toBe(true);
      expect(result.retry).toEqual([66]);
      expect(result.compressed).toBe("XAR ora");
      expect(result.checksum).toBe("verified");
    });
  }
}
