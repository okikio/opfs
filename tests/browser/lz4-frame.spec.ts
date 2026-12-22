import { expect, test } from "@playwright/test";
import type { Lz4SequenceResultType } from "../../src/codec/lz4/mod.ts";
import type { Lz4RequestType } from "./fixtures/lz4-frame.worker.ts";

test("mixed LZ4 whole-sequence sessions run in private Wasm Workers", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const legacy = [2, 33, 76, 24, 2, 0, 0, 0, 16, 97];
  const modern = [4, 34, 77, 24, 96, 64, 130, 2, 0, 0, 0, 16, 98, 0, 0, 0, 0];
  const fixture = [...legacy, ...modern, ...legacy];
  const results = await page.evaluate(async (fixture) => {
    const wire = Uint8Array.from(fixture);
    const results = [];
    for (const variant of ["scalar", "simd"] as const) {
      for (const delivery of ["raw", "inline", "gzip"] as const) {
        for (const shared of [false, true]) {
          const input = shared ? new SharedArrayBuffer(wire.length) : wire.slice().buffer;
          const output = shared ? new SharedArrayBuffer(3) : undefined;
          if (shared) new Uint8Array(input).set(wire);
          const worker = new Worker("/tests/browser/fixtures/lz4-frame.worker.ts", { type: "module" });
          try {
            const reply = new Promise<{ output?: Uint8Array; receipt?: Lz4SequenceResultType; error?: string }>(
              (resolve, reject) => {
                worker.onmessage = ({ data }) => resolve(data);
                worker.onerror = (event) => reject(new Error(event.message || "Could not load the LZ4 Worker."));
              },
            );
            const job: Lz4RequestType = {
              input,
              variant,
              delivery,
              length: 3,
              mixed: true,
              ...(output ? { output } : {}),
            };
            worker.postMessage(job, shared ? [] : [input as ArrayBuffer]);
            const received = await reply;
            if (received.error) throw new Error(received.error);
            const bytes = output ? new Uint8Array(output) : received.output;
            results.push({
              shared,
              ownership: shared ? input.byteLength === wire.length : input.byteLength === 0,
              bytes: bytes && Array.from(bytes),
              frames: received.receipt?.frames,
              legacyFrames: received.receipt?.legacyFrames,
              sourceBytes: received.receipt?.work.sourceBytes,
            });
          } finally {
            worker.terminate();
          }
        }
      }
    }
    return results;
  }, fixture);
  expect(results).toHaveLength(12);
  for (const result of results) {
    expect(result).toEqual({
      ...result,
      ownership: true,
      bytes: [97, 98, 97],
      frames: 1,
      legacyFrames: 2,
      sourceBytes: fixture.length,
    });
  }
});

test("LZ4 frame readers agree across transfers and shared buffers", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const records = await page.evaluate(async () => {
    const { lz4Frames } = await import(
      "/tests/harness/lz4-frame.ts" as string
    ) as typeof import("../harness/lz4-frame.ts");
    const response = await fetch("/crates/core/tests/fixtures/lz4-frame.tsv");
    if (!response.ok) throw new Error("Missing LZ4 wire corpus.");
    const fixtures = lz4Frames(await response.text()).filter(({ profile }) =>
      profile === "linked" || profile === "stored"
    );
    const records = [];
    for (const { wire, plain } of fixtures) {
      for (const variant of ["typescript", "scalar", "simd"] as const) {
        for (const delivery of variant === "typescript" ? ["raw"] as const : ["raw", "inline", "gzip"] as const) {
          for (const shared of [false, true]) {
            const input = shared ? new SharedArrayBuffer(wire.length) : wire.slice().buffer;
            const output = shared ? new SharedArrayBuffer(plain.length) : undefined;
            if (shared) new Uint8Array(input).set(wire);
            const worker = new Worker("/tests/browser/fixtures/lz4-frame.worker.ts", { type: "module" });
            try {
              const reply = new Promise<{ output?: Uint8Array; error?: string }>((resolve, reject) => {
                worker.onmessage = ({ data }) => resolve(data);
                worker.onerror = (event) => reject(new Error(event.message || "Could not load the LZ4 Worker."));
              });
              const job: Lz4RequestType = {
                input,
                variant,
                delivery,
                length: plain.length,
                ...(output ? { output } : {}),
              };
              worker.postMessage(job, shared ? [] : [input as ArrayBuffer]);
              const received = await reply;
              if (received.error) throw new Error(received.error);
              const bytes = output ? new Uint8Array(output) : received.output!;
              records.push({
                exact: bytes.length === plain.length && bytes.every((value, at) => value === plain[at]),
                detached: input.byteLength === 0,
                shared,
                variant,
                delivery,
              });
            } finally {
              worker.terminate();
            }
          }
        }
      }
    }
    return records;
  });
  expect(records).toHaveLength(28);
  for (const record of records) expect(record).toEqual({ ...record, exact: true, detached: !record.shared });
});

test("LZ4 frame ABI verifies independent lanes in one shared Wasm memory", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const records = await page.evaluate(async () => {
    const { lz4Frames } = await import(
      "/tests/harness/lz4-frame.ts" as string
    ) as typeof import("../harness/lz4-frame.ts");
    const { readShared } = await import(
      "/tests/browser/fixtures/wasm.shared.ts" as string
    ) as typeof import("./fixtures/wasm.shared.ts");
    const response = await fetch("/crates/core/tests/fixtures/lz4-frame.tsv");
    if (!response.ok) throw new Error("Missing LZ4 wire corpus.");
    const frames = lz4Frames(await response.text()).filter(({ plain }) => plain.length > 0);
    const { wire, plain } = frames.find(({ profile }) => profile === "stored")!;
    const invalid = wire.slice();
    invalid[19] = invalid[19]! ^ 1;
    const calls = frames.map(({ plain }, source) => ({ source, offset: 0, size: plain.length }));
    const results = await readShared("lz4-frame", [...frames.map(({ wire }) => wire), invalid], [
      ...calls,
      { source: frames.length, offset: 0, size: plain.length },
    ]);
    return results.map(({ statuses, outputs, variant, delivery }) => ({
      variant,
      delivery,
      statuses,
      exact: frames.every(({ plain }, i) => outputs[i]!.every((value, at) => value === plain[at])),
      refusedUntouched: outputs[frames.length]!.every((value) => value === 0xa5),
    }));
  });
  expect(records).toHaveLength(6);
  for (const record of records) {
    expect(record).toEqual({ ...record, statuses: [0, 0, 0, 0, -12], exact: true, refusedUntouched: true });
  }
});

test("native LZ4 sequences verify scalar and SIMD Wasm deliveries", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/index.html");
  const records = await page.evaluate(async () => {
    const { lz4Frames } = await import(
      "/tests/harness/lz4-frame.ts" as string
    ) as typeof import("../harness/lz4-frame.ts");
    const { createLz4SequenceDecoder } = await import(
      "/src/codec/lz4/mod.ts" as string
    ) as typeof import("../../src/codec/lz4/mod.ts");
    const { createWasmNative } = await import(
      "/src/native/wasm.ts" as string
    ) as typeof import("../../src/native/wasm.ts");
    const { createRawEmbeddedWasmNative } = await import(
      "/src/native/embedded-raw.ts" as string
    ) as typeof import("../../src/native/embedded-raw.ts");
    const { createEmbeddedWasmNative } = await import(
      "/src/native/embedded.ts" as string
    ) as typeof import("../../src/native/embedded.ts");
    const response = await fetch("/crates/core/tests/fixtures/lz4-frame.tsv");
    if (!response.ok) throw new Error("Missing LZ4 wire corpus.");
    const [first, second] = lz4Frames(await response.text()).filter(({ profile }) =>
      profile === "linked" || profile === "unchecked"
    );
    const skip = Uint8Array.of(0x50, 0x2a, 0x4d, 0x18, 1, 0, 0, 0, 0xff);
    const observed = [];
    for (const variant of ["scalar", "simd"] as const) {
      for (const delivery of ["raw", "inline", "gzip"] as const) {
        const file = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
        using native = delivery === "raw"
          ? await createWasmNative(await fetch(`/src/native/${file}`))
          : delivery === "inline"
          ? await createRawEmbeddedWasmNative(variant)
          : await createEmbeddedWasmNative(variant);
        const source = new Blob([first!.wire, skip, second!.wire]).stream();
        const reader = createLz4SequenceDecoder(source, { native, sequenceBackend: "native", maxFrames: 3 });
        const decoded = new Uint8Array(await new Response(reader.stream).arrayBuffer());
        observed.push({
          variant,
          delivery,
          exact: decoded.length === first!.plain.length + second!.plain.length &&
            first!.plain.every((byte, i) => byte === decoded[i]) &&
            second!.plain.every((byte, i) => byte === decoded[i + first!.plain.length]),
          unlocked: !source.locked,
          receipt: await reader.finished,
        });
      }
    }
    return observed;
  });
  expect(records).toHaveLength(6);
  for (const record of records) {
    expect(record).toMatchObject({
      exact: true,
      unlocked: true,
      receipt: { status: "complete", frames: 2, verifiedFrames: 1, skippedFrames: 1, skippedBytes: 1 },
    });
  }
});

test("whole-frame Wasm decoders resolve dictionary IDs before expanding each member", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/index.html");
  const records = await page.evaluate(async () => {
    const { createLz4SequenceDecoder } = await import(
      "/src/codec/lz4/mod.ts" as string
    ) as typeof import("../../src/codec/lz4/mod.ts");
    const { createWasmNative } = await import(
      "/src/native/wasm.ts" as string
    ) as typeof import("../../src/native/wasm.ts");
    const { createRawEmbeddedWasmNative } = await import(
      "/src/native/embedded-raw.ts" as string
    ) as typeof import("../../src/native/embedded-raw.ts");
    const { createEmbeddedWasmNative } = await import(
      "/src/native/embedded.ts" as string
    ) as typeof import("../../src/native/embedded.ts");
    const corpus: typeof import("../fixtures/lz4/dictionary.json")["default"] = await (
      await fetch("/tests/fixtures/lz4/dictionary.json")
    ).json();
    const decode = (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
    const dictionary = decode(corpus.dictionary);
    const plain = decode(corpus.plain);
    const records = [];
    for (const variant of ["scalar", "simd"] as const) {
      for (const delivery of ["raw", "inline", "gzip"] as const) {
        const file = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
        using native = delivery === "raw"
          ? await createWasmNative(await fetch(`/src/native/${file}`))
          : delivery === "inline"
          ? await createRawEmbeddedWasmNative(variant)
          : await createEmbeddedWasmNative(variant);
        const seen: (number | undefined)[] = [];
        const decoder = createLz4SequenceDecoder(
          new Blob([decode(corpus.independent), decode(corpus.untagged), decode(corpus.linked)]).stream(),
          {
            native,
            sequenceBackend: "native",
            outputChunkBytes: 29,
            dictionary(id) {
              seen.push(id);
              return dictionary;
            },
          },
        );
        const bytes = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
        const receipt = await decoder.finished;
        records.push({
          exact: bytes.length === plain.length * 3 &&
            bytes.every((byte, index) => byte === plain[index % plain.length]),
          selected: seen.length === 3 && seen[0] === corpus.id && seen[1] === undefined && seen[2] === corpus.id,
          frames: receipt.frames,
          verifiedFrames: receipt.verifiedFrames,
        });
      }
    }
    return records;
  });
  expect(records).toHaveLength(6);
  for (const record of records) expect(record).toEqual({ exact: true, selected: true, frames: 3, verifiedFrames: 3 });
});
