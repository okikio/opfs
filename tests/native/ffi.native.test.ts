import { join } from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { bzipParallelWriteEquivalence, bzipThreadedWriteEquivalence, bzipWriteEquivalence } from "./bzip-write.ts";
import { createBzipEncoder } from "#src/codec/bzip/write.ts";
import { createByteSource } from "#src/source.ts";
import { createFfiNative, type FfiHostType } from "#src/native/ffi.ts";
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

/** `mise run build:native` writes the library here; CI sets `OPFS_NATIVE_DIR` to the downloaded build. */
const folder = process.env.OPFS_NATIVE_DIR ?? join(process.cwd(), ".tmp", "native");
const library = join(
  folder,
  process.platform === "win32" ? "opfs.dll" : process.platform === "darwin" ? "libopfs.dylib" : "libopfs.so",
);

/** This runtime's FFI, or `undefined` where it has none. */
async function host(): Promise<FfiHostType> {
  const deno = (globalThis as unknown as { Deno?: { dlopen: never } }).Deno;
  if (deno) return { deno } as FfiHostType;
  if ((globalThis as { Bun?: unknown }).Bun) return { bun: await import("bun:ffi" as string) } as FfiHostType;
  return { node: process.getBuiltinModule("node:ffi") } as unknown as FfiHostType;
}

describe("C ABI kernels through this runtime's FFI", () => {
  const opened: Disposable[] = [];
  equivalence(async () => {
    const native = createFfiNative(library, await host());
    opened.push(native);
    return native;
  });

  it("decodes a complete Lzip member through the opt-in C ABI", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime);
    expect(baseline.readLzipMember).toBeUndefined();
    using native = createFfiNative(library, runtime, { lzip: true });
    await lzipEquivalence(native);
    native[Symbol.dispose]();
    expect(() => native.readLzipMember!(new Uint8Array(), 0)).toThrow(TypeError);
  });

  it("writes complete Lzip members through the opt-in C ABI", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime, { lzip: true });
    expect(baseline.writeLzipMember).toBeUndefined();
    using native = createFfiNative(library, runtime, { lzipWrite: true });
    expect(native.readLzipMember).toBeUndefined();
    await lzipWriteEquivalence(native);
    native[Symbol.dispose]();
    expect(() => native.writeLzipMember!(new Uint8Array(), 36)).toThrow(TypeError);
  });

  it("writes ordered Lzip archives through opt-in FFI lanes", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime, { lzipWrite: true });
    expect(baseline.writeLzipParallel).toBeUndefined();
    using native = createFfiNative(library, runtime, { lzipWriteParallel: true });
    expect(native.writeLzipMember).toBeUndefined();
    await lzipParallelEquivalence(native);
    native[Symbol.dispose]();
    expect(() => native.writeLzipParallel!(new Uint8Array(), 36, 3, 2)).toThrow(TypeError);
  });

  it("decodes complete BZip2 members through the opt-in C ABI", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime);
    expect(baseline.createBzipStreamSession).toBeUndefined();
    using native = createFfiNative(library, runtime, { bzipStream: true });
    await bzipStreamEquivalence(native);
    await bzipStreamLifecycle(native);
  });

  it("decodes complete BZip2 members with an opt-in C ABI replay pool", async () => {
    using native = createFfiNative(library, await host(), { bzipParallel: true });
    await bzipParallelEquivalence(native);
  });

  it("writes exact BZip2 members through the opt-in FFI encoder", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime);
    expect(baseline.createBzipWriter).toBeUndefined();
    using native = createFfiNative(library, runtime, { bzipWrite: true });
    await bzipWriteEquivalence(native);
  });

  it("rejects BZip2 write refusals and releases FFI sessions", async () => {
    using native = createFfiNative(library, await host(), { bzipWrite: true });
    const limits = {
      maxSourceBytes: 0,
      maxDecodedBytes: 0,
      maxOutputBytes: 14,
      maxBlocks: 0,
      maxMemoryBytes: 65536,
      maxSteps: 1000,
      outputChunkBytes: 8,
    };
    using writer = native.createBzipWriter!(limits);
    const empty = new Uint8Array();
    expect(() => writer.step(empty, 9, true)).toThrow("admitted span");
    const prefix = writer.step(empty, 8, true);
    expect(prefix).toMatchObject({ status: "output", outputBytes: 8 });
    expect(writer.step(empty, 8, true)).toMatchObject({ status: "done", outputBytes: 14 });
    writer[Symbol.dispose]();
    expect(prefix.bytes).toEqual(Uint8Array.of(66, 90, 104, 49, 23, 114, 69, 56));
    expect(() => writer.step(empty, 8, true)).toThrow("closed");

    const source = createByteSource(new Uint8Array(10));
    const encode = createBzipEncoder(source, { encoderBackend: "native", native, maxOutputBytes: 1 });
    await expect(encode.stream.getReader().read()).rejects.toMatchObject({ code: "budget-exceeded" });
    await expect(encode.finished).rejects.toMatchObject({ code: "budget-exceeded" });

    using open = native.createBzipWriter!(limits);
    native[Symbol.dispose]();
    expect(() => open.step(empty, 8, true)).toThrow("disposed");
    expect(() => native.createBzipWriter!(limits)).toThrow("disposed");
  });

  it("streams a threaded BZip2 member through opt-in FFI", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime, { bzipWrite: true });
    expect(baseline.createBzipThreadedWriter).toBeUndefined();
    using native = createFfiNative(library, runtime, { bzipWriteThreaded: true });
    expect(native.createBzipWriter).toBeUndefined();
    await bzipThreadedWriteEquivalence(native);
  });

  it("writes a buffered BZip2 member with the opt-in FFI thread pool", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime);
    expect(baseline.writeBzipParallel).toBeUndefined();
    using native = createFfiNative(library, runtime, { bzipWriteParallel: true });
    await bzipParallelWriteEquivalence(native);
    native[Symbol.dispose]();
    expect(() => native.writeBzipParallel!(new Uint8Array(), 14)).toThrow("disposed");
  });

  it("verifies complete native LZ4 frames and receipts", async () => {
    using native = createFfiNative(library, await host(), { lz4Frame: true });
    await lz4FrameEquivalence(native);
  });

  it("requires the LZ4 admission symbol only when enabled", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime, { lz4Frame: true });
    using frame = baseline.createLz4FrameDecoder!();
    expect(frame.offer).toBeUndefined();
    using admitted = createFfiNative(library, runtime, { lz4FrameAdmission: true });
    await lz4FrameAdmission(admitted);
  });

  it("reads whole LZ4 frames and sequences with host-selected dictionaries", async () => {
    using native = createFfiNative(library, await host(), {
      lz4FrameAdmission: true,
      lz4Sequence: true,
      lz4MixedSequence: true,
      lz4Dictionary: true,
    });
    await lz4NativeDictionaries(native);
  });

  it("reads LZ4 dictionaries with native block kernels", async () => {
    using native = createFfiNative(library, await host());
    await lz4DictionaryEquivalence(native);
  });

  it("decodes native LZ4 sequences through the opt-in C ABI symbols", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime);
    expect(baseline.createLz4SequenceSession).toBeUndefined();
    using native = createFfiNative(library, runtime, { lz4Sequence: true });
    await lz4SequenceEquivalence(native);
    expect(() => native.createLz4SequenceSession!({ allowLegacy: true })).toThrow("requested LZ4 sequence profile");
  });

  it("admits mixed LZ4 sequences through the opt-in C ABI symbols", async () => {
    using native = createFfiNative(library, await host(), { lz4MixedSequence: true });
    await lz4MixedSequenceEquivalence(native);
  });

  it("writes linked frames in serial and native threaded bindings", async () => {
    using native = createFfiNative(library, await host(), {
      lz4Write: true,
      lz4WriteThreaded: true,
      lz4WriteDictionary: true,
      lz4WriteParallel: true,
    });
    await lz4LinkedWriteEquivalence(native);
    await lz4LinkedWriteEquivalence(native, 2);
    await lz4LinkedWriteEquivalence(native, 4);
  });

  it("writes dictionary frames in serial and native threaded bindings", async () => {
    using native = createFfiNative(library, await host(), { lz4WriteDictionary: true });
    await lz4DictionaryWriteEquivalence(native);
    await lz4DictionaryWriteEquivalence(native, 2);
    await lz4DictionaryWriteEquivalence(native, 4);
  });

  it("writes native LZ4 frames through the opted-in C ABI", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime);
    expect(baseline.createLz4Writer).toBeUndefined();
    using native = createFfiNative(library, runtime, { lz4Write: true });
    await lz4WriteEquivalence(native);
  });

  it("writes native LZ4 frames on threads through the optional C ABI", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime);
    expect(baseline.writeLz4FrameParallel).toBeUndefined();
    using native = createFfiNative(library, runtime, { lz4WriteParallel: true });
    await lz4ParallelWriteEquivalence(native);
    expect(() =>
      native.writeLz4FrameParallel!(new Uint8Array(), 16, {
        dictionary: { id: 0, bytes: new Uint8Array() },
      })
    ).toThrow(TypeError);
  });

  it("writes buffered LZ4 preset frames", async () => {
    using native = createFfiNative(library, await host(), { lz4WriteDictionaryParallel: true });
    await lz4BufferedPresetEquivalence(native);
  });

  it("processes buffered legacy LZ4 frames on native workers", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime, { lz4Legacy: true });
    expect(baseline.readLegacyLz4FrameParallel).toBeUndefined();
    expect(baseline.writeLegacyLz4FrameParallel).toBeUndefined();
    using native = createFfiNative(library, runtime, { lz4LegacyParallel: true });
    expect(native.createLegacyLz4FrameDecoder).toBeUndefined();
    await lz4LegacyBufferedEquivalence(native);
  });

  it("uses native legacy LZ4 whole-frame sessions", async () => {
    using native = createFfiNative(library, await host(), { lz4Legacy: true });
    await lz4LegacyFrameEquivalence(native);
  });

  it("reads legacy LZ4 frames through raw block kernels", async () => {
    using native = createFfiNative(library, await host());
    await lz4LegacyReadEquivalence(native);
  });

  it("writes native LZ4 spans on threads through the optional C ABI", async () => {
    const runtime = await host();
    using serial = createFfiNative(library, runtime, { lz4Write: true });
    expect(serial.createLz4ThreadedWriter).toBeUndefined();
    using threaded = createFfiNative(library, runtime, { lz4WriteThreaded: true });
    expect(threaded.createLz4Writer).toBeUndefined();
    await lz4ThreadedWriteEquivalence(threaded);
  });

  it("verifies native LZ4 parallel frames through the opt-in C ABI symbol", async () => {
    const runtime = await host();
    using baseline = createFfiNative(library, runtime);
    expect(baseline.readLz4FrameParallel).toBeUndefined();
    using native = createFfiNative(library, runtime, { lz4FrameParallel: true });
    await lz4FrameParallel(native);
  });

  it("decodes exact buffered raw, zlib and gzip streams", async () => {
    using native = createFfiNative(library, await host(), {
      deflate: true,
      deflateStreaming: true,
      deflateGzipMembers: true,
    });
    await deflateEquivalence(native.readDeflate);
    await streamingDeflateEquivalence(native);
  });

  it("loads the preset dictionary independently of other DEFLATE symbols", async () => {
    using native = createFfiNative(library, await host(), { zlibDictionary: true });
    await zlibDictionaryEquivalence(native);
  });

  it("writes exact zlib streams with a preset dictionary", async () => {
    using native = createFfiNative(library, await host(), { zlibDictionaryWrite: true });
    await zlibDictionaryWriteEquivalence(native);
  });

  it("writes exact stored and fixed raw, zlib and gzip streams", async () => {
    using native = createFfiNative(library, await host(), {
      deflateWrite: true,
      deflateWriteStreaming: true,
      deflateWriteFixed: true,
    });
    await deflateWriteEquivalence(native.writeDeflate);
    await streamingDeflateWriteEquivalence(native);
    await fixedDeflateEquivalence(native);
  });

  it("writes one preset zlib stream through native threads", async () => {
    using native = createFfiNative(library, await host(), { zlibDictionaryParallel: true });
    await zlibDictionaryParallelEquivalence(native);
  });

  it("writes one fixed stream through native threads and closes the opted-in writer", async () => {
    const ffi = await host();
    using skipped = createFfiNative(library, ffi);
    expect(skipped.writeFixedDeflateParallel).toBeUndefined();
    using native = createFfiNative(library, ffi, { deflateWriteFixed: true, deflateWriteFixedParallel: true });
    parallelDeflateEquivalence(native);
    native[Symbol.dispose]();
    expect(() => native.writeFixedDeflateParallel?.(new Uint8Array(), "gzip", 4)).toThrow(TypeError);
  });

  it("reads threaded Snappy frames through ffi", async () => {
    const ffi = await host();
    using baseline = createFfiNative(library, ffi, { snappy: true });
    expect(baseline.readSnappyParallel).toBeUndefined();
    using native = createFfiNative(library, ffi, { snappyParallel: true });
    expect(native.readSnappyChunk).toBeUndefined();
    await snappyParallelEquivalence(native);
  });

  it("reads verified Snappy chunks through ffi", async () => {
    const ffi = await host();
    using baseline = createFfiNative(library, ffi);
    expect(baseline.readSnappyChunk).toBeUndefined();
    using native = createFfiNative(library, ffi, { snappy: true });
    await snappyEquivalence(native);
  });

  it("writes bounded Snappy packets through ffi", async () => {
    const ffi = await host();
    using baseline = createFfiNative(library, ffi, { snappy: true });
    expect(baseline.writeSnappyChunk).toBeUndefined();
    using native = createFfiNative(library, ffi, { snappyWrite: true });
    expect(native.readSnappyChunk).toBeUndefined();
    await snappyWriteEquivalence(native);
    const write = native.writeSnappyChunk!;
    native[Symbol.dispose]();
    expect(() => write("fast", Uint8Array.of(1))).toThrow(TypeError);
  });

  it("writes threaded Snappy frames through ffi", async () => {
    const ffi = await host();
    using baseline = createFfiNative(library, ffi, { snappyParallel: true });
    expect(baseline.writeSnappyParallel).toBeUndefined();
    using native = createFfiNative(library, ffi, { snappyWriteParallel: true });
    expect(native.readSnappyParallel).toBeUndefined();
    await snappyParallelWriteEquivalence(native);
    const write = native.writeSnappyParallel!;
    native[Symbol.dispose]();
    expect(() => write(Uint8Array.of(1))).toThrow(TypeError);
  });

  it("reads a verified BinHex fork through the C ABI", async () => {
    using native = createFfiNative(library, await host(), { binhex: true });
    await binHexEquivalence(native.readBinHex);
  });

  it("reads XAR members through the opt-in C ABI", async () => {
    const archive = new Uint8Array();
    const ffi = await host();
    using baseline = createFfiNative(library, ffi);
    expect(() => baseline.readXar(archive, "hello.txt", 9, 7)).toThrow("XAR enabled");
    using native = createFfiNative(library, ffi, { xar: true, xarIndex: true });
    await xarIndexEquivalence(native.indexXar);
    await xarEquivalence(native.readXar);
    native[Symbol.dispose]();
    expect(() => native.readXar(archive, "hello.txt", 9, 7)).toThrow(TypeError);
  });

  it("reads positional XAR through the opt-in C ABI", async () => {
    const ffi = await host();
    const source = { size: 64, read: () => new Uint8Array() };
    using baseline = createFfiNative(library, ffi);
    expect(() => baseline.indexXarAt(source)).toThrow("positional XAR enabled");
    using native = createFfiNative(library, ffi, { xar: true, xarAt: true });
    await xarAtEquivalence(native.indexXarAt, native.readXarAt, native.readXar);
    expect(() =>
      native.indexXarAt({
        size: 64,
        read() {
          native[Symbol.dispose]();
          return new Uint8Array();
        },
      })
    ).toThrow("active positional XAR read");
    expect(() => native.indexXarAt(source)).toThrow("short or oversized span");
  });

  it("reads verified XAR hardlinks through ffi", async () => {
    using native = createFfiNative(library, await host(), { xarIndex: true, xar: true, xarAt: true, xarBatch: true });
    await xarHardlinkEquivalence(
      native.indexXar,
      native.readXar,
      (archive, items) => native.readXarBatch(archive, items, { workers: 4 }),
      native.readXarAt,
    );
  });

  it("reads verified XAR attributes through ffi", async () => {
    using native = createFfiNative(library, await host(), { xar: true, xarAt: true, xarBatchAt: true, xarBatch: true });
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

  it("reads positional XAR batches through the opt-in C ABI", async () => {
    const ffi = await host();
    using baseline = createFfiNative(library, ffi, { xarAt: true });
    expect(() => baseline.readXarBatchAt({ size: 0, read: () => new Uint8Array() }, [])).toThrow(
      "positional XAR batches enabled",
    );
    using native = createFfiNative(library, ffi, { xarBatch: true, xarBatchAt: true });
    await xarBatchAtEquivalence(native.readXarBatchAt, native.readXarBatch);
  });

  it("reads XAR batches through the opt-in C ABI", async () => {
    const ffi = await host();
    using baseline = createFfiNative(library, ffi);
    expect(() => baseline.readXarBatch(new Uint8Array(), [])).toThrow("XAR batch reads enabled");
    using native = createFfiNative(library, ffi, { xarBatch: true, xar: true });
    await xarBatchEquivalence(native.readXarBatch, native.readXar);
    native[Symbol.dispose]();
    expect(() => native.readXarBatch(new Uint8Array(), [])).toThrow(TypeError);
  });

  it("reads an indexed XZ range through the host C ABI", async () => {
    using native = createFfiNative(library, await host(), { xz: true });
    await xzEquivalence(native.readXz);
  });

  it("closes states and the library once, and refuses later calls", async () => {
    const native = createFfiNative(library, await host());
    const digest = native.createSha256();
    native[Symbol.dispose]();
    native[Symbol.dispose]();
    expect(() => digest.update(Uint8Array.of(1))).toThrow(TypeError);
    for (const value of opened.splice(0)) value[Symbol.dispose]();
  });
});
