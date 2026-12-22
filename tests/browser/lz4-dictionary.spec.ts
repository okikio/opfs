import { expect, test } from "@playwright/test";

const engines = [
  ["portable", "typescript"],
  ...["scalar", "simd"].flatMap((variant) => ["raw", "inline", "gzip"].map((delivery) => [variant, delivery])),
];
for (const transport of ["transfer", "shared"] as const) {
  for (const [variant, delivery] of engines) {
    test(`LZ4 dictionary history reaches ${variant} ${delivery} ${transport} Workers`, async ({ page }) => {
      await page.goto(
        transport === "shared" ? "/tests/browser/fixtures/xz.html" : "/tests/browser/fixtures/index.html",
      );
      const outcome = await page.evaluate(async ({ transport, variant, delivery }) => {
        const { createParallelLz4Decoder } = await import(
          "/src/codec/lz4/mod.ts" as string
        ) as typeof import("../../src/codec/lz4/mod.ts");
        const response = await fetch("/tests/fixtures/lz4/dictionary.json");
        if (!response.ok) throw new Error("Missing native LZ4 dictionary fixture.");
        const fixture = await response.json() as typeof import("../fixtures/lz4/dictionary.json");
        const bytes = (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
        const wire = bytes(fixture.independent);
        const preset = bytes(fixture.dictionary);
        const plain = bytes(fixture.plain);
        const source = new Blob([wire]).stream();
        let opened = 0;
        const decoder = createParallelLz4Decoder(source, {
          dictionary: (id) => id === fixture.id ? preset : undefined,
          transport,
          createWorker() {
            opened++;
            return new Worker(
              `/tests/browser/fixtures/lz4-block.worker.ts?variant=${variant}&delivery=${delivery}`,
              { type: "module" },
            );
          },
        });
        const actual = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
        const receipt = await decoder.finished;
        return {
          exact: actual.length === plain.length && actual.every((value, index) => value === plain[index]),
          opened,
          unlocked: !source.locked,
          integrity: receipt.integrity,
          dictionaryId: receipt.header?.dictionaryId,
          expectedId: fixture.id,
        };
      }, { transport, variant, delivery });
      expect(outcome).toMatchObject({
        exact: true,
        opened: 2,
        unlocked: true,
        integrity: "checksum-verified",
        dictionaryId: outcome.expectedId,
      });
    });
  }
}

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`LZ4 dictionary members reuse ${variant} ${delivery} shared Wasm lanes`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const outcome = await page.evaluate(async ({ variant, delivery }) => {
        const { compileEmbeddedSharedWasm, compileSharedWasm, createSharedParallelLz4SequenceDecoder } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const response = await fetch("/tests/fixtures/lz4/dictionary.json");
        if (!response.ok) throw new Error("Missing native LZ4 dictionary fixture.");
        const fixture = await response.json() as typeof import("../fixtures/lz4/dictionary.json");
        const ordinaryResponse = await fetch("/tests/fixtures/lz4/parallel.json");
        if (!ordinaryResponse.ok) throw new Error("Missing ordinary LZ4 fixture.");
        const ordinary = await ordinaryResponse.json() as typeof import("../fixtures/lz4/parallel.json");
        const bytes = (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
        const preset = bytes(fixture.dictionary);
        const dictionaryPlain = bytes(fixture.plain);
        const source = new Blob([bytes(fixture.independent), bytes(ordinary.wire), bytes(fixture.independent)])
          .stream();
        const asset = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${asset}`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        const ids: (number | undefined)[] = [];
        let opened = 0;
        const reader = createSharedParallelLz4SequenceDecoder(source, {
          module,
          maxBlockBytes: 65536,
          dictionary(id) {
            ids.push(id);
            return id === fixture.id ? preset : undefined;
          },
          createWorker() {
            opened++;
            return new Worker("/tests/browser/fixtures/shared-lz4-block.worker.ts", { type: "module" });
          },
        });
        const decoded = new Uint8Array(await new Response(reader.stream).arrayBuffer());
        const ordinaryBody = decoded.subarray(dictionaryPlain.length, decoded.length - dictionaryPlain.length);
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", ordinaryBody));
        return {
          exactPresets: decoded.length === ordinary.decoded + 2 * dictionaryPlain.length &&
            dictionaryPlain.every((byte, index) =>
              byte === decoded[index] && byte === decoded[decoded.length - dictionaryPlain.length + index]
            ),
          exactOrdinary: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("") === ordinary.sha256,
          opened,
          ids,
          expectedId: fixture.id,
          receipt: await reader.finished,
        };
      }, { variant, delivery });
      expect(outcome).toMatchObject({
        exactPresets: true,
        exactOrdinary: true,
        opened: 2,
        ids: [outcome.expectedId, undefined, outcome.expectedId],
        receipt: { frames: 3, verifiedFrames: 3, blocks: 9 },
      });
    });
  }
}
