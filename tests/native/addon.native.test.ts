import { readFile } from "node:fs/promises";
import { packXarBatch } from "#src/native/xar.ts";
import { createRequire } from "node:module";
import { join } from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { createByteSource } from "#src/source.ts";
import { createBzipEncoder } from "#src/codec/bzip/write.ts";
import { bzipParallelWriteEquivalence, bzipThreadedWriteEquivalence, bzipWriteEquivalence } from "./bzip-write.ts";
import { createNodeNative, type NodeAddon } from "#src/native/node.ts";
import { lz4DictionaryEquivalence, lz4FrameAdmission, lz4FrameEquivalence, lz4FrameParallel } from "./lz4-frame.ts";
import { lz4NativeDictionaries } from "./lz4-dictionary.ts";
import { lz4MixedSequenceEquivalence, lz4SequenceEquivalence } from "./lz4-sequence.ts";
import { bzipParallelEquivalence, bzipStreamEquivalence, bzipStreamLifecycle } from "./bzip-stream.ts";
import {
  lz4BufferedPresetEquivalence,
  lz4DictionaryWriteEquivalence,
  lz4LegacyBufferedEquivalence,
  lz4LegacyFrameEquivalence,
  lz4LegacyReadEquivalence,
  lz4LinkedWriteEquivalence,
  lz4ParallelWriteEquivalence,
  lz4ThreadedWriteEquivalence,
  lz4WriteEquivalence,
} from "./lz4-write.ts";
import { equivalence } from "./kernels.ts";
import {
  deflateEquivalence,
  deflateWriteEquivalence,
  fixedDeflateEquivalence,
  parallelDeflateEquivalence,
  streamingDeflateEquivalence,
  streamingDeflateWriteEquivalence,
  zlibDictionaryEquivalence,
  zlibDictionaryParallelEquivalence,
  zlibDictionaryWriteEquivalence,
} from "#tests/native/deflate.ts";
import { binHexEquivalence } from "#tests/native/binhex.ts";
import { lzipEquivalence, lzipParallelEquivalence, lzipWriteEquivalence } from "#tests/native/lzip.ts";
import {
  snappyEquivalence,
  snappyParallelEquivalence,
  snappyParallelWriteEquivalence,
  snappyWriteEquivalence,
} from "#tests/native/snappy.ts";
import {
  xarAtEquivalence,
  xarAttributeEquivalence,
  xarBatchAtEquivalence,
  xarBatchEquivalence,
  xarEquivalence,
  xarHardlinkEquivalence,
  xarIndexEquivalence,
} from "#tests/native/xar.ts";
import { xzEquivalence } from "#tests/native/xz.ts";

/** `mise run build:native` writes the addon here; CI sets `OPFS_NATIVE_DIR` to the downloaded build. */
const folder = process.env.OPFS_NATIVE_DIR ?? join(process.cwd(), ".tmp", "native");
const addon = () => createRequire(import.meta.url)(join(folder, "opfs.node")) as NodeAddon;

describe("Node-API addon kernels", () => {
  equivalence(() => createNodeNative(addon()));

  it("decodes a complete Lzip member through Node-API", async () => {
    const raw = addon();
    await lzipEquivalence(createNodeNative(raw));
    const { lzipMember: _member, ...older } = raw;
    expect(createNodeNative(older).readLzipMember).toBeUndefined();
  });

  it("writes complete Lzip members through Node-API", async () => {
    const raw = addon();
    await lzipWriteEquivalence(createNodeNative(raw));
    const { lzipWriteMember: _write, ...older } = raw;
    expect(createNodeNative(older).writeLzipMember).toBeUndefined();
  });

  it("writes ordered Lzip archives with native Node-API lanes", async () => {
    const raw = addon();
    await lzipParallelEquivalence(createNodeNative(raw));
    const { lzipWriteParallel: _batch, ...older } = raw;
    expect(createNodeNative(older).writeLzipParallel).toBeUndefined();
  });

  it("decodes complete BZip2 members through Node-API", async () => {
    const raw = addon();
    expect(() => raw.createBzipStream!(new SharedArrayBuffer(64) as unknown as ArrayBuffer)).toThrow("ArrayBuffer");
    const native = createNodeNative(raw);
    await bzipStreamEquivalence(native);
    await bzipStreamLifecycle(native);
  });

  it("decodes complete BZip2 members with a Node-API replay pool", async () => {
    await bzipParallelEquivalence(createNodeNative(addon()));
  });

  it("writes exact BZip2 members through the public Node-API encoder", async () => {
    await bzipWriteEquivalence(createNodeNative(addon()));
  });

  it("rejects BZip2 write refusals and releases Node-API state", async () => {
    const raw = addon();
    const native = createNodeNative(raw);
    const source = createByteSource(new Uint8Array(10));
    const capacity = createBzipEncoder(source, { encoderBackend: "native", native, maxOutputBytes: 1 });
    await expect(capacity.stream.getReader().read()).rejects.toMatchObject({ code: "budget-exceeded" });
    await expect(capacity.finished).rejects.toMatchObject({ code: "budget-exceeded" });

    expect(() => raw.createBzipWriter!(new SharedArrayBuffer(64) as unknown as ArrayBuffer)).toThrow("ArrayBuffer");
    using writer = native.createBzipWriter!({
      maxSourceBytes: 0,
      maxDecodedBytes: 0,
      maxOutputBytes: 14,
      maxBlocks: 0,
      maxMemoryBytes: 65536,
      maxSteps: 1000,
      outputChunkBytes: 8,
    });
    const empty = new Uint8Array();
    const prefix = writer.step(empty, 8, true);
    expect(prefix).toMatchObject({ status: "output", outputBytes: 8 });
    const suffix = writer.step(empty, 8, true);
    expect(suffix).toMatchObject({ status: "done", outputBytes: 14 });
    writer[Symbol.dispose]();
    expect(prefix.bytes).toEqual(Uint8Array.of(66, 90, 104, 49, 23, 114, 69, 56));
    expect(() => writer.step(empty, 8, true)).toThrow("closed");
    const older = { ...raw, createBzipWriter: undefined };
    expect(createNodeNative(older).createBzipWriter).toBeUndefined();
    expect(() => createBzipEncoder(source, { encoderBackend: "native", native: createNodeNative(older) }))
      .toThrow("cannot write BZip2");
  });

  it("closes the Node-API BZip2 writer after a borrowed read settles on cancellation", async () => {
    const native = createNodeNative(addon());
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const bytes = Uint8Array.of(23);
    const source = createByteSource(bytes);
    let closed = 0;
    const encoder = createBzipEncoder({
      ...source,
      async read() {
        started.resolve();
        await release.promise;
        return bytes;
      },
    }, {
      encoderBackend: "native",
      native: {
        ...native,
        createBzipWriter(limits) {
          const writer = native.createBzipWriter!(limits);
          return {
            step: writer.step,
            [Symbol.dispose]() {
              writer[Symbol.dispose]();
              closed++;
            },
          };
        },
      },
    });
    const reader = encoder.stream.getReader();
    const reading = reader.read();
    await started.promise;
    await reader.cancel();
    expect(closed).toBe(0);
    release.resolve();
    expect(await reading).toMatchObject({ done: true });
    expect(await encoder.finished).toMatchObject({ status: "cancelled", blocks: 0, work: { outputBytes: 0 } });
    expect(closed).toBe(1);
  });

  it("streams a threaded BZip2 member through Node-API", async () => {
    const raw = addon();
    expect(raw.createBzipThreadedWriter!(new ArrayBuffer(64), 5)).toBeFalsy();
    await bzipThreadedWriteEquivalence(createNodeNative(raw));
    const older = createNodeNative({ ...raw, createBzipThreadedWriter: undefined });
    expect(() =>
      createBzipEncoder(createByteSource(new Uint8Array()), {
        encoderBackend: "native",
        native: older,
        nativeWorkers: 2,
      })
    ).toThrow("no threaded BZip2 writer");
  });

  it("writes a buffered BZip2 member with the Node-API thread pool", async () => {
    const raw = addon();
    expect(() =>
      raw.bzipWriteParallel!(new SharedArrayBuffer(0) as unknown as ArrayBuffer, 0, 0, 14, new ArrayBuffer(64), 2)
    ).toThrow("ArrayBuffer");
    await bzipParallelWriteEquivalence(createNodeNative(raw));
  });

  it("verifies complete native LZ4 frames and receipts", async () => {
    const native = createNodeNative(addon());
    await lz4FrameEquivalence(native);
    await lz4FrameAdmission(native);
  });

  it("reads whole LZ4 frames and sequences with host-selected dictionaries", async () => {
    await lz4NativeDictionaries(createNodeNative(addon()));
  });

  it("reads LZ4 dictionaries with native block kernels", async () => {
    await lz4DictionaryEquivalence(createNodeNative(addon()));
  });

  it("decodes native LZ4 sequences and rejects raw shared memory spans", async () => {
    const binding = addon();
    await lz4SequenceEquivalence(createNodeNative(binding));
    const Sequence = binding.Lz4Sequence!;
    expect(() => new Sequence(40.5, 64, 65536, 4, 1)).toThrow("refused limits");
    const raw = new Sequence(40, 64, 65536, 4, 1);
    try {
      expect(() => raw.offer(new SharedArrayBuffer(1) as unknown as ArrayBuffer, 0, 1, 1, true))
        .toThrow("ArrayBuffer");
      expect(raw.offer(new ArrayBuffer(1), 0.5, 1, 1, true).status).toBe(-2);
    } finally {
      raw.close();
    }
  });

  it("admits mixed LZ4 sequences through Node-API", async () => {
    await lz4MixedSequenceEquivalence(createNodeNative(addon()));
  });

  it("writes linked frames in serial and native threaded bindings", async () => {
    const native = createNodeNative(addon());
    await lz4LinkedWriteEquivalence(native);
    await lz4LinkedWriteEquivalence(native, 2);
    await lz4LinkedWriteEquivalence(native, 4);
  });

  it("writes buffered LZ4 preset frames", async () => {
    const binding = addon();
    await lz4BufferedPresetEquivalence(createNodeNative(binding));
    const raw = binding.lz4FrameWriteDictionaryParallel!;
    const source = new ArrayBuffer(0);
    const preset = new ArrayBuffer(65537);
    const result = raw(source, 0, 0, 64, 65536, 1, 16, 0, 1, 0, preset, 0, preset.byteLength);
    expect(result).toMatchObject({ status: -2, receipt: new Uint8Array(), bytes: new Uint8Array() });
  });

  it("processes buffered legacy LZ4 frames on native workers", async () => {
    await lz4LegacyBufferedEquivalence(createNodeNative(addon()));
  });

  it("uses native legacy LZ4 whole-frame sessions", async () => {
    await lz4LegacyFrameEquivalence(createNodeNative(addon()));
  });

  it("reads legacy LZ4 frames through raw block kernels", async () => {
    await lz4LegacyReadEquivalence(createNodeNative(addon()));
  });

  it("writes dictionary frames in serial and native threaded bindings", async () => {
    const native = createNodeNative(addon());
    await lz4DictionaryWriteEquivalence(native);
    await lz4DictionaryWriteEquivalence(native, 2);
    await lz4DictionaryWriteEquivalence(native, 4);
  });

  it("writes native LZ4 frames and rejects raw shared memory spans", async () => {
    const binding = addon();
    await lz4WriteEquivalence(createNodeNative(binding));
    const Writer = binding.Lz4Writer!;
    expect(() => new Writer(40.5, 64, 65536, 4, 1, 0)).toThrow("refused limits");
    expect(() => new Writer(40, 64, 65536, 4, 0, 1)).toThrow("refused limits");
    const raw = new Writer(40, 64, 65536, 4, 1, 0);
    try {
      expect(() => raw.step(new SharedArrayBuffer(1) as unknown as ArrayBuffer, 0, 1, 1, true))
        .toThrow("ArrayBuffer");
      expect(raw.step(new ArrayBuffer(1), 0.5, 1, 1, true).status).toBe(-2);
    } finally {
      raw.close();
    }
  });

  it("writes native LZ4 frames on threads and rejects invalid addon input", async () => {
    const binding = addon();
    await lz4ParallelWriteEquivalence(createNodeNative(binding));
    const raw = binding.lz4FrameWriteParallel!;
    expect(() => raw(new SharedArrayBuffer(1) as unknown as ArrayBuffer, 0, 1, 64, 65536, 4, 7, 0, 2))
      .toThrow("ArrayBuffer");
    for (
      const result of [
        raw(new ArrayBuffer(1), 0, 1, 64, 65536, 4, 7, 0, 1.5),
        raw(new ArrayBuffer(1), 0, 1, 64, 65536, 4, 16, 0, 2),
        raw(new ArrayBuffer(1), 1, 1, 64, 65536, 4, 7, 0, 2),
      ]
    ) {
      expect(result).toEqual({ status: -2, receipt: new Uint8Array(), bytes: new Uint8Array() });
    }
    const refused = raw(new ArrayBuffer(15), 0, 15, 7, 65536, 4, 7, 0, 2);
    expect(refused).toEqual({ status: -10, receipt: new Uint8Array(), bytes: new Uint8Array() });
  });

  it("writes native LZ4 spans on threads through the addon", async () => {
    const binding = addon();
    await lz4ThreadedWriteEquivalence(createNodeNative(binding));
    const open = binding.createLz4ThreadedWriter!;
    expect(() => open(16, 1024, 65536, 1, 7, 0, 0)).toThrow("refused limits");
    const writer = open(16, 1024, 65536, 1, 7, 0, 2);
    try {
      expect(() => writer.step(new SharedArrayBuffer(16) as unknown as ArrayBuffer, 0, 16, 16, true))
        .toThrow("ArrayBuffer");
      expect(writer.step(new ArrayBuffer(16), 0, 16, 0, true)).toMatchObject({ status: 1 });
      expect(writer.step(new ArrayBuffer(16), 0, 16, 16, false))
        .toEqual({ status: -11, receipt: new Uint8Array(), bytes: new Uint8Array() });
    } finally {
      writer.close();
    }
    expect(writer.step(new ArrayBuffer(0), 0, 0, 0, true).status).toBe(-1);
  });

  it("verifies native LZ4 parallel frames and refuses shared backing at the raw addon boundary", async () => {
    const binding = addon();
    await lz4FrameParallel(createNodeNative(binding));
    const read = binding.lz4FrameReadParallel!;
    expect(() => read(new SharedArrayBuffer(1) as unknown as ArrayBuffer, 0, 1, 1, 65536, 4, 2))
      .toThrow("ArrayBuffer");
    expect(read(new ArrayBuffer(1), 0, 1, 1, 65536, 4, 5).status).toBe(-2);
  });

  it("decodes exact buffered raw, zlib and gzip streams", async () => {
    const native = createNodeNative(addon());
    await deflateEquivalence(native.readDeflate);
    await streamingDeflateEquivalence(native);
  });

  it("verifies and retires zlib streams with a preset dictionary", async () => {
    await zlibDictionaryEquivalence(createNodeNative(addon()));
  });

  it("writes exact zlib streams with a preset dictionary", async () => {
    await zlibDictionaryWriteEquivalence(createNodeNative(addon()));
  });

  it("writes exact stored and fixed raw, zlib and gzip streams", async () => {
    const native = createNodeNative(addon());
    await deflateWriteEquivalence(native.writeDeflate);
    await streamingDeflateWriteEquivalence(native);
    await fixedDeflateEquivalence(native);
  });

  it("writes one preset zlib stream through native threads", async () => {
    const exports = addon();
    await zlibDictionaryParallelEquivalence(createNodeNative(exports));
    const raw = exports.deflateFixedDictionaryWriteParallel!;
    expect(() => raw(new ArrayBuffer(1), 0, 1, 1, new SharedArrayBuffer(1) as unknown as ArrayBuffer, 32, 2))
      .toThrow("ArrayBuffer");
    expect(() => raw(new ArrayBuffer(1), 0, 1, 1, new ArrayBuffer(32769), 32, 2)).toThrow("(-2)");
  });

  it("writes one fixed stream through native threads and refuses invalid raw addon ranges", () => {
    const module = addon();
    const native = createNodeNative(module);
    parallelDeflateEquivalence(native);
    const raw = module.deflateFixedWriteParallel;
    if (!raw) throw new Error("Missing raw parallel addon entry point.");
    expect(() => raw(new ArrayBuffer(3), 2, 2, 0, 128, 4)).toThrow("(-2)");
    expect(() => raw(new ArrayBuffer(3), 0, 2, 0.5, 128, 4)).toThrow("(-2)");
    expect(() => raw(new ArrayBuffer(3), 0, 2, 0, 128, 1.5)).toThrow("(-2)");
    expect(() => raw(new SharedArrayBuffer(3) as unknown as ArrayBuffer, 0, 3, 0, 128, 4)).toThrow();
    const { deflateFixedWriteParallel: _, ...older } = module;
    expect(createNodeNative(older).writeFixedDeflateParallel).toBeUndefined();
  });

  it("reads threaded Snappy frames through addon", async () => {
    const binding = addon();
    await snappyParallelEquivalence(createNodeNative(binding));
    const raw = binding.snappyReadParallel!;
    expect(() => raw(new SharedArrayBuffer(10) as unknown as ArrayBuffer, 0, 10, 0, 1, 4))
      .toThrow("ArrayBuffer");
    expect(raw(new ArrayBuffer(10), 0, 10, 0, 1, 2.5).status).toBe(-2);
  });

  it("reads verified Snappy chunks through addon", async () => {
    const raw = addon();
    await snappyEquivalence(createNodeNative(raw));
    const read = raw.snappyChunk!;
    expect(() => read(0, new SharedArrayBuffer(5) as unknown as ArrayBuffer, 0, 5, 0))
      .toThrow("ArrayBuffer");
    expect(read(0, new ArrayBuffer(5), 0, 5, 0.5).status).toBe(-2);
  });

  it("writes bounded Snappy packets through addon", async () => {
    const binding = addon();
    const raw = binding.snappyWriteChunk!;
    await snappyWriteEquivalence(createNodeNative(binding));
    expect(raw(2, new ArrayBuffer(1), 0, 1)).toMatchObject({ status: -11, bytes: new Uint8Array() });
    expect(raw(0, new ArrayBuffer(1), 1, 1).status).toBe(-2);
    expect(raw(0.5, new ArrayBuffer(1), 0, 1).status).toBe(-2);
    expect(() => raw(0, new SharedArrayBuffer(1) as unknown as ArrayBuffer, 0, 1)).toThrow("ArrayBuffer");
    const { snappyWriteChunk: _, ...older } = binding;
    expect(createNodeNative(older).writeSnappyChunk).toBeUndefined();
  });

  it("writes threaded Snappy frames through addon", async () => {
    const binding = addon();
    await snappyParallelWriteEquivalence(createNodeNative(binding));
    const raw = binding.snappyWriteParallel!;
    expect(raw(2, new ArrayBuffer(1), 0, 1, 32, 8, 2)).toMatchObject({ status: -11, bytes: new Uint8Array() });
    expect(raw(0, new ArrayBuffer(1), 1, 1, 32, 8, 2).status).toBe(-2);
    expect(raw(0, new ArrayBuffer(1), 0, 1, 32, 8, 1.5).status).toBe(-2);
    expect(() => raw(0, new SharedArrayBuffer(1) as unknown as ArrayBuffer, 0, 1, 32, 8, 2)).toThrow("ArrayBuffer");
    const { snappyWriteParallel: _, ...older } = binding;
    expect(createNodeNative(older).writeSnappyParallel).toBeUndefined();
  });

  it("reads a verified BinHex fork through the addon", async () => {
    await binHexEquivalence(createNodeNative(addon()).readBinHex);
  });

  it("reads XAR members through Node-API", async () => {
    const raw = addon();
    const native = createNodeNative(raw);
    await xarIndexEquivalence(native.indexXar);
    await xarEquivalence(native.readXar);
    const path = new TextEncoder().encode("hello.txt").buffer;
    expect(() => raw.xarRead!(new SharedArrayBuffer(4) as unknown as ArrayBuffer, 0, 4, path, 0, 0, 0))
      .toThrow("ArrayBuffer");
    expect(() => raw.xarRead!(new ArrayBuffer(4), 0, 4, path, 0.5, 0, 0)).toThrow("(-2)");
  });

  it("reads positional XAR through Node-API", async () => {
    const native = createNodeNative(addon());
    await xarAtEquivalence(native.indexXarAt, native.readXarAt, native.readXar);
  });

  it("reads verified XAR hardlinks through addon", async () => {
    const native = createNodeNative(addon());
    await xarHardlinkEquivalence(
      native.indexXar,
      native.readXar,
      (archive, items) => native.readXarBatch(archive, items, { workers: 4 }),
      native.readXarAt,
    );
  });

  it("reads verified XAR attributes through addon", async () => {
    const native = createNodeNative(addon());
    await xarAttributeEquivalence(
      native.readXar,
      (archive, items) => native.readXarBatch(archive, items, { workers: 4 }),
      native.readXarAt,
    );
    await xarAttributeEquivalence(
      native.readXar,
      (archive, items) =>
        native.readXarBatchAt({
          size: archive.length,
          read: (offset, length) => archive.subarray(offset, offset + length),
        }, items),
    );
  });

  it("reads positional XAR batches through Node-API", async () => {
    const raw = addon();
    const native = createNodeNative(raw);
    await xarBatchAtEquivalence(native.readXarBatchAt, native.readXarBatch);
    const archive = await readFile(
      new URL("../../crates/core/tests/fixtures/xar/apple-stored-sha1.xar", import.meta.url),
    );
    const items = [{ path: "hello.txt", offset: 9, length: 7 }];
    const { request } = packXarBatch(items, undefined);
    const read = (offset: number, length: number) => Uint8Array.from(archive.subarray(offset, offset + length)).buffer;
    const expected = raw.xarBatchAt!(archive.length, read, request.buffer, 0);
    const actual = raw.xarBatchAt!(
      archive.length,
      (offset, length) => {
        if (offset === 0) structuredClone(request.buffer, { transfer: [request.buffer] });
        return read(offset, length);
      },
      request.buffer,
      0,
    );
    expect(request.byteLength).toBe(0);
    expect(actual).toEqual(expected);
  });

  it("reads XAR batches through Node-API", async () => {
    const raw = addon();
    const native = createNodeNative(raw);
    await xarBatchEquivalence(native.readXarBatch, native.readXar);
    const request = new ArrayBuffer(4);
    expect(() => raw.xarBatch!(new SharedArrayBuffer(4) as unknown as ArrayBuffer, 0, 4, request, 4, 0))
      .toThrow("ArrayBuffer");
    expect(() => raw.xarBatch!(new ArrayBuffer(4), 0, 4, request, 4, 0)).toThrow("(-2)");
  });

  it("reads an indexed XZ range", async () => {
    await xzEquivalence(createNodeNative(addon()).readXz);
  });

  it("refuses an addon with another protocol version", () => {
    expect(() => createNodeNative({ ...addon(), ABI_VERSION: 2 })).toThrow(TypeError);
  });
});
