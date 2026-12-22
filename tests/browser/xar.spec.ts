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
