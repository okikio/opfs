import { expect, test } from "@playwright/test";
import fixtures from "../fixtures/xar/independent.json" with { type: "json" };

const archive = fixtures.objects.find(({ algorithm, compression }) =>
  algorithm === "sha256" && compression === "gzip"
)!;

const bzip = fixtures.objects.find(({ compression }) => compression === "bzip2")!;

for (const member of [archive, bzip]) {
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
          packedBytes: member.compression === "bzip2" ? 62 : 28,
          decodedBytes: 20,
          archived: "verified",
          extracted: "verified",
          paths: ["empty", "nested", "nested/data.bin", "hello.txt"],
          toc: { checksum: member.algorithm, status: "verified" },
        });
      });
    }
  }
}
