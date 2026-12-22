/** Shared whole-member checks for the C ABI, Node-API and all private Wasm artifacts. @module */
import { expect } from "@std/expect";
import { decodeBase64 } from "@std/encoding/base64";
import { createBlobSource } from "#src/source.ts";
import { createBzipDecoder, createFormatLedger } from "#src/codec/bzip/mod.ts";
import type { BzipOptionsType } from "#src/codec/bzip/mod.ts";
import type { Native } from "#src/native/types.ts";
import { expectBytes } from "#tests/harness/bytes.ts";
import fixture from "#tests/fixtures/bzip/independent.json" with { type: "json" };

function source(bytes: Uint8Array) {
  return createBlobSource(new Blob([new Uint8Array(bytes)]));
}

export async function bzipStreamEquivalence(native: Native): Promise<void> {
  if (!native.createBzipStreamSession) throw new Error("Expected a whole-member BZip2 backend.");
  for (const vector of fixture.fixtures) {
    const wire = decodeBase64(vector.packed);
    const plain = decodeBase64(vector.body);
    const inputChunkBytes = wire.length <= 560 ? 1 : 4093;
    const common = { inputChunkBytes, outputChunkBytes: 617 };
    const reference = createBzipDecoder(source(wire), common);
    const candidate = createBzipDecoder(source(wire), { ...common, native, streamBackend: "native" });
    for (const reader of [reference, candidate]) {
      expectBytes(new Uint8Array(await new Response(reader.stream).arrayBuffer()), plain, vector.name);
    }
    const { work, steps, blocks, verifiedBlocks, blockBytes } = await reference.finished;
    expect(await candidate.finished).toMatchObject({
      status: "complete",
      integrity: "checksum-verified",
      work,
      steps,
      blocks,
      verifiedBlocks,
      blockBytes,
    });
  }
}

/** Buffered native results use the same wire order and work accounting as the portable stream. */
export async function bzipParallelEquivalence(native: Native): Promise<void> {
  const read = native.readBzipParallel;
  if (!read) throw new Error("Expected a BZip2 native replay pool.");
  for (const vector of fixture.fixtures.filter(({ name }) => name === "multiblock" || name === "long-run")) {
    const wire = decodeBase64(vector.packed);
    const plain = decodeBase64(vector.body);
    const portable = createBzipDecoder(source(wire));
    expectBytes(new Uint8Array(await new Response(portable.stream).arrayBuffer()), plain, vector.name);
    const receipt = await portable.finished;
    const parallel = read(wire, plain.length, { workers: 4 });
    expectBytes(parallel.bytes, plain, "native verify and replay");
    expect(parallel.steps).toBe(receipt.steps);
    expect(parallel.verifiedBlocks).toBe(receipt.verifiedBlocks);
    for (const workers of [1, 2, 4]) {
      const output = read(wire, plain.length, {
        workers,
        maxSourceBytes: wire.length,
        maxOutputBytes: plain.length,
        maxDecodedBytes: receipt.work.decodedBytes,
        maxSteps: receipt.steps,
      });
      expectBytes(output.bytes, plain, "native replay pool");
      expect(output).toMatchObject({
        sourceBytes: wire.length,
        decodedBytes: receipt.work.decodedBytes,
        steps: receipt.steps,
        blockBytes: receipt.blockBytes,
        blocks: receipt.blocks,
        verifiedBlocks: receipt.verifiedBlocks,
        lanes: workers,
      });
    }
    expect(() => read(wire, plain.length - 1)).toThrow("admitted work");
    expect(() => read(wire, plain.length, { maxSteps: receipt.steps - 1 })).toThrow("admitted work");
    expect(() => read(wire, plain.length, { workers: 0 })).toThrow("worker count");
    const corrupted = wire.slice();
    corrupted[10] = corrupted[10]! ^ 1;
    expect(() => read(corrupted, plain.length)).toThrow("block CRC mismatch");
  }
}

export async function bzipStreamLifecycle(native: Native): Promise<void> {
  const packed = decodeBase64(fixture.fixtures.find(({ name }) => name === "long-run")!.packed);
  const badBlock = packed.slice();
  badBlock[10] = badBlock[10]! ^ 1;
  const badFooter = decodeBase64(fixture.fixtures.find(({ name }) => name === "empty")!.packed);
  badFooter[badFooter.length - 1] = 1;
  const randomized = packed.slice();
  randomized[14] = randomized[14]! | 128;

  const refused: { bytes: Uint8Array; code: string; options?: BzipOptionsType }[] = [
    { bytes: badBlock, code: "checksum-mismatch" },
    { bytes: badFooter, code: "checksum-mismatch" },
    { bytes: randomized, code: "unsupported-profile" },
    { bytes: packed.subarray(0, 12), code: "invalid-archive" },
    { bytes: packed, code: "budget-exceeded", options: { maxDecodedBytes: 100 } },
    { bytes: packed, code: "budget-exceeded", options: { ledger: createFormatLedger({ maxOutputBytes: 0 }) } },
    { bytes: packed, code: "budget-exceeded", options: { maxMemoryBytes: 150000 } },
  ];
  for (const { bytes, code, options } of refused) {
    const decoder = createBzipDecoder(source(bytes), { native, streamBackend: "native", ...options });
    const reader = decoder.stream.getReader();
    try {
      await expect(reader.read()).rejects.toMatchObject({ code });
      await expect(decoder.finished).rejects.toMatchObject({ code });
    } finally {
      reader.releaseLock();
    }
  }

  const latePadding = packed.slice();
  latePadding[latePadding.length - 1] = latePadding[latePadding.length - 1]! ^ 1;
  const prefix = createBzipDecoder(source(latePadding), { native, streamBackend: "native" });
  const chunks = prefix.stream.getReader();
  let published = 0;
  try {
    await expect((async () => {
      while (true) {
        const part = await chunks.read();
        if (part.done) return;
        published += part.value.length;
      }
    })()).rejects.toMatchObject({ code: "unsupported-profile" });
    expect(published).toBe(2_000_000);
    await expect(prefix.finished).rejects.toMatchObject({ code: "unsupported-profile" });
  } finally {
    chunks.releaseLock();
  }

  let opened = 0;
  let disposed = 0;
  const tracked: Native = {
    ...native,
    createBzipStreamSession(limits) {
      opened++;
      const session = native.createBzipStreamSession!(limits);
      return {
        step: session.step.bind(session),
        [Symbol.dispose]() {
          disposed++;
          session[Symbol.dispose]();
        },
      };
    },
  };
  const waiting = createBzipDecoder(source(packed), { native: tracked, streamBackend: "native" });
  await waiting.stream.cancel();
  expect(await waiting.finished).toMatchObject({ status: "cancelled", verifiedBlocks: 0 });
  expect(opened).toBe(0);

  const cancelled = createBzipDecoder(source(packed), {
    native: tracked,
    streamBackend: "native",
    outputChunkBytes: 17,
  });
  const reader = cancelled.stream.getReader();
  const first = await reader.read();
  expect(first.done).toBe(false);
  expectBytes(first.value!, new Uint8Array(17).fill(65), "verified block prefix");
  await reader.cancel();
  expect(await cancelled.finished).toMatchObject({ status: "cancelled", verifiedBlocks: 1, work: { outputBytes: 17 } });
  expect(opened).toBe(1);
  expect(disposed).toBe(1);
  expectBytes(first.value!, new Uint8Array(17).fill(65), "retained prefix after native disposal");
  reader.releaseLock();
}
